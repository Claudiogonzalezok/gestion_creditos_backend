// ═══════════════════════════════════════════════════════════════════════════
// @deprecated MÓDULO LEGACY (cash_registers + cash_movements + dashboard)
// ═══════════════════════════════════════════════════════════════════════════
// Post-Fase 1+2+3 + auditoría IMP-1/IMP-8 (Camino 2 — deprecación blanda):
//
//   La autoridad operativa pasó a:
//     - business_days  (estado contable de la jornada)
//     - cash_sessions  (caja física de cada usuario)
//     - cash_account_movements (libro contable de Caja General y futuras cuentas)
//
//   Este módulo (cash_registers + cash_movements) se mantiene SOLO por
//   compatibilidad temporal con consumers existentes (dashboard antiguo,
//   reportes). NO se debe agregar lógica nueva ni nuevas dependencias acá.
//
//   La eliminación definitiva está planificada en la rama futura
//   feat/cash-system-cleanup, una vez que el frontend y los procesos hayan
//   migrado al nuevo modelo.
//
//   Ver auditoría completa en docs/audit-cash-2026-06-02.md (sección
//   "Bloque D — IMP-1 + IMP-8") y reporte final tras este commit.
// ═══════════════════════════════════════════════════════════════════════════

const pool = require('../../config/db');

// ── Totales de la jornada — alineados con la caja operativa (#131) ──────────
/**
 * Devuelve los ids de las cajas operativas de la jornada `date`.
 * La jornada se resuelve por business_days.business_date, la misma fecha
 * contable que usa el modelo de sesiones (no approved_at::date ni created_at::date,
 * que dependen de la zona horaria de la conexión).
 * @param {string|Date} date - Fecha de la jornada.
 * @returns {Promise<string[]>} Ids de cash_sessions (una por sucursal).
 */
const findSessionIdsByDate = async (date) => {
  const r = await pool.query(
    `SELECT cs.id
       FROM cash_sessions cs
       JOIN business_days bd ON bd.id = cs.business_day_id
      WHERE bd.business_date = $1::date`,
    [date],
  );
  return r.rows.map((row) => row.id);
};

/**
 * Suma computeSessionTotals de todas las cajas de la jornada y deriva los
 * agregados que consumen los endpoints legacy. Reutilizar computeSessionTotals
 * garantiza que reversiones, cobros MIXED, PREPAID_INSTALLMENT, desembolsos de
 * LOAN y reintegros por cambio de plan cuenten igual que en la caja.
 *
 * Los drops no se restan: son traspasos a Caja General, no ingresos ni egresos
 * del día. Con drops en 0, cash + transfer = esperado de la sesión - apertura.
 * @param {string|Date} date - Fecha de la jornada.
 * @returns {Promise<object>} Totales por medio, brutos, egresos, netos y conteos.
 */
