const pool = require('../../config/db');
const businessDaysQueries = require('../businessDays/businessDays.queries');

const findAll = async ({ dateFrom, dateTo, categoryId, page = 1, limit = 20 } = {}) => {
  const offset = (page - 1) * limit;

  let base = `
    FROM expenses e
    JOIN users u ON u.id = e.created_by
    LEFT JOIN expense_categories ec ON ec.id = e.category_id
    WHERE e.status = 'ACTIVE'`;
  const params = [];
  if (dateFrom) {
    params.push(dateFrom);
    base += ` AND e.expense_date >= $${params.length}`;
  }
  if (dateTo) {
    params.push(dateTo);
    base += ` AND e.expense_date <= $${params.length}`;
  }
  if (categoryId) {
    params.push(categoryId);
    base += ` AND e.category_id = $${params.length}`;
  }

  const selectFields = `
    SELECT e.id, e.amount::float8, e.description, e.expense_date,
           e.payment_method, e.transfer_reference, e.source, e.created_at,
           u.full_name AS created_by_name,
           ec.id AS category_id, ec.name AS category_name`;

  const [dataResult, countResult] = await Promise.all([
    pool.query(
      `${selectFields} ${base} ORDER BY e.expense_date DESC, e.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    ),
    pool.query(`SELECT COUNT(*)::int AS total ${base}`, params),
  ]);

  return { rows: dataResult.rows, total: countResult.rows[0].total };
};

/**
 * true si la jornada de esa fecha está cerrada (CLOSED o AUDITED) en la sucursal
 * por defecto (businessDaysQueries.findDefaultBranch, la misma que usa
 * payments._validateCajaOpen). Reemplaza al chequeo legacy sobre cash_registers (#150).
 * @param {string|Date} date
 * @returns {Promise<boolean>}
 */
const isBusinessDayClosed = async (date) => {
  const branch = await businessDaysQueries.findDefaultBranch();
  if (!branch) return false;
  const r = await pool.query(
    `SELECT 1 FROM business_days
      WHERE business_date = $1::date AND branch_id = $2 AND status IN ('CLOSED','AUDITED')
      LIMIT 1`,
    [date, branch.id],
  );
  return r.rows.length > 0;
};

/**
 * Busca un gasto por id. Con `forUpdate` bloquea la fila del gasto (FOR UPDATE OF e)
 * para serializar ediciones/bajas concurrentes; requiere un client transaccional.
 * @param {string} id
 * @param {object} [db=pool]
 * @param {{ forUpdate?: boolean }} [opts]
 * @returns {Promise<object|null>}
 */
const findById = async (id, db = pool, { forUpdate = false } = {}) => {
  const r = await db.query(
    `SELECT e.id, e.amount::float8, e.description, e.expense_date,
            e.payment_method, e.transfer_reference, e.source, e.created_at,
            e.cash_session_id, e.register_date, e.legacy_cash_register_id,
            e.status, e.cancelled_at, e.cancelled_by,
            e.cancellation_reason,
            cs.status AS cash_session_status,
            bd.status AS business_day_status,
            u.full_name AS created_by_name,
            ec.id AS category_id, ec.name AS category_name
     FROM expenses e
     JOIN users u ON u.id = e.created_by
     LEFT JOIN expense_categories ec ON ec.id = e.category_id
     LEFT JOIN cash_sessions cs ON cs.id = e.cash_session_id
     LEFT JOIN business_days bd ON bd.id = cs.business_day_id
     WHERE e.id = $1${forUpdate ? ' FOR UPDATE OF e' : ''}`,
    [id],
  );
  return r.rows[0] || null;
};

/**
 * Devuelve la cuenta de tesorería desde la que salió un gasto COMPANY
 * (movimiento EXPENSE original), o null si no existe.
 * @param {string} expenseId
 * @param {object} [db=pool]
 * @returns {Promise<string|null>} cash_account_id
 */
const findCompanyExpenseAccountId = async (expenseId, db = pool) => {
  const r = await db.query(
    `SELECT cash_account_id FROM cash_account_movements
     WHERE movement_type = 'EXPENSE' AND reference_type = 'EXPENSE' AND reference_id = $1
     ORDER BY created_at
     LIMIT 1`,
    [expenseId],
  );
  return r.rows[0]?.cash_account_id || null;
};

const findActiveCategoryById = async (id) => {
  const r = await pool.query(`SELECT id FROM expense_categories WHERE id = $1 AND active = TRUE`, [
    id,
  ]);
  return r.rows[0] || null;
};

/**
 * Busca un gasto idéntico registrado por el mismo usuario en los últimos 30 segundos.
 * Previene duplicados por doble envío o reintentos de red.
 * @param {{ amount: number, categoryId: string|null, expenseDate: string, createdBy: string }} params
 * @returns {Promise<object|null>}
 */
const findRecentDuplicate = async ({ amount, categoryId, expenseDate, createdBy }, db = pool) => {
  const r = await db.query(
    `SELECT id FROM expenses
     WHERE created_by  = $1
       AND status      = 'ACTIVE'
       AND amount      = $2
       AND expense_date = $3
       AND (category_id = $4 OR (category_id IS NULL AND $4 IS NULL))
       AND created_at  >= NOW() - INTERVAL '30 seconds'
     LIMIT 1`,
    [createdBy, amount, expenseDate, categoryId || null],
  );
  return r.rows[0] || null;
};

/**
 * Toma un advisory lock transaccional por la clave del gasto (usuario, monto,
 * fecha, categoría). Debe llamarse con un client dentro de una transacción.
 * @param {{ amount: number, categoryId: string|null, expenseDate: string, createdBy: string }} params
 * @param {object} db - client transaccional
 */
const lockDuplicateGuard = async ({ amount, categoryId, expenseDate, createdBy }, db) => {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
    `expense:${createdBy}:${amount}:${expenseDate}:${categoryId || ''}`,
  ]);
};

const create = async (
  {
    amount,
    description,
    expenseDate,
    paymentMethod,
    transferReference,
    categoryId,
    createdBy,
    registerDate,
    cashSessionId,
    source,
  },
  db = pool,
) => {
  const r = await db.query(
    `INSERT INTO expenses (amount, description, expense_date, payment_method, transfer_reference, category_id, created_by, register_date, cash_session_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, amount::float8, description, expense_date, payment_method, transfer_reference, category_id, cash_session_id, source, created_at`,
    [
      amount,
      description,
      expenseDate,
      paymentMethod,
      transferReference || null,
      categoryId || null,
      createdBy,
      registerDate,
      cashSessionId || null,
      source || 'DAILY',
    ],
  );
  return r.rows[0];
};

const update = async (
  { id, amount, description, expenseDate, paymentMethod, transferReference, categoryId },
  db = pool,
) => {
  const r = await db.query(
    `UPDATE expenses
     SET amount = $2,
         description = $3,
         expense_date = $4,
         payment_method = $5,
         transfer_reference = $6,
         category_id = $7
     WHERE id = $1
     RETURNING id, amount::float8, description, expense_date, payment_method, transfer_reference, category_id, created_at`,
    [
      id,
      amount,
      description,
      expenseDate,
      paymentMethod,
      transferReference || null,
      categoryId || null,
    ],
  );
  return r.rows[0] || null;
};

/**
 * Baja lógica de un gasto (#172): nunca se borra la fila.
 * @param {string} id
 * @param {{ cancelledBy: string, reason: string }} data
 * @param {object} [db=pool]
 * @returns {Promise<boolean>} false si el gasto no existía o ya estaba anulado.
 */
const cancel = async (id, { cancelledBy, reason }, db = pool) => {
  const r = await db.query(
    `UPDATE expenses
        SET status = 'CANCELLED',
            cancelled_at = NOW(),
            cancelled_by = $2,
            cancellation_reason = $3
      WHERE id = $1 AND status = 'ACTIVE'`,
    [id, cancelledBy, reason],
  );
  return r.rowCount > 0;
};

module.exports = {
  findAll,
  findById,
  findActiveCategoryById,
  findCompanyExpenseAccountId,
  isBusinessDayClosed,
  findRecentDuplicate,
  lockDuplicateGuard,
  create,
  update,
  cancel,
};
