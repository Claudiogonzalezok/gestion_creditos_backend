const pool = require('../../config/db');
const { runListQuery } = require('../../utils/pagination');

/**
 * Registra un intento de cobranza sin cobro.
 * @param {{ installmentId, collectorId, createdBy, attemptType, reason, nextVisitDate, notes }} data
 * @returns {Promise<object>}
 */
const create = async (
  { installmentId, collectorId, createdBy, attemptType, reason, nextVisitDate, notes },
  db = pool,
) => {
  const r = await db.query(
    `INSERT INTO collection_attempts
       (installment_id, collector_id, created_by, attempt_type, reason, next_visit_date, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, installment_id, collector_id, created_by, attempt_type,
               reason, next_visit_date, notes, created_at`,
    [
      installmentId,
      collectorId,
      createdBy,
      attemptType,
      reason || null,
      nextVisitDate || null,
      notes || null,
    ],
  );
  return r.rows[0];
};

/**
 * Lista intentos de cobranza con filtros opcionales.
 * @param {{ collectorId?: string, installmentId?: string }} filters
 * @returns {Promise<Array>}
 */
const findAll = async ({ collectorId, installmentId, pagination } = {}) => {
  let q = `
    SELECT ca.id, ca.attempt_type, ca.reason, ca.next_visit_date, ca.notes, ca.created_at,
           ca.installment_id, ca.collector_id, ca.created_by,
           ca.voided_at, ca.voided_by,
           i.installment_number, i.due_date, i.amount_due::float8, i.amount_paid::float8, i.status AS installment_status,
           c.id AS credit_id, c.type AS credit_type,
           cu.full_name AS customer_name, cu.dni AS customer_dni,
           u.full_name AS collector_name
    FROM collection_attempts ca
    JOIN installments i  ON i.id  = ca.installment_id
    JOIN credits c       ON c.id  = i.credit_id
    JOIN customers cu    ON cu.id = c.customer_id
    JOIN users u         ON u.id  = ca.collector_id
    WHERE 1=1`;
  const params = [];
  if (collectorId) {
    params.push(collectorId);
    q += ` AND ca.collector_id = $${params.length}`;
  }
  if (installmentId) {
    params.push(installmentId);
    q += ` AND ca.installment_id = $${params.length}`;
  }
  q += ` ORDER BY ca.created_at DESC, ca.id DESC`;
  return runListQuery(q, params, pagination);
};

/**
 * Obtiene un intento de cobranza por ID con detalle completo.
 * @param {string} id
 * @returns {Promise<object|null>}
 */
const findById = async (id) => {
  const r = await pool.query(
    `SELECT ca.id, ca.attempt_type, ca.reason, ca.next_visit_date, ca.notes, ca.created_at,
            ca.installment_id, ca.collector_id, ca.created_by,
            ca.voided_at, ca.voided_by,
            i.installment_number, i.due_date, i.amount_due::float8, i.amount_paid::float8, i.status AS installment_status,
            c.id AS credit_id, c.type AS credit_type,
            cu.full_name AS customer_name, cu.dni AS customer_dni, cu.phone AS customer_phone,
            u.full_name AS collector_name
     FROM collection_attempts ca
     JOIN installments i  ON i.id  = ca.installment_id
     JOIN credits c       ON c.id  = i.credit_id
     JOIN customers cu    ON cu.id = c.customer_id
     JOIN users u         ON u.id  = ca.collector_id
     WHERE ca.id = $1`,
    [id],
  );
  return r.rows[0] || null;
};

/**
 * Devuelve el registro crudo (sin joins) — usado por el service para validar
 * ownership y reglas de anulación (mismo día, mismo cobrador, no anulado).
 */
const findRawById = async (id) => {
  const r = await pool.query(
    `SELECT id, installment_id, collector_id, created_by, attempt_type,
            created_at, voided_at, voided_by,
            (created_at::date = CURRENT_DATE) AS created_today
     FROM collection_attempts
     WHERE id = $1`,
    [id],
  );
  return r.rows[0] || null;
};

/**
 * Marca un intento como anulado (supersede pattern). No realiza DELETE físico.
 * El intento sigue visible en el management log con badge "ANULADO".
 * Solo anula si sigue vigente (voided_at IS NULL): devuelve null si otra
 * request ya lo anuló (#49).
 */
