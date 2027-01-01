const pool = require('../../config/db');
const { IS_OVERDUE_DERIVED } = require('../../utils/installmentSql');

const findAll = async ({
  status,
  search,
  collector_id,
  include_summary = false,
  grace_days = 0,
} = {}) => {
  const params = [];
  let graceDaysIdx = null;

  // Si se pide el summary, el badge "con mora" usa la condición derivada que
  // necesita grace_days. Se pushea PRIMERO para que las condiciones dinámicas
  // ($2, $3, ...) sigan funcionando con params.length.
  if (include_summary) {
    params.push(grace_days);
    graceDaysIdx = params.length; // = 1
  }

  const summarySelect = include_summary
    ? `,
      COALESCE(cs.active_credits, 0) AS active_credits,
      CASE WHEN COALESCE(ds.overdue_installments, 0) > 0 THEN 'con mora' ELSE 'sin mora' END AS delinquency,
      GREATEST(0, COALESCE(lc.max_credit_amount, 0) - COALESCE(bs.outstanding_balance, 0)) AS payment_capacity`
    : '';

  const summaryJoins = include_summary
    ? `
    CROSS JOIN (
      SELECT COALESCE(MAX(value::numeric), 0) AS max_credit_amount
      FROM system_config
      WHERE key = 'max_credit_amount'
    ) lc
    LEFT JOIN (
      SELECT customer_id, COUNT(*)::int AS active_credits
      FROM credits
      WHERE status = 'ACTIVE'
      GROUP BY customer_id
    ) cs ON cs.customer_id = c.id
    LEFT JOIN (
      SELECT cr.customer_id, COUNT(*)::int AS overdue_installments
      FROM installments i
      INNER JOIN credits cr ON cr.id = i.credit_id
      WHERE ${IS_OVERDUE_DERIVED('i', `$${graceDaysIdx}`)}
      GROUP BY cr.customer_id
    ) ds ON ds.customer_id = c.id
    LEFT JOIN (
      SELECT
        cr.customer_id,
        COALESCE(SUM(GREATEST(i.amount_due - i.amount_paid, 0) + COALESCE(i.penalty_amount, 0)), 0) AS outstanding_balance
      FROM installments i
      INNER JOIN credits cr ON cr.id = i.credit_id
      WHERE cr.status = 'ACTIVE'
        AND i.status IN ('PENDING', 'OVERDUE', 'PARTIAL')
      GROUP BY cr.customer_id
    ) bs ON bs.customer_id = c.id`
    : '';

  let q = `
    SELECT
      c.id, c.full_name, c.dni, c.address, c.phone, c.email,
      c.status, c.portal_enabled, c.created_at,
      u.id        AS collector_id,
      u.full_name AS collector_name
      ${summarySelect}
    FROM customers c
    LEFT JOIN users u ON u.id = c.assigned_collector_id
    ${summaryJoins}
    WHERE 1=1`;

  if (status) {
    params.push(status);
    q += ` AND c.status = $${params.length}`;
  }
  if (collector_id) {
    params.push(collector_id);
    q += ` AND c.assigned_collector_id = $${params.length}`;
  }
  if (search) {
    params.push(`%${search}%`);
    q += ` AND (c.full_name ILIKE $${params.length}
               OR c.dni      ILIKE $${params.length}
               OR c.phone    ILIKE $${params.length})`;
  }
  q += ` ORDER BY c.full_name ASC`;
  const result = await pool.query(q, params);
  return result.rows;
};

const findById = async (id) => {
  const result = await pool.query(
    `SELECT
       c.id, c.full_name, c.dni, c.address, c.phone, c.email,
       c.status, c.portal_enabled, c.portal_is_temp_password,
       c.portal_failed_attempts, c.portal_locked_at,
       c.created_at, c.updated_at,
       u.id        AS collector_id,
       u.full_name AS collector_name
     FROM customers c
     LEFT JOIN users u ON u.id = c.assigned_collector_id
     WHERE c.id = $1`,
    [id],
  );
  return result.rows[0] || null;
};

/**
 * Devuelve el resumen del cliente para el wizard con información financiera y créditos recientes.
 * @param {string} id
 * @returns {Promise<object | null>}
 */
