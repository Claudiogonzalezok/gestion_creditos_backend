const pool = require('../../config/db');
const { runListQuery } = require('../../utils/pagination');

// Status que nunca cuentan como vencidos aunque tengan saldo (ver IS_OVERDUE_DERIVED).
const CLOSED_STATUSES = ['PAID', 'REFINANCED', 'PLAN_CHANGE_CANCELLED', 'WRITTEN_OFF'];

/**
 * Lista cuotas con filtros opcionales.
 * `overdueBefore` (YYYY-MM-DD) restringe a cuotas con due_date anterior a esa
 * fecha, saldo pendiente real > 0 y status abierto, sin depender del status
 * OVERDUE persistido (que solo actualiza el cron).
 */
const findAll = async ({ credit_id, status, collector_id, overdueBefore, pagination } = {}) => {
  let q = `
    SELECT i.id, i.credit_id, i.installment_number, i.due_date, i.original_due_date,
           i.amount_due::float8, i.amount_paid::float8, i.penalty_amount::float8,
           i.status, i.created_at,
           c.type AS credit_type,
           cu.id AS customer_id, cu.full_name AS customer_name, cu.dni AS customer_dni,
           u.id  AS collector_id, u.full_name AS collector_name
    FROM installments i
    JOIN credits c    ON c.id  = i.credit_id
    JOIN customers cu ON cu.id = c.customer_id
    LEFT JOIN users u ON u.id  = cu.assigned_collector_id
    WHERE 1=1`;
  const params = [];
  if (credit_id)    { params.push(credit_id);    q += ` AND i.credit_id = $${params.length}`; }
  if (status)       { params.push(status);       q += ` AND i.status = $${params.length}`; }
  if (collector_id) { params.push(collector_id); q += ` AND cu.assigned_collector_id = $${params.length}`; }
  if (overdueBefore) {
    params.push(overdueBefore);
    q += ` AND i.due_date < $${params.length}::date AND (i.amount_due - i.amount_paid) > 0`;
    params.push(CLOSED_STATUSES);
    q += ` AND i.status <> ALL($${params.length}::text[])`;
  }
  q += ` ORDER BY i.due_date ASC, i.installment_number ASC, i.id ASC`;
  return runListQuery(q, params, pagination);
};

const findById = async (id) => {
  const r = await pool.query(
    `SELECT i.id, i.credit_id, i.installment_number, i.due_date, i.original_due_date,
            i.amount_due::float8, i.amount_paid::float8, i.penalty_amount::float8,
            i.status, i.created_at, i.updated_at,
            c.type AS credit_type, c.total_amount::float8 AS credit_total,
            cu.full_name AS customer_name, cu.dni AS customer_dni
     FROM installments i
     JOIN credits c    ON c.id  = i.credit_id
     JOIN customers cu ON cu.id = c.customer_id
     WHERE i.id = $1`,
    [id]
  );
  return r.rows[0] || null;
};

const applyPenalty = async (id, penaltyAmount) => {
  // Marca last_penalty_applied_at = CURRENT_DATE: la operación manual del admin
  // "cubre" la mora hasta hoy. Sin esto, el cron al correr podría sumar más
  // mora "del día" sobre el surcharge manual del admin → double-charging.
  const r = await pool.query(
    `UPDATE installments
     SET penalty_amount          = penalty_amount + $1,
         amount_due              = amount_due + $1,
         status                  = 'OVERDUE',
         last_penalty_applied_at = CURRENT_DATE,
         updated_at              = NOW()
     WHERE id = $2
     RETURNING id, amount_due::float8, penalty_amount::float8, status`,
    [penaltyAmount, id]
  );
  return r.rows[0] || null;
};

/**
 * Condona la mora aplicada y recalcula el status según due_date + grace_days
 * y los pagos parciales acumulados. Tras la condonación, amount_due vuelve a
 * coincidir con original_amount (la invariante amount_due = original + penalty
 * se mantiene con penalty = 0).
 *
 * @param {string} id
 * @param {number} graceDays - Días de gracia del system_config.
 */
const waivePenalty = async (id, graceDays) => {
  // Marca last_penalty_applied_at = CURRENT_DATE: la condonación "consume" los
  // días hasta hoy. Sin esto, el próximo cron arrancaría su catch-up desde el
  // last_penalty_applied_at viejo (anterior a la condonación) y re-aplicaría
  // mora sobre días que ya fueron condonados.
  const r = await pool.query(
    `UPDATE installments
     SET amount_due              = original_amount,
         penalty_amount          = 0,
         status                  = CASE
                                     WHEN amount_paid >= original_amount                                  THEN 'PAID'
                                     WHEN due_date < (CURRENT_DATE - ($2)::int * INTERVAL '1 day')       THEN 'OVERDUE'
                                     WHEN amount_paid > 0                                                  THEN 'PARTIAL'
                                     ELSE 'PENDING'
                                   END,
         last_penalty_applied_at = CURRENT_DATE,
         updated_at              = NOW()
     WHERE id = $1
     RETURNING id, amount_due::float8, penalty_amount::float8, status`,
    [id, graceDays]
  );
  return r.rows[0] || null;
};

/**
 * Devuelve el log cronológico de gestiones sobre una cuota:
 *  - Cobros (payments) con su estado y monto
 *  - Intentos de cobranza (collection_attempts) — NO_PAYMENT / NOT_FOUND
 *
 * Ordenado por created_at DESC (más reciente primero) para mostrar
 * la actividad reciente al admin/cobrador en la UI.
 *
 * @param {string} installmentId
 * @returns {Promise<Array>}
 */
const findManagementLog = async (installmentId) => {
  const r = await pool.query(
    `SELECT
        'PAYMENT'              AS event_type,
        p.id                   AS event_id,
        p.created_at,
        p.next_visit_date,
        NULL                   AS reason,
        p.notes,
        p.amount_received::float8 AS amount,
        p.status               AS payment_status,
        p.payment_method,
        p.is_reversal,
        p.admin_direct,
        p.rejection_reason,
        u.full_name            AS collector_name,
        NULL::timestamptz      AS voided_at,
        NULL::text             AS voided_by_name
     FROM payments p
     LEFT JOIN users u ON u.id = p.collector_id
     WHERE p.installment_id = $1
     UNION ALL
     SELECT
        ca.attempt_type        AS event_type,
        ca.id                  AS event_id,
        ca.created_at,
        ca.next_visit_date,
        ca.reason,
        ca.notes,
        NULL                   AS amount,
        NULL                   AS payment_status,
        NULL                   AS payment_method,
        FALSE                  AS is_reversal,
        FALSE                  AS admin_direct,
        NULL                   AS rejection_reason,
        u.full_name            AS collector_name,
        ca.voided_at,
        uv.full_name           AS voided_by_name
     FROM collection_attempts ca
     LEFT JOIN users u  ON u.id  = ca.collector_id
     LEFT JOIN users uv ON uv.id = ca.voided_by
     WHERE ca.installment_id = $1
     ORDER BY created_at DESC`,
    [installmentId]
  );
  return r.rows;
};

module.exports = { findAll, findById, applyPenalty, waivePenalty, findManagementLog };