const markVoided = async (id, voidedBy, db = pool) => {
  const r = await db.query(
    `UPDATE collection_attempts
     SET voided_at = NOW(), voided_by = $2
     WHERE id = $1 AND voided_at IS NULL
     RETURNING id, voided_at, voided_by`,
    [id, voidedBy],
  );
  return r.rows[0] || null;
};

/**
 * Anula todas las gestiones vigentes con próxima visita de una cuota (supersede en
 * lote). Se usa al renovar un préstamo: la visita agendada queda obsoleta porque el
 * crédito corrió su vencimiento. Como el CTE latest_next_visit filtra voided_at IS
 * NULL, anularlas equivale a resetear la próxima visita. Transaccional (recibe client).
 * @param {object} client - Cliente de transacción.
 * @param {string} installmentId - Cuota cuya próxima visita se resetea.
 * @param {string} voidedBy - Usuario que ejecuta el reset.
 */
const voidScheduledVisitsForInstallment = async (client, installmentId, voidedBy) => {
  await client.query(
    `UPDATE collection_attempts
       SET voided_at = NOW(), voided_by = $2
     WHERE installment_id = $1
       AND next_visit_date IS NOT NULL
       AND voided_at IS NULL`,
    [installmentId, voidedBy],
  );
};

/**
 * Cobrador asignado del cliente de una cuota, para validar el acceso al aviso de
 * cobertura de una visita (#222).
 * @param {string} installmentId
 * @returns {Promise<{assigned_collector_id: string|null}|null>} null si la cuota no existe
 */
const findCoverageOwner = async (installmentId) => {
  const r = await pool.query(
    `SELECT cu.assigned_collector_id
     FROM installments i
     JOIN credits c    ON c.id  = i.credit_id
     JOIN customers cu ON cu.id = c.customer_id
     WHERE i.id = $1`,
    [installmentId],
  );
  return r.rows[0] || null;
};

/**
 * Cuenta las otras cuotas del cliente que cubriría una visita en visitDate
 * (#222): con saldo, de créditos ACTIVE, que vencen hasta la fecha de la visita
 * y cuyas pre-cargas PENDING no cubren todo el saldo (esas conservan su propia
 * visita; una pre-carga parcial deja la cuota debiendo y sí cuenta). Separa las
 * vencidas (antes de hoy) de las que vencen desde hoy hasta la visita.
 * @param {string} installmentId - cuota que se gestiona (no se cuenta)
 * @param {string} visitDate - 'YYYY-MM-DD'
 * @returns {Promise<{visit_date: string, overdue_installments: number, upcoming_installments: number, credits_count: number}>}
 */
const countVisitCoverage = async (installmentId, visitDate) => {
  const r = await pool.query(
    `SELECT to_char($2::date, 'YYYY-MM-DD') AS visit_date,
            COUNT(*) FILTER (WHERE i.due_date::date < CURRENT_DATE)::int AS overdue_installments,
            COUNT(*) FILTER (WHERE i.due_date::date >= CURRENT_DATE)::int AS upcoming_installments,
            COUNT(DISTINCT i.credit_id)::int AS credits_count
     FROM installments target
     JOIN credits tc ON tc.id = target.credit_id
     JOIN credits c  ON c.customer_id = tc.customer_id AND c.status = 'ACTIVE'
     JOIN installments i ON i.credit_id = c.id
     WHERE target.id = $1
       AND i.id <> target.id
       AND i.status IN ('PENDING','PARTIAL','OVERDUE')
       AND (i.amount_due - i.amount_paid) > 0
       AND i.due_date::date <= $2::date
       AND (SELECT COALESCE(SUM(p.amount_received), 0)
              FROM payments p
             WHERE p.installment_id = i.id
               AND p.status = 'PENDING'
               AND p.is_reversal = FALSE) < (i.amount_due - i.amount_paid)`,
    [installmentId, visitDate],
  );
  return r.rows[0];
};

module.exports = {
  findCoverageOwner,
  countVisitCoverage,
  create,
  findAll,
  findById,
  findRawById,
  markVoided,
  voidScheduledVisitsForInstallment,
};
