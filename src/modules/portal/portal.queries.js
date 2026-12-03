const pool = require('../../config/db');
const { IS_OVERDUE_DERIVED } = require('../../utils/installmentSql');

/**
 * Resumen de cuenta del cliente:
 * - deuda total vigente
 * - total pagado (todo lo pagado en las cuotas de créditos ACTIVE/SETTLED)
 * - conteo de cuotas por estado
 * - próximos vencimientos (30 días)
 * - resumen de créditos (activos, liquidados, total cuotas)
 */
const getAccountSummary = async (customerId, graceDays = 0) => {
  const [totals, upcoming, creditsSummary] = await Promise.all([
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN i.status IN ('PENDING','OVERDUE','PARTIAL')
                      THEN i.amount_due - i.amount_paid ELSE 0 END), 0) AS total_owed,
         COUNT(*) FILTER (WHERE i.status = 'PAID')                       AS paid_count,
         COUNT(*) FILTER (WHERE i.status IN ('PENDING','PARTIAL'))        AS pending_count,
         COUNT(*) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$2')})         AS overdue_count,
         -- Todo lo pagado, incluidos los pagos a cuenta de cuotas PARTIAL/OVERDUE y de
         -- cuotas anuladas por cambio de plan (esa plata no pasa a otra cuota) (#125).
         COALESCE(SUM(i.amount_paid), 0)                                 AS total_paid_amount,
         COALESCE(SUM(i.penalty_amount) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$2')}), 0) AS pending_penalty_amount
       FROM installments i
       JOIN credits c ON c.id = i.credit_id
       WHERE c.customer_id = $1
         AND c.status IN ('ACTIVE','SETTLED')`,
      [customerId, graceDays],
    ),
    pool.query(
      `SELECT
         i.id, i.installment_number, i.due_date,
         i.amount_due::float8, i.amount_paid::float8, i.penalty_amount::float8, i.status,
         -- Vencida con gracia, mismo criterio que el backend (#146).
         ${IS_OVERDUE_DERIVED('i', '$2')} AS is_overdue,
         c.id AS credit_id, c.type AS credit_type,
         c.installments_count AS credit_installments_count,
         (SELECT STRING_AGG(DISTINCT p.title, ' + ')
          FROM credit_products cp
          JOIN product_units pu ON pu.id = cp.product_unit_id
          JOIN product_variants pv ON pv.id = pu.variant_id
          JOIN products p ON p.id = pv.product_id
          WHERE cp.credit_id = c.id
         ) AS credit_name
       FROM installments i
       JOIN credits c ON c.id = i.credit_id
       WHERE c.customer_id = $1
         AND c.status = 'ACTIVE'
         AND i.status IN ('PENDING','OVERDUE','PARTIAL')
         AND i.due_date <= CURRENT_DATE + INTERVAL '30 days'
       ORDER BY i.due_date ASC`,
      [customerId, graceDays],
    ),
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'ACTIVE')  AS active_credits,
         COUNT(*) FILTER (WHERE status = 'SETTLED') AS settled_credits,
         COALESCE(SUM(installments_count), 0)::int  AS total_installments_count
       FROM credits
       WHERE customer_id = $1
         AND status IN ('ACTIVE','SETTLED')`,
      [customerId],
    ),
  ]);

  return {
    totals: totals.rows[0],
    upcoming: upcoming.rows,
    creditsSummary: creditsSummary.rows[0],
  };
};

/**
 * Lista de créditos visibles para el cliente (excluye PENDING_APPROVAL, REJECTED, EXPIRED).
 */
