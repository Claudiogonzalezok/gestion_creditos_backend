const pool = require('../../config/db');
const { runListQuery } = require('../../utils/pagination');
const { movementConceptCase } = require('../../utils/movementConcept');

// ── Cash sessions ───────────────────────────────────────────────────────────

/**
 * Lookup por id, sin joins. Para detalle completo usar findByIdWithDetails.
 */
const findById = async (id, db = pool) => {
  const r = await db.query(
    `SELECT id, business_day_id, owner_user_id, opened_at, opened_by,
            opening_amount::float8 AS opening_amount,
            status, closed_at, closed_by,
            closure_snapshot,
            closure_total_difference::float8 AS closure_total_difference,
            closure_difference_status,
            pending_reconciliation_at, pending_reconciliation_reason,
            reconciled_at, reconciled_by, observations
     FROM cash_sessions WHERE id = $1`,
    [id],
  );
  return r.rows[0] || null;
};

/** Detalle con drops + closure_details + datos del owner. */
const findByIdWithDetails = async (id) => {
  const session = await findById(id);
  if (!session) return null;
  const [owner, drops, details] = await Promise.all([
    pool.query(`SELECT id, full_name, role FROM users WHERE id = $1`, [session.owner_user_id]),
    findDropsBySession(id),
    findClosureDetailsBySession(id),
  ]);
  return {
    ...session,
    owner: owner.rows[0] || null,
    drops,
    closure_details: details,
  };
};

// ── V4: caja operativa por jornada (autoridad única) ──────────────────────

/**
 * V4: devuelve la caja operativa activa de una jornada.
 *
 * En el modelo V4 la unicidad es por business_day_id (índice único parcial
 * `one_open_session_per_business_day_idx` creado en migración 027). Por lo
 * tanto, este query devuelve a lo sumo una fila.
 *
 * @param {string} businessDayId
 * @param {import('pg').Pool|import('pg').PoolClient} [db=pool]
 */
const findActiveSessionByBusinessDay = async (businessDayId, db = pool) => {
  const r = await db.query(
    `SELECT cs.id, cs.business_day_id, cs.owner_user_id, cs.opened_at, cs.opened_by,
            cs.opening_amount::float8 AS opening_amount, cs.status,
            cs.closure_total_difference::float8 AS closure_total_difference,
            CASE WHEN cs.closure_snapshot IS NOT NULL THEN (
              SELECT COALESCE(SUM(d.declared_amount), 0)::float8
              FROM cash_session_closure_details d
              WHERE d.cash_session_id = cs.id
            ) END AS cash_counted
     FROM cash_sessions cs
     WHERE cs.business_day_id = $1 AND cs.status = 'OPEN'
     LIMIT 1`,
    [businessDayId],
  );
  return r.rows[0] || null;
};

/**
 * V4.6: devuelve CUALQUIER caja ya existente en una jornada, sin importar
 * status (OPEN, PENDING_RECONCILIATION o CLOSED).
 *
 * Regla de negocio: cada jornada tiene una sola caja, siempre. A diferencia
 * de `findActiveSessionByBusinessDay` (que solo mira OPEN y se usa para
 * imputar movimientos), este query se usa en `open()` para bloquear la
 * apertura de una segunda caja en la misma jornada bajo cualquier estado.
 *
 * @param {string} businessDayId
 * @param {import('pg').Pool|import('pg').PoolClient} [db=pool]
 */
const findAnySessionByBusinessDay = async (businessDayId, db = pool) => {
  const r = await db.query(
    `SELECT id, business_day_id, owner_user_id, opened_at, opened_by,
            opening_amount::float8 AS opening_amount, status
     FROM cash_sessions
     WHERE business_day_id = $1
     LIMIT 1`,
    [businessDayId],
  );
  return r.rows[0] || null;
};

/**
 * V4: lock + read de la caja activa de una jornada dentro de una tx.
 *
 * Equivalente transaccional de `findActiveSessionByBusinessDay`. Sirve para
 * que los flujos de aprobación/gasto/conversión imputen el movimiento bajo
 * lock y eviten la race "otra request cerró la caja mientras imputaba".
 *
 * Devuelve la caja OPEN bajo `FOR UPDATE`, o null si no hay caja activa en
 * la jornada (en cuyo caso el caller debe lanzar 409 NO_ACTIVE_SESSION).
 *
 * @param {import('pg').PoolClient} client - cliente con tx activa.
 * @param {string} businessDayId
 */
const lockActiveSessionByBusinessDay = async (client, businessDayId) => {
  const r = await client.query(
    `SELECT id, business_day_id, owner_user_id,
            opening_amount::float8 AS opening_amount, status
     FROM cash_sessions
     WHERE business_day_id = $1 AND status = 'OPEN'
     FOR UPDATE`,
    [businessDayId],
  );
  return r.rows[0] || null;
};

/**
 * V4: lock de la caja activa de la jornada actual (sucursal default + jornada
 * no terminal más reciente).
 *
 * Helper de conveniencia para los services que imputan movimientos a "la caja
 * operativa del momento" sin necesidad de saber sucursal ni id de jornada.
 *
 * Devuelve la caja OPEN bajo FOR UPDATE, o null si:
 *   · no hay sucursal default configurada (caso patológico),
 *   · no hay jornada activa (todas CLOSED/AUDITED, o ninguna creada),
 *   · no hay caja OPEN en la jornada activa.
 *
 * El caller debe lanzar 409 NO_ACTIVE_SESSION si devuelve null.
 *
 * @param {import('pg').PoolClient} client - cliente con tx activa.
 */
