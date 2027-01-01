const pool = require('../../config/db');
const { runListQuery } = require('../../utils/pagination');
const { addMoney } = require('../../utils/money');
const { getSalaryWeekStart } = require('./salaryWeek');

// ── Comisiones ────────────────────────────────────────────────

const findCommissions = async (
  { userId, status, weekStart, available, liquidationId, liquidationIds, pagination } = {},
  db = pool,
) => {
  let q = `
    SELECT cm.id, cm.user_id, cm.credit_id, cm.amount::float8, cm.status,
           cm.week_start, cm.week_end, cm.created_at,
           u.full_name AS user_name, u.role AS user_role,
           c.type AS credit_type, c.total_amount::float8 AS credit_amount,
           -- Base de la comisión (#206): total de la venta fijado al aprobar.
           cm.sale_amount::float8 AS sale_amount,
           cu.full_name AS customer_name,
           cm.liquidation_id,
           -- Avance del crédito: sin cuotas anuladas ni castigadas (#228).
           (SELECT COUNT(*)::int FROM installments i
             WHERE i.credit_id = c.id AND i.status = 'PAID') AS installments_paid,
           (SELECT COUNT(*)::int FROM installments i
             WHERE i.credit_id = c.id
               AND i.status NOT IN ('PLAN_CHANGE_CANCELLED','WRITTEN_OFF')) AS installments_total,
           -- Qué se vendió (#206): un elemento por variante con su cantidad.
           COALESCE((
             SELECT json_agg(json_build_object(
                      'title', x.title, 'color', x.color, 'size', x.size,
                      'capacity', x.capacity, 'quantity', x.quantity)
                    ORDER BY x.title, x.color NULLS FIRST, x.size NULLS FIRST,
                             x.capacity NULLS FIRST)
               FROM (SELECT p.title, pv.color, pv.size, pv.capacity, COUNT(*)::int AS quantity
                       FROM credit_products cp
                       JOIN product_units    pu ON pu.id = cp.product_unit_id
                       JOIN product_variants pv ON pv.id = pu.variant_id
                       JOIN products         p  ON p.id  = pv.product_id
                      WHERE cp.credit_id = c.id
                      GROUP BY p.title, pv.id, pv.color, pv.size, pv.capacity) x
           ), '[]'::json) AS products
    FROM commissions cm
    JOIN users u      ON u.id  = cm.user_id
    JOIN credits c    ON c.id  = cm.credit_id
    JOIN customers cu ON cu.id = c.customer_id
    WHERE 1=1`;
  const params = [];
  if (userId) {
    params.push(userId);
    q += ` AND cm.user_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    q += ` AND cm.status = $${params.length}`;
  }
  if (weekStart) {
    params.push(weekStart);
    q += ` AND cm.week_start = $${params.length}`;
  }
  if (available) {
    q += ` AND cm.status = 'PENDING' AND cm.liquidation_id IS NULL`;
  }
  if (liquidationId) {
    params.push(liquidationId);
    q += ` AND cm.liquidation_id = $${params.length}`;
  }
  if (liquidationIds) {
    params.push(liquidationIds);
    q += ` AND cm.liquidation_id = ANY($${params.length}::uuid[])`;
  }
  q += ` ORDER BY cm.created_at DESC, cm.id DESC`;
  return runListQuery(q, params, pagination, db);
};

// Comisiones que se pueden liquidar (PENDING y sin liquidación). FOR UPDATE en
// orden de id, el mismo en todos los caminos, para evitar deadlocks.
const lockAvailableCommissions = async (client, userId) => {
  const r = await client.query(
    `SELECT id, user_id, status, liquidation_id, amount::float8, week_start, week_end
       FROM commissions
      WHERE user_id = $1 AND status = 'PENDING' AND liquidation_id IS NULL
      ORDER BY id
      FOR UPDATE`,
    [userId],
  );
  return r.rows;
};

// Bloquea las comisiones pedidas y, si se indica, las que ya tiene la liquidación.
const lockCommissions = async (client, ids, liquidationId = null) => {
  const r = await client.query(
    `SELECT id, user_id, status, liquidation_id, amount::float8, week_start, week_end
       FROM commissions
      WHERE id = ANY($1::uuid[]) OR liquidation_id = $2::uuid
      ORDER BY id
      FOR UPDATE`,
    [ids, liquidationId],
  );
  return r.rows;
};

const assignCommissions = async (client, liquidationId, ids) => {
  if (!ids.length) return;
  await client.query(`UPDATE commissions SET liquidation_id = $1 WHERE id = ANY($2::uuid[])`, [
    liquidationId,
    ids,
  ]);
};

const releaseCommissions = async (client, liquidationId) => {
  await client.query(`UPDATE commissions SET liquidation_id = NULL WHERE liquidation_id = $1`, [
    liquidationId,
  ]);
};

const markCommissionsPaid = async (client, ids) => {
  if (!ids.length) return;
  await client.query(`UPDATE commissions SET status = 'PAID' WHERE id = ANY($1::uuid[])`, [ids]);
};

// Sueldo fijo activo del usuario
const findSalary = async (userId, db = pool) => {
  const r = await db.query(
    `SELECT id, user_id, weekly_amount::float8 FROM salaries WHERE user_id = $1 AND active = true`,
    [userId],
  );
  return r.rows[0] || null;
};

const createSalary = async (userId, weeklyAmount) => {
  const r = await pool.query(
    `INSERT INTO salaries (user_id, weekly_amount)
     VALUES ($1, $2)
     RETURNING id, user_id, weekly_amount::float8, active`,
    [userId, weeklyAmount],
  );
  return r.rows[0];
};

const updateSalary = async (id, weeklyAmount) => {
  const r = await pool.query(
    `UPDATE salaries SET weekly_amount = $1 WHERE id = $2
     RETURNING id, user_id, weekly_amount::float8, active`,
    [weeklyAmount, id],
  );
  return r.rows[0];
};

// ── Liquidaciones ─────────────────────────────────────────────

const LIQUIDATION_COLUMNS = `
  id, user_id, week_start, week_end,
  commissions_total::float8, salary_amount::float8, total_paid::float8,
  status, salary_week_start, payment_method, transfer_reference, paid_by, paid_at,
  cash_session_id, created_by, created_at, cancelled_by, cancelled_at, cancel_reason`;

// Se crea siempre PENDING; el pago la pasa a PAID (markLiquidationPaid).
const createLiquidation = async (
  client,
  {
    userId,
    weekStart,
    weekEnd,
    commissionsTotal,
    salaryAmount,
    totalPaid,
    salaryWeekStart,
    createdBy,
  },
) => {
  const r = await client.query(
    `INSERT INTO commission_liquidations
       (user_id, week_start, week_end, commissions_total, salary_amount,
        total_paid, status, created_by, salary_week_start)
     VALUES ($1,$2,$3,$4,$5,$6,'PENDING',$7,$8)
     RETURNING ${LIQUIDATION_COLUMNS}`,
    [
      userId,
      weekStart,
      weekEnd,
      commissionsTotal,
      salaryAmount,
      totalPaid,
      createdBy,
      salaryWeekStart,
    ],
  );
  return r.rows[0];
};

const lockLiquidation = async (client, id) => {
  const r = await client.query(
    `SELECT ${LIQUIDATION_COLUMNS} FROM commission_liquidations WHERE id = $1 FOR UPDATE`,
    [id],
  );
  return r.rows[0] || null;
};

const updatePendingLiquidation = async (
  client,
  id,
  { weekStart, weekEnd, commissionsTotal, salaryAmount, totalPaid, salaryWeekStart },
) => {
  const r = await client.query(
    `UPDATE commission_liquidations
        SET week_start = $2, week_end = $3, commissions_total = $4,
            salary_amount = $5, total_paid = $6, salary_week_start = $7
      WHERE id = $1
      RETURNING ${LIQUIDATION_COLUMNS}`,
    [id, weekStart, weekEnd, commissionsTotal, salaryAmount, totalPaid, salaryWeekStart],
  );
  return r.rows[0];
};

const markLiquidationPaid = async (client, id, data) => {
  const r = await client.query(
    `UPDATE commission_liquidations
        SET status = 'PAID', week_start = $2, week_end = $3, commissions_total = $4,
            salary_amount = $5, total_paid = $6, salary_week_start = $7,
            payment_method = $8, transfer_reference = $9, paid_by = $10, paid_at = NOW()
      WHERE id = $1
      RETURNING ${LIQUIDATION_COLUMNS}`,
    [
      id,
      data.weekStart,
      data.weekEnd,
      data.commissionsTotal,
      data.salaryAmount,
      data.totalPaid,
      data.salaryWeekStart,
      data.paymentMethod,
      data.transferReference || null,
      data.paidBy,
    ],
  );
  return r.rows[0];
};

const cancelLiquidation = async (client, id, { cancelledBy, reason }) => {
  const r = await client.query(
    `UPDATE commission_liquidations
        SET status = 'CANCELLED', cancelled_by = $2, cancelled_at = NOW(), cancel_reason = $3
      WHERE id = $1
      RETURNING ${LIQUIDATION_COLUMNS}`,
    [id, cancelledBy, reason],
  );
  return r.rows[0];
};

// Estado de la liquidación (no anulada) que ya tiene el sueldo de esa semana.
const findSalaryWeekHolder = async (client, userId, salaryWeekStart, excludeId = null) => {
  const r = await client.query(
    `SELECT status FROM commission_liquidations
      WHERE user_id = $1 AND salary_week_start = $2 AND salary_amount > 0
        AND status <> 'CANCELLED' AND ($3::uuid IS NULL OR id <> $3)`,
    [userId, salaryWeekStart, excludeId],
  );
  return r.rows[0]?.status ?? null;
};

const findLiquidations = async ({ id, userId, status, dateFrom, dateTo } = {}) => {
  let q = `
    SELECT cl.id, cl.user_id, cl.week_start, cl.week_end,
           cl.commissions_total::float8, cl.salary_amount::float8, cl.total_paid::float8,
           cl.payment_method, cl.transfer_reference, cl.paid_by, cl.paid_at,
           cl.status, cl.salary_week_start, cl.created_by, cl.created_at,
           cl.cancelled_by, cl.cancelled_at, cl.cancel_reason,
           (SELECT COUNT(*)::int FROM commissions cm
             WHERE cm.liquidation_id = cl.id) AS commissions_count,
           u.full_name AS user_name, u.role AS user_role, adm.full_name AS paid_by_name
    FROM commission_liquidations cl
    JOIN users u ON u.id = cl.user_id
    LEFT JOIN users adm ON adm.id = cl.paid_by
    WHERE 1=1`;
  const params = [];
  if (id) {
    params.push(id);
    q += ` AND cl.id = $${params.length}`;
  }
  if (userId) {
    params.push(userId);
    q += ` AND cl.user_id = $${params.length}`;
  }
  if (status) {
    params.push(status);
    q += ` AND cl.status = $${params.length}`;
  }
  // Día de pago en hora de Argentina; sin paid_at no coincide.
  const paidDay = `(cl.paid_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date`;
  if (dateFrom) {
    params.push(dateFrom);
    q += ` AND ${paidDay} >= $${params.length}::date`;
  }
  if (dateTo) {
    params.push(dateTo);
    q += ` AND ${paidDay} <= $${params.length}::date`;
  }
  q += ` ORDER BY COALESCE(cl.paid_at, cl.created_at) DESC, cl.id DESC`;
  return (await pool.query(q, params)).rows;
};

// Total de las liquidaciones PENDING (de un empleado o de todos).
const getPendingLiquidationsTotal = async (userId) => {
  const r = await pool.query(
    `SELECT COALESCE(SUM(total_paid), 0)::float8 AS total
       FROM commission_liquidations
      WHERE status = 'PENDING' AND ($1::uuid IS NULL OR user_id = $1)`,
    [userId || null],
  );
  return r.rows[0].total;
};

// Resumen de lo pendiente de liquidar: todo usuario con comisiones disponibles
// (PENDING y sin liquidación) y los usuarios activos con sueldo libre en la
// semana (ni pagado ni reservado por una pendiente). El sueldo solo se suma a
// vendedores y cobradores activos, igual que al
// liquidar (#189): un inactivo con comisiones muestra solo lo que se le paga.
// Muestra todas las comisiones disponibles (puede abarcar varios ciclos).
const getWeeklySummary = async (salaryWeekStart = getSalaryWeekStart()) => {
  const r = await pool.query(
    `WITH employees AS (
       SELECT u.id, u.full_name, u.role,
              CASE WHEN u.status = 'ACTIVE' AND u.role IN ('SELLER','COLLECTOR','SELLER_COLLECTOR')
                    AND NOT EXISTS (
                      SELECT 1 FROM commission_liquidations cl
                       WHERE cl.user_id = u.id AND cl.salary_week_start = $1
                         AND cl.status <> 'CANCELLED' AND cl.salary_amount > 0)
                   THEN s.weekly_amount
              END AS salary
         FROM users u
         LEFT JOIN salaries s ON s.user_id = u.id AND s.active = true
     )
     SELECT
       e.id AS user_id,
       e.full_name,
       e.role,
       COALESCE(SUM(cm.amount), 0)::float8 AS commissions_total,
       MIN(cm.week_start)                  AS earliest_week,
       MAX(cm.week_end)                    AS latest_week,
       COALESCE(e.salary, 0)::float8       AS salary_amount
     FROM employees e
     -- Comisiones disponibles: se muestran siempre, aunque el usuario esté
     -- inactivo o haya cambiado de rol.
     LEFT JOIN commissions cm
       ON cm.user_id = e.id AND cm.status = 'PENDING' AND cm.liquidation_id IS NULL
     WHERE cm.id IS NOT NULL OR e.salary IS NOT NULL
     GROUP BY e.id, e.full_name, e.role, e.salary
     ORDER BY e.full_name`,
    [salaryWeekStart],
  );
  return r.rows.map((row) => ({
    ...row,
    total_net: addMoney(row.commissions_total, row.salary_amount),
  }));
};

module.exports = {
  findCommissions,
  lockAvailableCommissions,
  lockCommissions,
  assignCommissions,
  releaseCommissions,
  markCommissionsPaid,
  findSalary,
  createSalary,
  updateSalary,
  createLiquidation,
  lockLiquidation,
  updatePendingLiquidation,
  markLiquidationPaid,
  cancelLiquidation,
  findSalaryWeekHolder,
  findLiquidations,
  getPendingLiquidationsTotal,
  getWeeklySummary,
};