const getJornadaTotals = async (date) => {
  // require diferido: cashSessions.queries no depende de este módulo, pero se
  // evita acoplar la carga del módulo legacy al grafo de cashSessions.
  const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
  const sessionIds = await findSessionIdsByDate(date);

  const keys = [
    'collections_payments_cash',
    'collections_payments_transfer',
    'collections_down_payments_cash',
    'collections_down_payments_transfer',
    'collections_manual_incomes_cash',
    'collections_manual_incomes_transfer',
    'outflows_expenses_cash',
    'outflows_expenses_transfer',
    'outflows_loans_cash',
    'outflows_loans_transfer',
    'conversions_cash_delta',
    'conversions_transfer_delta',
  ];
  const t = Object.fromEntries(keys.map((k) => [k, 0]));
  const perSession = await Promise.all(
    sessionIds.map((id) => cashSessionsQueries.computeSessionTotals(id)),
  );
  for (const totals of perSession) for (const k of keys) t[k] += totals[k];

  const counts = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM payments
         WHERE cash_session_id = ANY($1::uuid[]) AND status = 'APPROVED' AND NOT is_reversal)::int AS approved_count,
       (SELECT COUNT(*) FROM credit_down_payments
         WHERE cash_session_id = ANY($1::uuid[])
           AND payment_type IN ('DOWN_PAYMENT', 'PREPAID_INSTALLMENT'))::int AS down_payments_count,
       (SELECT COUNT(*) FROM expenses WHERE cash_session_id = ANY($1::uuid[]))::int AS expenses_count`,
    [sessionIds],
  );

  const grossCash =
    t.collections_payments_cash +
    t.collections_down_payments_cash +
    t.collections_manual_incomes_cash;
  const grossTransfer =
    t.collections_payments_transfer +
    t.collections_down_payments_transfer +
    t.collections_manual_incomes_transfer;
  const outflowsCash = t.outflows_expenses_cash + t.outflows_loans_cash;
  const outflowsTransfer = t.outflows_expenses_transfer + t.outflows_loans_transfer;

  return {
    ...t,
    ...counts.rows[0],
    gross_cash: grossCash,
    gross_transfer: grossTransfer,
    total_outflows: outflowsCash + outflowsTransfer,
    cash_amount: grossCash - outflowsCash + t.conversions_cash_delta,
    transfer_amount: grossTransfer - outflowsTransfer + t.conversions_transfer_delta,
  };
};

// ── Pre-cargas pendientes de la jornada ───────────────────────
/**
 * Pre-cargas PENDING creadas en la fecha. Las pre-cargas no tienen caja
 * (no requieren caja abierta), así que se siguen filtrando por fecha de alta.
 * @param {string} date - Fecha 'YYYY-MM-DD'.
 * @returns {Promise<{count: number, amount: number}>}
 */
const getPendingPaymentsToday = async (date) => {
  const r = await pool.query(
    `SELECT
       COUNT(*)::int                                    AS count,
       COALESCE(SUM(amount_received), 0)::float8        AS amount
     FROM payments
     WHERE status = 'PENDING'
       AND created_at::date = $1::date`,
    [date],
  );
  return r.rows[0];
};

// ── Dashboard del día ─────────────────────────────────────────
/**
 * Dashboard diario de la caja vieja, calculado con los totales de la caja de
 * la jornada (#131). Comisiones no se incluyen: son tesorería (Caja General).
 * @param {string} date - Fecha de la jornada.
 * @returns {Promise<object>} Resumen consolidado de caja.
 */
const getDashboard = async (date) => {
  const [t, pending] = await Promise.all([getJornadaTotals(date), getPendingPaymentsToday(date)]);
  const totalCollected = t.gross_cash + t.gross_transfer;
  return {
    cash_amount: t.cash_amount,
    transfer_amount: t.transfer_amount,
    total_collected: totalCollected,
    total_outflows: t.total_outflows,
    net_balance: totalCollected - t.total_outflows,
    approved_count: t.approved_count,
    pending_count: pending.count,
    pending_amount: pending.amount,
    down_payments_total: t.collections_down_payments_cash + t.collections_down_payments_transfer,
    down_payments_count: t.down_payments_count,
    expenses_total: t.outflows_expenses_cash + t.outflows_expenses_transfer,
    expenses_count: t.expenses_count,
  };
};

// ── Totales del día para el cierre ────────────────────────────
/**
 * Totales usados por el cierre legacy, iguales a los de la caja de la jornada.
 * total_outflows incluye gastos, desembolsos de LOAN y reintegros por cambio de
 * plan. commissions_* se devuelven en 0 para preservar el shape (Fase 3).
 * @param {string} date - Fecha de la jornada.
 * @returns {Promise<object>} Totales brutos, egresos y netos por medio.
 */
const getDailyTotals = async (date) => {
  const t = await getJornadaTotals(date);
  return {
    gross_cash: t.gross_cash,
    gross_transfer: t.gross_transfer,
    expenses_cash: t.outflows_expenses_cash,
    expenses_transfer: t.outflows_expenses_transfer,
    commissions_cash: 0,
    commissions_transfer: 0,
    total_outflows: t.total_outflows,
    cash_amount: t.cash_amount,
    transfer_amount: t.transfer_amount,
  };
};

// ── Resumen pre-cierre (solo lectura) ────────────────────────
/**
 * Desglose del día antes del cierre, con los totales de la caja de la jornada.
 * "enganches" incluye DOWN_PAYMENT y PREPAID_INSTALLMENT; "cobros" ya netea
 * las reversiones y reparte los MIXED por medio. prestamos_efectivo se agrega
 * (desembolsos LOAN + reintegros) y entra en total_egresos.
 * @param {string} date - Fecha 'YYYY-MM-DD'.
 * @returns {Promise<object>} Desglose de ingresos, egresos, esperados y pendientes.
 */
const getPreClose = async (date) => {
  const [t, pending] = await Promise.all([getJornadaTotals(date), getPendingPaymentsToday(date)]);
  return {
    cobros_efectivo: t.collections_payments_cash,
    cobros_transferencia: t.collections_payments_transfer,
    enganches_efectivo: t.collections_down_payments_cash,
    enganches_transferencia: t.collections_down_payments_transfer,
    total_bruto: t.gross_cash + t.gross_transfer,
    gastos_efectivo: t.outflows_expenses_cash,
    gastos_transferencia: t.outflows_expenses_transfer,
    comisiones_efectivo: 0,
    comisiones_transferencia: 0,
    prestamos_efectivo: t.outflows_loans_cash,
    total_egresos: t.total_outflows,
    efectivo_esperado: t.cash_amount,
    transferencia_esperada: t.transfer_amount,
    pendientes_count: pending.count,
    pendientes_amount: pending.amount,
  };
};

// ── Jornada comercial activa ──────────────────────────────────
/**
 * Busca la fecha más reciente con actividad financiera que no tiene cierre de caja.
 * Permite determinar la jornada comercial activa cuando se trabaja pasada la medianoche.
 * Busca hasta 14 días atrás desde la fecha de referencia.
 * @param {string} today - Fecha de referencia YYYY-MM-DD.
 * @returns {Promise<string|null>} Fecha YYYY-MM-DD de la jornada activa, o null si no hay actividad abierta.
 */
const findUnclosedJornadaDate = async (today) => {
  const r = await pool.query(
    `SELECT MAX(activity_date)::text AS jornada_date
     FROM (
       SELECT created_at::date AS activity_date
       FROM payments
       WHERE status != 'REJECTED'
         AND created_at::date BETWEEN ($1::date - INTERVAL '14 days') AND $1::date
       UNION ALL
       SELECT register_date
       FROM credit_down_payments
       WHERE payment_type = 'DOWN_PAYMENT'
         AND register_date BETWEEN ($1::date - INTERVAL '14 days') AND $1::date
       UNION ALL
       SELECT register_date
       FROM expenses
       WHERE register_date BETWEEN ($1::date - INTERVAL '14 days') AND $1::date
     ) t
     WHERE activity_date NOT IN (
       SELECT register_date::date
       FROM cash_registers
       WHERE register_date >= ($1::date - INTERVAL '14 days')
     )`,
    [today],
  );
  return r.rows[0]?.jornada_date || null;
};

// ── Verifica si ya existe un cierre para la fecha ─────────────
const findByDate = async (date) => {
  const r = await pool.query(`SELECT id FROM cash_registers WHERE register_date = $1::date`, [
    date,
  ]);
  return r.rows[0] || null;
};

// ── Historial de cierres ──────────────────────────────────────
const findAll = async ({ dateFrom, dateTo, differenceStatus } = {}) => {
  let q = `
    SELECT cr.id, cr.register_date,
           cr.total_collected::float8, cr.cash_amount::float8,
           cr.transfer_amount::float8, cr.total_outflows::float8,
           cr.declared_cash::float8, cr.difference::float8,
           cr.difference_status, cr.observations, cr.created_at,
           u.full_name AS closed_by_name
    FROM cash_registers cr
    JOIN users u ON u.id = cr.closed_by
    WHERE 1=1`;
  const params = [];
  if (dateFrom) {
    params.push(dateFrom);
    q += ` AND cr.register_date >= $${params.length}`;
  }
  if (dateTo) {
    params.push(dateTo);
    q += ` AND cr.register_date <= $${params.length}`;
  }
  if (differenceStatus) {
    params.push(differenceStatus);
    q += ` AND cr.difference_status = $${params.length}`;
  }
  q += ` ORDER BY cr.register_date DESC`;
  return (await pool.query(q, params)).rows;
};

// ── Detalle de un cierre con desglose completo ────────────────
const findById = async (id) => {
  const registerResult = await pool.query(
    `SELECT cr.id, cr.register_date,
            cr.total_collected::float8, cr.cash_amount::float8,
            cr.transfer_amount::float8, cr.total_outflows::float8,
            cr.declared_cash::float8, cr.difference::float8,
            cr.difference_status, cr.observations, cr.created_at,
            u.full_name AS closed_by_name
     FROM cash_registers cr
     JOIN users u ON u.id = cr.closed_by
     WHERE cr.id = $1`,
    [id],
  );

  const register = registerResult.rows[0];
  if (!register) return null;

  // #131: el desglose sale de las cajas de la jornada (cash_session_id), igual
  // que los totales. Las reversiones se listan en negativo.
  const sessionIds = await findSessionIdsByDate(register.register_date);

  const [
    paymentsResult,
    downPaymentsResult,
    expensesResult,
    manualIncomesResult,
    conversionsResult,
  ] = await Promise.all([
    pool.query(
      `SELECT p.id,
              (CASE WHEN p.is_reversal THEN -p.amount_received ELSE p.amount_received END)::float8 AS amount_received,
              (CASE WHEN p.is_reversal THEN -p.amount_cash ELSE p.amount_cash END)::float8 AS amount_cash,
              (CASE WHEN p.is_reversal THEN -p.amount_transfer ELSE p.amount_transfer END)::float8 AS amount_transfer,
              p.is_reversal, p.payment_method,
              p.transfer_reference, p.approved_at,
              cu.full_name          AS customer_name,
              u.full_name           AS collector_name,
              i.installment_number
       FROM payments p
       JOIN users u        ON u.id  = p.collector_id
       JOIN installments i ON i.id  = p.installment_id
       JOIN credits c      ON c.id  = i.credit_id
       JOIN customers cu   ON cu.id = c.customer_id
       WHERE p.status = 'APPROVED'
         AND p.cash_session_id = ANY($1::uuid[])
       ORDER BY p.approved_at`,
      [sessionIds],
    ),
    pool.query(
      `SELECT cdp.id, cdp.amount::float8, cdp.payment_method,
              cdp.transfer_reference, cdp.payment_type, cdp.created_at,
              cu.full_name AS customer_name,
              u.full_name  AS approved_by_name
        FROM credit_down_payments cdp
        JOIN credits c    ON c.id  = cdp.credit_id
        JOIN customers cu ON cu.id = c.customer_id
        LEFT JOIN users u ON u.id  = cdp.approved_by
        WHERE cdp.cash_session_id = ANY($1::uuid[])
          AND cdp.payment_type IN ('DOWN_PAYMENT', 'PREPAID_INSTALLMENT')
        ORDER BY cdp.created_at`,
      [sessionIds],
    ),
    pool.query(
      `SELECT e.id, e.amount::float8, e.description, e.payment_method,
              e.transfer_reference, e.created_at,
              u.full_name AS created_by_name
       FROM expenses e
       JOIN users u ON u.id = e.created_by
       WHERE e.cash_session_id = ANY($1::uuid[])
       ORDER BY e.created_at`,
      [sessionIds],
    ),
    pool.query(
      `SELECT mi.id, mi.amount::float8, mi.amount_cash::float8, mi.amount_transfer::float8,
              mi.payment_method, mi.description, mi.created_at,
              u.full_name AS created_by_name
       FROM cash_session_manual_incomes mi
       LEFT JOIN users u ON u.id = mi.created_by
       WHERE mi.cash_session_id = ANY($1::uuid[])
       ORDER BY mi.created_at`,
      [sessionIds],
    ),
    pool.query(
      `SELECT cc.id, cc.amount::float8, cc.source_method, cc.target_method,
              cc.notes, cc.created_at,
              u.full_name AS created_by_name
       FROM cash_conversions cc
       LEFT JOIN users u ON u.id = cc.created_by
       WHERE cc.cash_session_id = ANY($1::uuid[])
       ORDER BY cc.created_at`,
      [sessionIds],
    ),
  ]);

  return {
    ...register,
    breakdown: {
      payments: paymentsResult.rows,
      down_payments: downPaymentsResult.rows,
      // Siempre vacío desde Fase 3: las liquidaciones son tesorería (Caja
      // General) y linkLiquidations es no-op, así que ningún cierre las tiene.
      // Se conserva la key para no romper el shape que consume el frontend.
      liquidations: [],
      expenses: expensesResult.rows,
      manual_incomes: manualIncomesResult.rows,
      conversions: conversionsResult.rows,
    },
  };
};

// ── Crear cierre ──────────────────────────────────────────────
const create = async (
  client,
  {
    registerDate,
    cashAmount,
    transferAmount,
    totalCollected,
    totalOutflows,
    declaredCash,
    difference,
    differenceStatus,
    observations,
    closedBy,
  },
) => {
  const r = await client.query(
    `INSERT INTO cash_registers
       (register_date, cash_amount, transfer_amount, total_collected,
        total_outflows, declared_cash, difference, difference_status, observations, closed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, register_date,
               total_collected::float8, total_outflows::float8,
               cash_amount::float8, transfer_amount::float8,
               declared_cash::float8, difference::float8,
               difference_status, observations, created_at`,
    [
      registerDate,
      cashAmount,
      transferAmount,
      totalCollected,
      totalOutflows,
      declaredCash,
      difference,
      differenceStatus,
      observations || null,
      closedBy,
    ],
  );
  return r.rows[0];
};

// ── Vincula liquidaciones del día al cierre recién creado ─────
/**
 * @deprecated CRIT-2 (Fase 3): no se llama más desde cashRegister.service.close.
 *   Post-Fase 3, commission_liquidations se imputa a Caja General vía
 *   cash_account_movements/SALARY_PAYMENT (con reference_type=COMMISSION_LIQUIDATION).
 *   Enlazar la liquidación al cierre legacy producía contradicciones: el cierre
 *   "se apropiaba" de un movimiento que ya estaba en otro libro.
 *   Se mantiene como no-op para no romper consumers/tests que la mockean.
 */
const linkLiquidations = async (/* client, cashRegisterId, date */) => {
  // No-op intencional. Ver JSDoc.
};

// #150: createConversion y findMovementsBySessionId se movieron a
// cashSessions.queries (modelo V4). Se re-exportan acá por compat legacy.
const {
  createConversion,
  findMovementsBySessionId,
} = require('../cashSessions/cashSessions.queries');

module.exports = {
  getDashboard,
  getDailyTotals,
  getPreClose,
  getPendingPaymentsToday,
  getJornadaTotals,
  findSessionIdsByDate,
  findByDate,
  findUnclosedJornadaDate,
  findAll,
  findById,
  create,
  linkLiquidations,
  createConversion,
  findMovementsBySessionId,
};