const lockActiveSessionForCurrentJornada = async (client) => {
  const bdQueries = require('../businessDays/businessDays.queries');
  const branch = await bdQueries.findDefaultBranch(client);
  if (!branch) return null;
  const businessDay = await bdQueries.findActiveBusinessDay(branch.id, client);
  if (!businessDay) return null;
  return lockActiveSessionByBusinessDay(client, businessDay.id);
};

/**
 * Lock + read de la sesión para evitar transiciones concurrentes.
 */
const lockAndGetById = async (client, id) => {
  const r = await client.query(
    `SELECT id, business_day_id, owner_user_id, opening_amount::float8 AS opening_amount,
            status, opened_at, opened_by, closed_at, closed_by, closure_snapshot
     FROM cash_sessions
     WHERE id = $1
     FOR UPDATE`,
    [id],
  );
  return r.rows[0] || null;
};

/**
 * Lista cash_sessions con filtros opcionales.
 * @param {object} filters
 * @param {string} [filters.status]
 * @param {string} [filters.ownerUserId]
 * @param {string} [filters.businessDayId]
 * @param {string} [filters.businessDate]
 * @param {string} [filters.branchId]
 */
const findAll = async (filters = {}) => {
  // F2-0: `summary` agrega los totales del cierre (collections, down_payments,
  // manual_incomes, fundings, expenses, loans, drops, difference) en una sola
  // estructura. Es objeto JSONB construido
  // desde el closure_snapshot del cierre — los consumers NO tocan
  // closure_snapshot directamente, así la API queda estable frente a la
  // futura evolución del snapshot (v2) y la incorporación de nuevos
  // métodos de pago/métricas.
  //
  // summary es NULL en sesiones OPEN o PENDING (sin snapshot aún).
  let q = `
    SELECT cs.id, cs.business_day_id, cs.owner_user_id, cs.opened_at, cs.opened_by,
           cs.opening_amount::float8 AS opening_amount,
           cs.status,
           cs.closed_at, cs.closed_by,
           cs.closure_total_difference::float8 AS closure_total_difference,
           cs.closure_difference_status,
           cs.pending_reconciliation_at, cs.pending_reconciliation_reason,
           cs.reconciled_at, cs.reconciled_by, cs.observations,
           bd.business_date, bd.branch_id,
           u.full_name AS owner_name,
           CASE WHEN cs.closure_snapshot IS NOT NULL THEN jsonb_build_object(
             -- Solo cobros de cuotas, como total_collections del reporte de
             -- movimientos de caja (#190).
             'collections',
                COALESCE((cs.closure_snapshot -> 'collections' -> 'payments'      ->> 'cash')::float8, 0) +
                COALESCE((cs.closure_snapshot -> 'collections' -> 'payments'      ->> 'transfer')::float8, 0),
             -- Enganches y cuotas adelantadas históricas (PREPAID_INSTALLMENT):
             -- aparte de los cobros, como total_down_payments (#190).
             'down_payments',
                COALESCE((cs.closure_snapshot -> 'collections' -> 'down_payments' ->> 'cash')::float8, 0) +
                COALESCE((cs.closure_snapshot -> 'collections' -> 'down_payments' ->> 'transfer')::float8, 0),
             -- Ingresos manuales (sin el fondeo desde Caja General, que va en fundings, #128):
             -- aparte de los cobros, igual que en el reporte de movimientos (#182).
             'manual_incomes',
                COALESCE((cs.closure_snapshot -> 'collections' -> 'manual_incomes' ->> 'cash')::float8, 0) +
                COALESCE((cs.closure_snapshot -> 'collections' -> 'manual_incomes' ->> 'transfer')::float8, 0),
             -- Fondeos desde Caja General (#128): no son cobranzas ni capital nuevo.
             'fundings',
               COALESCE((cs.closure_snapshot -> 'collections' -> 'fundings' ->> 'cash')::float8, 0) +
               COALESCE((cs.closure_snapshot -> 'collections' -> 'fundings' ->> 'transfer')::float8, 0),
             'expenses',
               COALESCE((cs.closure_snapshot -> 'outflows' -> 'expenses' ->> 'cash')::float8, 0) +
               COALESCE((cs.closure_snapshot -> 'outflows' -> 'expenses' ->> 'transfer')::float8, 0),
             -- Préstamos desembolsados y reintegros: aparte de los gastos (#135).
             'loans',
               COALESCE((cs.closure_snapshot -> 'outflows' -> 'loans' ->> 'cash')::float8, 0) +
               COALESCE((cs.closure_snapshot -> 'outflows' -> 'loans' ->> 'transfer')::float8, 0),
             'drops',
               COALESCE((cs.closure_snapshot -> 'drops' ->> 'cash')::float8, 0) +
               COALESCE((cs.closure_snapshot -> 'drops' ->> 'transfer')::float8, 0),
             'difference',
               COALESCE(cs.closure_total_difference::float8, 0)
           ) END AS summary
    FROM cash_sessions cs
    JOIN business_days bd ON bd.id = cs.business_day_id
    JOIN users u          ON u.id  = cs.owner_user_id
    WHERE 1=1`;
  const params = [];
  if (filters.status) {
    params.push(filters.status);
    q += ` AND cs.status = $${params.length}`;
  }
  if (filters.ownerUserId) {
    params.push(filters.ownerUserId);
    q += ` AND cs.owner_user_id = $${params.length}`;
  }
  if (filters.businessDayId) {
    params.push(filters.businessDayId);
    q += ` AND cs.business_day_id = $${params.length}`;
  }
  if (filters.businessDate) {
    params.push(filters.businessDate);
    q += ` AND bd.business_date = $${params.length}::date`;
  }
  if (filters.branchId) {
    params.push(filters.branchId);
    q += ` AND bd.branch_id = $${params.length}`;
  }
  q += ` ORDER BY cs.opened_at DESC, cs.id DESC`;
  return runListQuery(q, params, filters.pagination);
};