const findWizardSummaryById = async (id, graceDays = 0) => {
  const [customerRes, creditsRes, statsRes] = await Promise.all([
    pool.query(
      `SELECT
         c.id, c.full_name, c.dni, c.address, c.phone, c.email,
         c.status, c.portal_enabled, c.created_at,
         u.id        AS collector_id,
         u.full_name AS collector_name,
         GREATEST(
           0,
           COALESCE(cfg.max_credit_amount, 0) - COALESCE(balance.outstanding_balance, 0)
         )::float8 AS payment_capacity,
         COALESCE(active.active_credits, 0)::int AS active_credits
       FROM customers c
       LEFT JOIN users u ON u.id = c.assigned_collector_id
       CROSS JOIN (
         SELECT COALESCE(MAX(value::numeric), 0) AS max_credit_amount
         FROM system_config
         WHERE key = 'max_credit_amount'
       ) cfg
       LEFT JOIN (
         SELECT cr.customer_id,
                COALESCE(SUM(GREATEST(i.amount_due - i.amount_paid, 0) + COALESCE(i.penalty_amount, 0)), 0) AS outstanding_balance
         FROM credits cr
         LEFT JOIN installments i ON i.credit_id = cr.id
         WHERE cr.customer_id = $1
           AND cr.status = 'ACTIVE'
           AND i.status IN ('PENDING', 'OVERDUE', 'PARTIAL')
         GROUP BY cr.customer_id
       ) balance ON balance.customer_id = c.id
       LEFT JOIN (
         SELECT customer_id, COUNT(*)::int AS active_credits
         FROM credits
         WHERE customer_id = $1
           AND status = 'ACTIVE'
         GROUP BY customer_id
       ) active ON active.customer_id = c.id
       WHERE c.id = $1`,
      [id],
    ),
    pool.query(
      `SELECT
         c.id,
         c.type,
         c.total_amount::float8,
         c.installments_count::int,
         c.status,
         COALESCE(c.approved_at, c.created_at) AS reference_date,
         (SELECT STRING_AGG(DISTINCT p.title, ' + ')
          FROM credit_products cp
          JOIN product_units pu ON pu.id = cp.product_unit_id
          JOIN product_variants pv ON pv.id = pu.variant_id
          JOIN products p ON p.id = pv.product_id
          WHERE cp.credit_id = c.id) AS credit_name
       FROM credits c
       WHERE c.customer_id = $1
         AND c.status IN ('ACTIVE', 'SETTLED')
       ORDER BY COALESCE(c.approved_at, c.created_at) DESC
       LIMIT 3`,
      [id],
    ),
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE i.status = 'PAID')::int AS paid_installments,
         COUNT(*) FILTER (WHERE i.status IN ('PENDING', 'PARTIAL'))::int AS pending_installments,
         COUNT(*) FILTER (WHERE ${IS_OVERDUE_DERIVED('i', '$2')})::int AS overdue_installments
       FROM installments i
       INNER JOIN credits c ON c.id = i.credit_id
       WHERE c.customer_id = $1
         AND c.status IN ('ACTIVE', 'SETTLED')`,
      [id, graceDays],
    ),
  ]);

  if (!customerRes.rows[0]) return null;

  return {
    ...customerRes.rows[0],
    ...statsRes.rows[0],
    credits: creditsRes.rows.map((row) => ({
      id: row.id,
      type: row.type,
      credit_name: row.credit_name,
      total_amount: row.total_amount,
      installments_count: row.installments_count,
      status: row.status,
      reference_date: row.reference_date,
    })),
  };
};

const findByDni = async (dni) => {
  const result = await pool.query(`SELECT id FROM customers WHERE dni = $1`, [dni]);
  return result.rows[0] || null;
};

/**
 * Verifica que el usuario con el id dado exista, esté activo y sea COLLECTOR o SELLER_COLLECTOR.
 */
const findCollectorById = async (id) => {
  const result = await pool.query(
    `SELECT id FROM users WHERE id = $1 AND role IN ('COLLECTOR','SELLER_COLLECTOR') AND status = 'ACTIVE'`,
    [id],
  );
  return result.rows[0] || null;
};

/**
 * Bloquea la baja del cliente si tiene créditos activos O pendientes de aprobación (CU03).
 */
const hasActiveOrPendingCredits = async (id) => {
  const result = await pool.query(
    `SELECT id FROM credits
     WHERE customer_id = $1 AND status IN ('ACTIVE', 'PENDING_APPROVAL')
     LIMIT 1`,
    [id],
  );
  return result.rows.length > 0;
};

const create = async ({ full_name, dni, address, phone, email, assigned_collector_id }) => {
  const result = await pool.query(
    `INSERT INTO customers
       (full_name, dni, address, phone, email, assigned_collector_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, full_name, dni, address, phone, email, status,
               portal_enabled, created_at`,
    [full_name, dni, address || null, phone || null, email || null, assigned_collector_id || null],
  );
  return result.rows[0];
};

/**
 * Normaliza un campo opcional para UPDATE: distingue "no enviado" (undefined →
 * no se toca) de "enviado vacío" ('' o null → NULL).
 * @returns {[boolean, *]} [enviado, valor normalizado]
 */
const optionalField = (value) => [value !== undefined, value === '' ? null : (value ?? null)];

/**
 * Actualiza un cliente. Obligatorios (full_name, dni): null/omitido no cambia.
 * Opcionales (address, phone, email, assigned_collector_id): omitido no cambia;
 * null o '' los deja en NULL — así se desasigna el cobrador (issue #65).
 *
 * Si el DNI cambia, guarda el cambio en customer_dni_changes en la misma
 * sentencia (#235). `previous` bloquea la fila antes de leerla: con dos
 * ediciones simultáneas, la segunda espera y registra el DNI que dejó la
 * primera, no el que leyó al empezar.
 * @param {string} id
 * @param {object} changes - campo en undefined = no enviado.
 * @param {string} userId - quién edita; queda en el registro del DNI.
 * @returns {Promise<object | null>} cliente actualizado, o null si no existe.
 */
const update = async (
  id,
  { full_name, dni, address, phone, email, assigned_collector_id },
  userId,
) => {
  const result = await pool.query(
    `WITH previous AS (
       SELECT id AS customer_id, dni AS previous_dni
       FROM customers
       WHERE id = $11::uuid
       FOR UPDATE
     ),
     updated AS (
       UPDATE customers c
       SET full_name             = COALESCE($1, c.full_name),
           dni                   = COALESCE($2, c.dni),
           address               = CASE WHEN $3::boolean THEN $4::varchar ELSE c.address END,
           phone                 = CASE WHEN $5::boolean THEN $6::varchar ELSE c.phone END,
           email                 = CASE WHEN $7::boolean THEN $8::varchar ELSE c.email END,
           assigned_collector_id = CASE WHEN $9::boolean THEN $10::uuid ELSE c.assigned_collector_id END,
           updated_at            = NOW()
       FROM previous
       WHERE c.id = previous.customer_id
       RETURNING c.id, c.full_name, c.dni, c.address, c.phone, c.email,
                 c.status, c.assigned_collector_id, c.updated_at, previous.previous_dni
     ),
     dni_change AS (
       INSERT INTO customer_dni_changes (customer_id, old_dni, new_dni, performed_by)
       SELECT id, previous_dni, dni, $12::uuid
       FROM updated
       WHERE dni <> previous_dni
     )
     SELECT id, full_name, dni, address, phone, email,
            status, assigned_collector_id, updated_at
     FROM updated`,
    [
      full_name,
      dni,
      ...optionalField(address),
      ...optionalField(phone),
      ...optionalField(email),
      ...optionalField(assigned_collector_id),
      id,
      userId,
    ],
  );
  return result.rows[0] || null;
};

const deactivate = async (id) => {
  await pool.query(`UPDATE customers SET status = 'INACTIVE', updated_at = NOW() WHERE id = $1`, [
    id,
  ]);
};

const activate = async (id) => {
  await pool.query(`UPDATE customers SET status = 'ACTIVE', updated_at = NOW() WHERE id = $1`, [
    id,
  ]);
};

// ── Portal público ────────────────────────────────────────────

// Cada acción escribe el cambio y su evento en la misma sentencia: no hay
// cambio sin registro ni registro sin cambio.

/**
 * Habilita el portal solo si no estaba habilitado. La condición va en el UPDATE
 * para que, entre llamadas concurrentes, una sola guarde su contraseña temporal.
 * @returns {Promise<boolean>} false si el portal ya estaba habilitado
 */
const enablePortal = async (id, password_hash, userId) => {
  const result = await pool.query(
    `WITH updated AS (
       UPDATE customers
       SET portal_enabled          = TRUE,
           portal_password_hash    = $1,
           portal_is_temp_password = TRUE,
           portal_failed_attempts  = 0,
           portal_locked_at        = NULL,
           updated_at              = NOW()
       WHERE id = $2::uuid AND portal_enabled IS NOT TRUE
       RETURNING id
     )
     INSERT INTO customer_portal_events (customer_id, action, performed_by)
     SELECT id, 'ENABLED', $3::uuid FROM updated`,
    [password_hash, id, userId],
  );
  return result.rowCount > 0;
};

const disablePortal = async (id, userId) => {
  await pool.query(
    `WITH updated AS (
       UPDATE customers
       SET portal_enabled = FALSE, updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING id
     )
     INSERT INTO customer_portal_events (customer_id, action, performed_by)
     SELECT id, 'DISABLED', $2::uuid FROM updated`,
    [id, userId],
  );
};

const resetPortalPassword = async (id, password_hash, userId) => {
  await pool.query(
    `WITH updated AS (
       UPDATE customers
       SET portal_password_hash    = $1,
           portal_is_temp_password = TRUE,
           portal_failed_attempts  = 0,
           portal_locked_at        = NULL,
           updated_at              = NOW()
       WHERE id = $2::uuid
       RETURNING id
     )
     INSERT INTO customer_portal_events (customer_id, action, performed_by)
     SELECT id, 'PASSWORD_RESET', $3::uuid FROM updated`,
    [password_hash, id, userId],
  );
};

const unlockPortal = async (id, userId) => {
  await pool.query(
    `WITH updated AS (
       UPDATE customers
       SET portal_locked_at       = NULL,
           portal_failed_attempts = 0,
           updated_at             = NOW()
       WHERE id = $1::uuid
       RETURNING id
     )
     INSERT INTO customer_portal_events (customer_id, action, performed_by)
     SELECT id, 'UNLOCKED', $2::uuid FROM updated`,
    [id, userId],
  );
};

module.exports = {
  findAll,
  findById,
  findWizardSummaryById,
  findByDni,
  findCollectorById,
  hasActiveOrPendingCredits,
  create,
  update,
  deactivate,
  activate,
  enablePortal,
  disablePortal,
  resetPortalPassword,
  unlockPortal,
};