const findCredits = async (customerId, graceDays = 0) => {
  const r = await pool.query(
    `SELECT
       c.id, c.type, c.total_amount::float8, c.installments_count::int,
       c.payment_frequency, c.status, c.created_at, c.approved_at, c.settled_at,
       COUNT(i.id)::int                                              AS total_installments,
       COUNT(i.id) FILTER (WHERE i.status = 'PAID')::int            AS paid_installments,
       COUNT(i.id) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$2')})::int AS overdue_installments,
       -- Próxima cuota: fecha y monto corresponden a la MISMA cuota (la más próxima a vencer).
       -- Se usan subqueries correlacionadas para garantizar que ambos valores sean de la misma fila.
       (SELECT i2.due_date FROM installments i2
        WHERE i2.credit_id = c.id AND i2.status IN ('PENDING','OVERDUE','PARTIAL')
        ORDER BY i2.due_date ASC LIMIT 1)                           AS next_due_date,
       (SELECT i2.amount_due::float8 FROM installments i2
        WHERE i2.credit_id = c.id AND i2.status IN ('PENDING','OVERDUE','PARTIAL')
        ORDER BY i2.due_date ASC LIMIT 1)                           AS next_due_amount,
       -- Cuotas vigentes: excluye anuladas por cambio de plan y castigadas, igual que
       -- la vista del vendedor (credit-detail.component.ts totalToReturn).
       COALESCE(SUM(i.amount_due)
                FILTER (WHERE i.status NOT IN ('PLAN_CHANGE_CANCELLED','WRITTEN_OFF')), 0)::float8
                                                            AS total_to_return,
       -- Mismo cálculo que total_owed del resumen y que el detalle (#98).
       COALESCE(SUM(i.amount_paid), 0)::float8              AS amount_paid,
       COALESCE(SUM(i.amount_due - i.amount_paid)
                FILTER (WHERE i.status IN ('PENDING','OVERDUE','PARTIAL')), 0)::float8
                                                            AS remaining_amount,
       COALESCE(SUM(i.penalty_amount) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$2')}), 0)::float8
                                                            AS pending_penalty,
       BOOL_OR(${IS_OVERDUE_DERIVED('i', '$2')})            AS has_overdue,
       -- Monto de cuota estándar: el de la primera cuota generada (número 1).
       (SELECT i3.amount_due::float8 FROM installments i3
        WHERE i3.credit_id = c.id
        ORDER BY i3.installment_number ASC LIMIT 1)                 AS installment_amount,
       (SELECT STRING_AGG(DISTINCT p.title, ' + ')
        FROM credit_products cp
        JOIN product_units pu ON pu.id = cp.product_unit_id
        JOIN product_variants pv ON pv.id = pu.variant_id
        JOIN products p ON p.id = pv.product_id
        WHERE cp.credit_id = c.id
       )                                                     AS credit_name
     FROM credits c
     LEFT JOIN installments i ON i.credit_id = c.id
     WHERE c.customer_id = $1
       AND c.status IN ('ACTIVE','SETTLED')
     GROUP BY c.id
     ORDER BY c.created_at DESC`,
    [customerId, graceDays],
  );
  return r.rows;
};

/**
 * Cuotas de varios créditos (para el listado del portal, #98).
 * @param {string[]} creditIds
 * @returns {Promise<object[]>} filas ordenadas por crédito y número de cuota
 */
const findInstallmentsByCreditIds = async (creditIds) => {
  if (creditIds.length === 0) return [];
  const r = await pool.query(
    `SELECT
       credit_id, id, installment_number, due_date,
       amount_due::float8, amount_paid::float8, penalty_amount::float8, status
     FROM installments
     WHERE credit_id = ANY($1::uuid[])
     ORDER BY credit_id, installment_number ASC`,
    [creditIds],
  );
  return r.rows;
};

/**
 * Detalle de un crédito con su cronograma completo de cuotas.
 * Solo retorna el crédito si pertenece al cliente autenticado.
 * pending_penalty e is_overdue usan el mismo cálculo que findCredits (#146).
 * @param {number} [graceDays=0] - días de gracia (penalty_grace_days)
 */
const findCreditById = async (creditId, customerId, graceDays = 0) => {
  const [creditRes, installmentsRes] = await Promise.all([
    pool.query(
      `SELECT
         c.id, c.type, c.total_amount::float8, c.installments_count::int,
         c.payment_frequency, c.status, c.created_at, c.approved_at, c.settled_at,
         c.down_payment::float8, c.down_payment_method,
         c.prepaid_installments::int, c.interest_rate::float8, c.credit_balance::float8,
         (SELECT COALESCE(SUM(i.penalty_amount) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$3')}), 0)::float8
          FROM installments i WHERE i.credit_id = c.id) AS pending_penalty,
         (SELECT STRING_AGG(DISTINCT p.title, ' + ')
          FROM credit_products cp
          JOIN product_units pu ON pu.id = cp.product_unit_id
          JOIN product_variants pv ON pv.id = pu.variant_id
          JOIN products p ON p.id = pv.product_id
          WHERE cp.credit_id = c.id
         ) AS credit_name
       FROM credits c
       WHERE c.id = $1
         AND c.customer_id = $2
         AND c.status IN ('ACTIVE','SETTLED')`,
      [creditId, customerId, graceDays],
    ),
    pool.query(
      `SELECT
         id, installment_number, due_date,
         amount_due::float8, amount_paid::float8, penalty_amount::float8, status,
         ${IS_OVERDUE_DERIVED('i', '$2')} AS is_overdue
       FROM installments i
       WHERE credit_id = $1
       ORDER BY installment_number ASC`,
      [creditId, graceDays],
    ),
  ]);

  if (!creditRes.rows[0]) return null;
  return { ...creditRes.rows[0], installments: installmentsRes.rows };
};

module.exports = { getAccountSummary, findCredits, findCreditById, findInstallmentsByCreditIds };