const create = async (
  client,
  { businessDayId, ownerUserId, openedBy, openingAmount, observations },
) => {
  const r = await client.query(
    `INSERT INTO cash_sessions
       (business_day_id, owner_user_id, opened_by, opening_amount, observations)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, business_day_id, owner_user_id, opened_at, opened_by,
               opening_amount::float8 AS opening_amount,
               status, observations`,
    [businessDayId, ownerUserId, openedBy, openingAmount, observations || null],
  );
  return r.rows[0];
};

/**
 * Transición OPEN → CLOSED con snapshot y totales.
 * Guard SQL: solo procede si la sesión está en OPEN.
 */
const close = async (client, id, { closedBy, snapshot, totalDifference, diffStatus }) => {
  const r = await client.query(
    `UPDATE cash_sessions
     SET status = 'CLOSED',
         closed_at = NOW(),
         closed_by = $2,
         closure_snapshot = $3,
         closure_total_difference = $4,
         closure_difference_status = $5
     WHERE id = $1 AND status = 'OPEN'
     RETURNING id, status, closed_at, closure_total_difference::float8 AS closure_total_difference,
               closure_difference_status`,
    [id, closedBy, snapshot, totalDifference, diffStatus],
  );
  return r.rows[0] || null;
};

/**
 * Transición OPEN → PENDING_RECONCILIATION (caja olvidada o marcada manualmente).
 */
const markPending = async (client, id, { reason }) => {
  const r = await client.query(
    `UPDATE cash_sessions
     SET status = 'PENDING_RECONCILIATION',
         pending_reconciliation_at = NOW(),
         pending_reconciliation_reason = $2
     WHERE id = $1 AND status = 'OPEN'
     RETURNING id, status, pending_reconciliation_at, pending_reconciliation_reason`,
    [id, reason],
  );
  return r.rows[0] || null;
};

/**
 * Bloquea (FOR UPDATE) las cajas OPEN de una jornada. El cierre forzado lo
 * llama ANTES de bloquear la jornada para respetar el orden caja → jornada
 * que usan cierre, drops e ingresos, y evitar deadlocks.
 * @param {import('pg').PoolClient} client - Cliente transaccional.
 * @param {string} businessDayId - Jornada cuyas cajas se bloquean.
 * @returns {Promise<string[]>} Ids de las cajas bloqueadas.
 */
const lockOpenSessionsByBusinessDay = async (client, businessDayId) => {
  const r = await client.query(
    `SELECT id FROM cash_sessions
     WHERE business_day_id = $1 AND status = 'OPEN'
     ORDER BY id
     FOR UPDATE`,
    [businessDayId],
  );
  return r.rows.map((row) => row.id);
};

/**
 * Cierre forzado de la jornada (#171): pasa sus cajas OPEN a
 * PENDING_RECONCILIATION para que solo quede la conciliación tardía.
 * @param {import('pg').PoolClient} client - Cliente transaccional.
 * @param {string} businessDayId - Jornada que se cierra a la fuerza.
 * @param {string} reason - Motivo que queda en la caja.
 * @returns {Promise<number>} Cantidad de cajas que pasaron a pendiente.
 */
const markOpenSessionsPendingByBusinessDay = async (client, businessDayId, reason) => {
  const r = await client.query(
    `UPDATE cash_sessions
     SET status = 'PENDING_RECONCILIATION',
         pending_reconciliation_at = NOW(),
         pending_reconciliation_reason = $2
     WHERE business_day_id = $1 AND status = 'OPEN'`,
    [businessDayId, reason],
  );
  return r.rowCount;
};

/**
 * Transición PENDING_RECONCILIATION → CLOSED por un supervisor/admin a posteriori.
 */
const reconcile = async (client, id, { reconciledBy, snapshot, totalDifference, diffStatus }) => {
  const r = await client.query(
    `UPDATE cash_sessions
     SET status = 'CLOSED',
         closed_at = COALESCE(closed_at, NOW()),
         closed_by = $2,
         reconciled_at = NOW(),
         reconciled_by = $2,
         closure_snapshot = $3,
         closure_total_difference = $4,
         closure_difference_status = $5
     WHERE id = $1 AND status = 'PENDING_RECONCILIATION'
     RETURNING id, status, closed_at, reconciled_at, reconciled_by,
               closure_total_difference::float8 AS closure_total_difference,
               closure_difference_status`,
    [id, reconciledBy, snapshot, totalDifference, diffStatus],
  );
  return r.rows[0] || null;
};

// ── Closure details (cierre por método de pago) ────────────────────────────

const insertClosureDetails = async (client, cashSessionId, details) => {
  if (!details || !details.length) return [];
  const values = details
    .map((_, i) => {
      const b = i * 6;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`;
    })
    .join(', ');
  const params = details.flatMap((d) => [
    cashSessionId,
    d.payment_method,
    d.expected_amount,
    d.declared_amount,
    d.difference,
    d.difference_status,
  ]);
  const r = await client.query(
    `INSERT INTO cash_session_closure_details
       (cash_session_id, payment_method, expected_amount, declared_amount, difference, difference_status)
     VALUES ${values}
     RETURNING id, payment_method,
               expected_amount::float8 AS expected_amount,
               declared_amount::float8 AS declared_amount,
               difference::float8     AS difference,
               difference_status`,
    params,
  );
  return r.rows;
};

const findClosureDetailsBySession = async (cashSessionId) => {
  const r = await pool.query(
    `SELECT id, payment_method,
            expected_amount::float8 AS expected_amount,
            declared_amount::float8 AS declared_amount,
            difference::float8      AS difference,
            difference_status, notes
     FROM cash_session_closure_details
     WHERE cash_session_id = $1
     ORDER BY payment_method`,
    [cashSessionId],
  );
  return r.rows;
};

// ── Drops (retiros parciales) ──────────────────────────────────────────────

const createDrop = async (
  client,
  cashSessionId,
  {
    amount,
    paymentMethod,
    destination,
    destinationAccountId,
    reason,
    receiptReference,
    performedBy,
  },
) => {
  // destination_account_id es NOT NULL en DB (migración 025) y es responsabilidad
  // del service resolverlo antes de llamar (cashSessions.service.resolveDropDestinationAccount).
  // IMP-4: eliminado el COALESCE → SELECT fallback (era frágil: no filtraba
  // is_active y podía devolver NULL si todas las cuentas estaban inactivas,
  // produciendo un 500 confuso en vez del 409 ACCOUNT_INACTIVE del service).
  if (!destinationAccountId)
    throw new Error('createDrop: destinationAccountId es obligatorio (resolverlo en el service).');

  const r = await client.query(
    `INSERT INTO cash_session_drops
       (cash_session_id, amount, payment_method, destination, destination_account_id,
        reason, receipt_reference, performed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, cash_session_id, amount::float8 AS amount, payment_method,
               destination, destination_account_id, reason, receipt_reference, status,
               performed_by, performed_at`,
    [
      cashSessionId,
      amount,
      paymentMethod,
      destination,
      destinationAccountId,
      reason || null,
      receiptReference || null,
      performedBy,
    ],
  );
  return r.rows[0];
};

const reverseDrop = async (client, dropId, { reversedBy, reason }) => {
  const r = await client.query(
    `UPDATE cash_session_drops
     SET status = 'REVERSED',
         reversed_at = NOW(),
         reversed_by = $2,
         reversed_reason = $3
     WHERE id = $1 AND status = 'ACTIVE'
     RETURNING id, status, reversed_at, reversed_by, reversed_reason`,
    [dropId, reversedBy, reason],
  );
  return r.rows[0] || null;
};

const findDropById = async (id, db = pool) => {
  const r = await db.query(
    `SELECT id, cash_session_id, amount::float8 AS amount, payment_method,
            destination, destination_account_id, reason, receipt_reference, status,
            performed_by, performed_at, reversed_at, reversed_by, reversed_reason
     FROM cash_session_drops WHERE id = $1`,
    [id],
  );
  return r.rows[0] || null;
};

const findDropsBySession = async (cashSessionId) => {
  const r = await pool.query(
    `SELECT id, amount::float8 AS amount, payment_method, destination,
            destination_account_id, reason,
            receipt_reference, status, performed_by, performed_at,
            reversed_at, reversed_by, reversed_reason
     FROM cash_session_drops
     WHERE cash_session_id = $1
     ORDER BY performed_at DESC`,
    [cashSessionId],
  );
  return r.rows;
};

// ── Ingresos manuales ──────────────────────────────────────────────────────

const MANUAL_INCOME_COLUMNS = `id, cash_session_id, amount::float8 AS amount,
  amount_cash::float8 AS amount_cash, amount_transfer::float8 AS amount_transfer,
  payment_method, description, receipt_reference, source, client_request_id,
  created_by, created_at`;

/**
 * Inserta una entrada de dinero imputada a una caja operativa: un ingreso
 * manual (source MANUAL, capital nuevo) o un fondeo desde Caja General
 * (source GENERAL_CASH, #128).
 * @param {import('pg').PoolClient} client - Cliente transaccional.
 * @param {string} cashSessionId - Caja operativa OPEN.
 * @param {object} data - Datos del ingreso manual.
 */
const createManualIncome = async (
  client,
  cashSessionId,
  {
    amount,
    amountCash,
    amountTransfer,
    paymentMethod,
    description,
    receiptReference,
    createdBy,
    source = 'MANUAL',
    clientRequestId = null,
  },
) => {
  const r = await client.query(
    `INSERT INTO cash_session_manual_incomes
       (cash_session_id, amount, amount_cash, amount_transfer, payment_method, description,
        receipt_reference, created_by, source, client_request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${MANUAL_INCOME_COLUMNS}`,
    [
      cashSessionId,
      amount,
      amountCash || 0,
      amountTransfer || 0,
      paymentMethod,
      description,
      receiptReference || null,
      createdBy,
      source,
      clientRequestId,
    ],
  );
  return r.rows[0];
};

/**
 * Nombre del usuario (responsable de la caja) para trazabilidad en Caja General.
 * @param {import('pg').PoolClient} client - Cliente transaccional.
 * @param {string} userId - Id del usuario.
 * @returns {Promise<string|null>} full_name, o null si no existe.
 */
const findUserFullName = async (client, userId) => {
  const r = await client.query(`SELECT full_name FROM users WHERE id = $1`, [userId]);
  return r.rows[0]?.full_name || null;
};

/**
 * Busca un ingreso de caja por su clave de idempotencia (#128).
 * @param {import('pg').PoolClient} client - Cliente transaccional.
 * @param {string} clientRequestId - UUID que mandó el cliente.
 * @returns {Promise<object|null>} El ingreso, o null si no existe.
 */
const findManualIncomeByClientRequestId = async (client, clientRequestId) => {
  const r = await client.query(
    `SELECT ${MANUAL_INCOME_COLUMNS}
       FROM cash_session_manual_incomes
      WHERE client_request_id = $1`,
    [clientRequestId],
  );
  return r.rows[0] || null;
};

// ── Totales calculados para X report y snapshot al cierre ──────────────────

/**
 * Calcula totales agregados de la sesión:
 *   · drops activos por método.
 *   · cobros aprobados (payments) por método. is_reversal=TRUE se RESTAN
 *     (las reversiones se imputan a la caja del admin que revierte).
 *   · enganches/prepaids (credit_down_payments) por método.
 *   · gastos (expenses) por método.
 *   · comisiones liquidadas por método.
 *   · conversiones (cash_conversions) — delta neto por método.
 *
 * Todos los queries filtran por cash_session_id directamente: nada de
 * approved_at::date o register_date — esa fue la idea central del rediseño.
 *
 * @param {string} cashSessionId
 * @param {import('pg').Pool|import('pg').PoolClient} [db=pool]
 * @returns {Promise<object>}
 */
const computeSessionTotals = async (cashSessionId, db = pool) => {
  // Fase 3: commission_liquidations dejó de imputarse a la caja del admin
  // (ahora va a Caja General vía cash_account_movements/SALARY_PAYMENT). Las
  // keys outflows_commissions_* se mantienen en 0 para preservar el formato
  // v1 del closure_snapshot. Cuando se versione el snapshot a v2, estas keys
  // pueden eliminarse del retorno.
  const [drops, payments, downPays, manualIncomes, expenses, loans, conversions] =
    await Promise.all([
      db.query(
        `SELECT
         COALESCE(SUM(amount) FILTER (WHERE payment_method='CASH'     AND status='ACTIVE'), 0)::float8 AS drops_cash,
         COALESCE(SUM(amount) FILTER (WHERE payment_method='TRANSFER' AND status='ACTIVE'), 0)::float8 AS drops_transfer,
         COUNT(*) FILTER (WHERE status='ACTIVE')::int   AS drops_active_count,
         COUNT(*) FILTER (WHERE status='REVERSED')::int AS drops_reversed_count
       FROM cash_session_drops
       WHERE cash_session_id = $1`,
        [cashSessionId],
      ),
      // payments: aprobados directos suman; reversiones (is_reversal=TRUE) restan.
      // Se agrega por amount_cash/amount_transfer (no por payment_method) para
      // soportar cobros mixtos: un mismo payment puede aportar a CASH y a
      // TRANSFER a la vez. Para cobros de un solo medio, la columna del otro
      // medio es 0 y el resultado es idéntico al filtrado por payment_method.
      db.query(
        `SELECT
         COALESCE(SUM(CASE WHEN is_reversal THEN -amount_cash     ELSE amount_cash     END), 0)::float8 AS payments_cash,
         COALESCE(SUM(CASE WHEN is_reversal THEN -amount_transfer ELSE amount_transfer END), 0)::float8 AS payments_transfer
       FROM payments
       WHERE cash_session_id = $1
         AND status = 'APPROVED'`,
        [cashSessionId],
      ),
      // Ingresos por adelantado de un crédito: enganche (DOWN_PAYMENT) y cuotas
      // pagadas por adelantado al aprobar (PREPAID_INSTALLMENT). Ambos son dinero
      // real recibido e imputado con cash_session_id, así que ambos deben sumar a
      // la caja. Antes solo se contaba DOWN_PAYMENT, por lo que las cuotas
      // pre-pagadas quedaban fuera del esperado y aparecían como sobrante.
      db.query(
        `SELECT
         COALESCE(SUM(amount_cash),     0)::float8 AS down_payments_cash,
         COALESCE(SUM(amount_transfer), 0)::float8 AS down_payments_transfer
       FROM credit_down_payments
       WHERE cash_session_id = $1
         AND payment_type IN ('DOWN_PAYMENT', 'PREPAID_INSTALLMENT')`,
        [cashSessionId],
      ),
      db.query(
        `SELECT
         COALESCE(SUM(amount_cash),     0)::float8 AS manual_incomes_cash,
         COALESCE(SUM(amount_transfer), 0)::float8 AS manual_incomes_transfer,
         COALESCE(SUM(amount_cash)     FILTER (WHERE source = 'GENERAL_CASH'), 0)::float8 AS fundings_cash,
         COALESCE(SUM(amount_transfer) FILTER (WHERE source = 'GENERAL_CASH'), 0)::float8 AS fundings_transfer
       FROM cash_session_manual_incomes
       WHERE cash_session_id = $1`,
        [cashSessionId],
      ),
      db.query(
        `SELECT
         COALESCE(SUM(amount) FILTER (WHERE payment_method='CASH'),     0)::float8 AS expenses_cash,
         COALESCE(SUM(amount) FILTER (WHERE payment_method='TRANSFER'), 0)::float8 AS expenses_transfer
       FROM expenses
       WHERE cash_session_id = $1
         AND status = 'ACTIVE'`,
        [cashSessionId],
      ),
      // Egreso de préstamos (LOAN) desembolsados desde esta caja (rama DAILY),
      // cada parte en su medio (#214).
      // También suma las devoluciones de sobrepago por cambio de plan (P10 / #45),
      // que siguen siendo solo efectivo: ambas son dinero entregado al cliente
      // por un crédito, y así el esperado de caja las descuenta sin cambiar la
      // fórmula de cashSessions.calculations.
      db.query(
        `SELECT
         (SELECT COALESCE(SUM(disbursement_cash), 0)
            FROM credits
           WHERE disbursement_cash_session_id = $1
             AND type = 'LOAN')::float8 AS loans_cash,
         (SELECT COALESCE(SUM(disbursement_transfer), 0)
            FROM credits
           WHERE disbursement_cash_session_id = $1
             AND type = 'LOAN')::float8 AS loans_transfer,
         (SELECT COALESCE(SUM(excess_amount), 0)
            FROM credit_plan_changes
           WHERE refund_cash_session_id = $1
             AND excess_disposition = 'REFUND')::float8 AS refunds_cash`,
        [cashSessionId],
      ),
      db.query(
        `SELECT
         COALESCE(SUM(CASE WHEN source_method='CASH'     THEN -amount
                           WHEN target_method='CASH'     THEN  amount
                           ELSE 0 END), 0)::float8 AS conversions_cash_delta,
         COALESCE(SUM(CASE WHEN source_method='TRANSFER' THEN -amount
                           WHEN target_method='TRANSFER' THEN  amount
                           ELSE 0 END), 0)::float8 AS conversions_transfer_delta
       FROM cash_conversions
       WHERE cash_session_id = $1`,
        [cashSessionId],
      ),
    ]);

  return {
    drops_cash: drops.rows[0].drops_cash,
    drops_transfer: drops.rows[0].drops_transfer,
    drops_active_count: drops.rows[0].drops_active_count,
    drops_reversed_count: drops.rows[0].drops_reversed_count,
    collections_payments_cash: payments.rows[0].payments_cash,
    collections_payments_transfer: payments.rows[0].payments_transfer,
    collections_down_payments_cash: downPays.rows[0].down_payments_cash,
    collections_down_payments_transfer: downPays.rows[0].down_payments_transfer,
    collections_manual_incomes_cash: manualIncomes.rows[0].manual_incomes_cash,
    collections_manual_incomes_transfer: manualIncomes.rows[0].manual_incomes_transfer,
    // Parte de los ingresos que es fondeo desde Caja General (#128): ya está
    // incluida en collections_manual_incomes_*; se expone para no confundirla
    // con capital nuevo en reportes y snapshots.
    collections_fundings_cash: manualIncomes.rows[0].fundings_cash,
    collections_fundings_transfer: manualIncomes.rows[0].fundings_transfer,
    outflows_expenses_cash: expenses.rows[0].expenses_cash,
    outflows_expenses_transfer: expenses.rows[0].expenses_transfer,
    outflows_commissions_cash: 0, // DEPRECATED: ahora se imputa a Caja General
    outflows_commissions_transfer: 0, // DEPRECATED
    // Incluye las devoluciones de sobrepago (desglosadas en la key siguiente).
    outflows_loans_cash: loans.rows[0].loans_cash + loans.rows[0].refunds_cash,
    outflows_plan_change_refunds_cash: loans.rows[0].refunds_cash,
    outflows_loans_transfer: loans.rows[0].loans_transfer,
    conversions_cash_delta: conversions.rows[0].conversions_cash_delta,
    conversions_transfer_delta: conversions.rows[0].conversions_transfer_delta,
  };
};

// ── Movimientos y conversiones (#150, antes en cashRegister) ───────────────

/**
 * Crea un movimiento de conversión entre efectivo y transferencia.
 * @param {object} client - Cliente de transacción pg.
 * @param {object} params - Datos de la conversión.
 * @returns {Promise<object>} Conversión creada.
 */
const createConversion = async (
  client,
  { registerDate, criteria, sourceMethod, targetMethod, amount, notes, createdBy, cashSessionId },
) => {
  const r = await client.query(
    `INSERT INTO cash_conversions
       (register_date, criteria, source_method, target_method, amount, notes, created_by, cash_session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id,
               register_date::text,
               criteria,
               source_method,
               target_method,
               amount::float8,
               notes,
               created_by,
               cash_session_id,
               created_at`,
    [
      registerDate,
      criteria,
      sourceMethod,
      targetMethod,
      amount,
      notes || null,
      createdBy,
      cashSessionId || null,
    ],
  );
  return r.rows[0];
};

/**
 * Lista los movimientos imputados a una caja operativa en una sola consulta,
 * incluidos los egresos por desembolso de préstamos y devoluciones por cambio de plan.
 * `credit_id` viene informado en cobros, anticipos y egresos de préstamo (null en el resto).
 * `payment_id` solo en los cobros (#224): con él, Caja abre el detalle del cobro. En esas
 * filas es igual al `id` (el id del cobro); la columna existe para distinguir un cobro de
 * un anticipo o un desembolso, que también traen `credit_id`.
 * @param {string} cashSessionId - Caja operativa a consultar.
 * @returns {Promise<object[]>} Movimientos normalizados para la vista de jornada.
 */
const findMovementsBySessionId = async (cashSessionId) => {
  const r = await pool.query(
    `SELECT id, concepto, fecha_hora, responsable, tipo, monto, metodo_pago, credit_id, payment_id,
            monto_efectivo, monto_transferencia, source
     FROM (
       SELECT
         p.id,
         ${movementConceptCase('p', 'cr')} AS concepto,
         p.approved_at AS fecha_hora,
         COALESCE(approver.full_name, collector.full_name, 'Sistema') AS responsable,
         CASE WHEN COALESCE(p.is_reversal, FALSE) THEN 'EGRESO' ELSE 'INGRESO' END AS tipo,
         p.amount_received::float8 AS monto,
         CASE p.payment_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE p.payment_method
         END AS metodo_pago,
         cr.id AS credit_id,
         p.id AS payment_id,
         p.amount_cash::float8 AS monto_efectivo,
         p.amount_transfer::float8 AS monto_transferencia,
         NULL::text AS source
       FROM payments p
       LEFT JOIN users approver ON approver.id = p.approved_by
       LEFT JOIN users collector ON collector.id = p.collector_id
       LEFT JOIN installments i ON i.id = p.installment_id
       LEFT JOIN credits cr ON cr.id = i.credit_id
       WHERE p.cash_session_id = $1
         AND p.status = 'APPROVED'

       UNION ALL

       SELECT
         e.id,
         e.description AS concepto,
         e.created_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'EGRESO' AS tipo,
         e.amount::float8 AS monto,
         CASE e.payment_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE e.payment_method
         END AS metodo_pago,
         NULL::uuid AS credit_id,
         NULL::uuid AS payment_id,
         (CASE WHEN e.payment_method = 'CASH' THEN e.amount ELSE 0 END)::float8 AS monto_efectivo,
         (CASE WHEN e.payment_method = 'TRANSFER' THEN e.amount ELSE 0 END)::float8 AS monto_transferencia,
         NULL::text AS source
       FROM expenses e
       LEFT JOIN users u ON u.id = e.created_by
       WHERE e.cash_session_id = $1
         AND e.status = 'ACTIVE'

       UNION ALL

       SELECT
         mi.id,
         mi.description AS concepto,
         mi.created_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'INGRESO' AS tipo,
         mi.amount::float8 AS monto,
         CASE mi.payment_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE mi.payment_method
         END AS metodo_pago,
         NULL::uuid AS credit_id,
         NULL::uuid AS payment_id,
         mi.amount_cash::float8 AS monto_efectivo,
         mi.amount_transfer::float8 AS monto_transferencia,
         mi.source AS source
       FROM cash_session_manual_incomes mi
       LEFT JOIN users u ON u.id = mi.created_by
       WHERE mi.cash_session_id = $1

       UNION ALL

       SELECT
         cdp.id,
         CASE cdp.payment_type
           WHEN 'PREPAID_INSTALLMENT' THEN 'Anticipo de cuotas'
           ELSE 'Anticipo / venta'
         END AS concepto,
         cdp.created_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'INGRESO' AS tipo,
         cdp.amount::float8 AS monto,
         CASE cdp.payment_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE cdp.payment_method
         END AS metodo_pago,
         cdp.credit_id AS credit_id,
         NULL::uuid AS payment_id,
         cdp.amount_cash::float8 AS monto_efectivo,
         cdp.amount_transfer::float8 AS monto_transferencia,
         NULL::text AS source
       FROM credit_down_payments cdp
       LEFT JOIN users u ON u.id = cdp.approved_by
       WHERE cdp.cash_session_id = $1
         AND cdp.payment_type IN ('DOWN_PAYMENT', 'PREPAID_INSTALLMENT')

       UNION ALL

       SELECT
         cc.id,
         CONCAT('Conversión ',
           CASE cc.source_method WHEN 'CASH' THEN 'EFECTIVO' ELSE 'TRANSFERENCIA' END,
           ' a ',
           CASE cc.target_method WHEN 'CASH' THEN 'EFECTIVO' ELSE 'TRANSFERENCIA' END
         ) AS concepto,
         cc.created_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'CONVERSION' AS tipo,
         cc.amount::float8 AS monto,
         CONCAT(
           CASE cc.source_method WHEN 'CASH' THEN 'EFECTIVO' ELSE 'TRANSFERENCIA' END,
           ' → ',
           CASE cc.target_method WHEN 'CASH' THEN 'EFECTIVO' ELSE 'TRANSFERENCIA' END
         ) AS metodo_pago,
         NULL::uuid AS credit_id,
         NULL::uuid AS payment_id,
         (CASE WHEN cc.source_method = 'CASH' THEN -cc.amount WHEN cc.target_method = 'CASH' THEN cc.amount ELSE 0 END)::float8 AS monto_efectivo,
         (CASE WHEN cc.source_method = 'TRANSFER' THEN -cc.amount WHEN cc.target_method = 'TRANSFER' THEN cc.amount ELSE 0 END)::float8 AS monto_transferencia,
         NULL::text AS source
       FROM cash_conversions cc
       LEFT JOIN users u ON u.id = cc.created_by
       WHERE cc.cash_session_id = $1

       UNION ALL

       -- Drops activos: salen de la caja hacia Caja General (mismo criterio
       -- que computeSessionTotals: los revertidos no cuentan).
       SELECT
         d.id,
         'Drop a ' || d.destination || COALESCE(' · ' || d.reason, '') AS concepto,
         d.performed_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'EGRESO' AS tipo,
         d.amount::float8 AS monto,
         CASE d.payment_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE d.payment_method
         END AS metodo_pago,
         NULL::uuid AS credit_id,
         NULL::uuid AS payment_id,
         (CASE WHEN d.payment_method = 'CASH' THEN d.amount ELSE 0 END)::float8 AS monto_efectivo,
         (CASE WHEN d.payment_method = 'TRANSFER' THEN d.amount ELSE 0 END)::float8 AS monto_transferencia,
         NULL::text AS source
       FROM cash_session_drops d
       LEFT JOIN users u ON u.id = d.performed_by
       WHERE d.cash_session_id = $1
         AND d.status = 'ACTIVE'

       UNION ALL

       -- Desembolso de préstamos (LOAN) desde esta caja: mismo criterio que
       -- computeSessionTotals (outflows_loans_*), cada parte en su medio (#127, #214).
       SELECT
         c.id,
         'Desembolso préstamo · ' || cu.full_name AS concepto,
         c.approved_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'EGRESO' AS tipo,
         c.total_amount::float8 AS monto,
         CASE c.disbursement_method
           WHEN 'CASH' THEN 'EFECTIVO'
           WHEN 'TRANSFER' THEN 'TRANSFERENCIA'
           ELSE c.disbursement_method
         END AS metodo_pago,
         c.id AS credit_id,
         NULL::uuid AS payment_id,
         c.disbursement_cash::float8 AS monto_efectivo,
         c.disbursement_transfer::float8 AS monto_transferencia,
         NULL::text AS source
       FROM credits c
       JOIN customers cu ON cu.id = c.customer_id
       LEFT JOIN users u ON u.id = c.approved_by
       WHERE c.disbursement_cash_session_id = $1
         AND c.type = 'LOAN'

       UNION ALL

       -- Devolución en efectivo del sobrepago por cambio de plan (#127).
       SELECT
         pc.id,
         'Devolución por cambio de plan · ' || cu.full_name AS concepto,
         pc.executed_at AS fecha_hora,
         COALESCE(u.full_name, 'Sistema') AS responsable,
         'EGRESO' AS tipo,
         pc.excess_amount::float8 AS monto,
         'EFECTIVO' AS metodo_pago,
         pc.credit_id,
         NULL::uuid AS payment_id,
         pc.excess_amount::float8 AS monto_efectivo,
         0::float8 AS monto_transferencia,
         NULL::text AS source
       FROM credit_plan_changes pc
       JOIN credits c ON c.id = pc.credit_id
       JOIN customers cu ON cu.id = c.customer_id
       LEFT JOIN users u ON u.id = pc.executed_by
       WHERE pc.refund_cash_session_id = $1
         AND pc.excess_disposition = 'REFUND'
     ) movements
     ORDER BY fecha_hora DESC`,
    [cashSessionId],
  );
  return r.rows;
};

module.exports = {
  findActiveSessionByBusinessDay,
  findAnySessionByBusinessDay,
  lockActiveSessionByBusinessDay,
  lockActiveSessionForCurrentJornada,
  findById,
  findUserFullName,
  findByIdWithDetails,
  lockAndGetById,
  findAll,
  create,
  close,
  markPending,
  lockOpenSessionsByBusinessDay,
  markOpenSessionsPendingByBusinessDay,
  reconcile,
  insertClosureDetails,
  findClosureDetailsBySession,
  createDrop,
  reverseDrop,
  findDropById,
  findDropsBySession,
  createManualIncome,
  findManualIncomeByClientRequestId,
  computeSessionTotals,
  createConversion,
  findMovementsBySessionId,
};
