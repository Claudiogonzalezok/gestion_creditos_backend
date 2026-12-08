const pool = require('../../config/db');
const { runListQuery } = require('../../utils/pagination');
const { movementConceptCase } = require('../../utils/movementConcept');
const { toCents, fromCents } = require('../../utils/money');

const findAll = async ({
  status,
  collector_id,
  installment_id,
  date_from,
  date_to,
  created_from,
  created_to,
  pagination,
} = {}) => {
  let q = `
    SELECT p.id, p.installment_id, p.amount_received::float8,
           p.amount_cash::float8, p.amount_transfer::float8, p.payment_method,
           p.transfer_reference, p.status, p.rejection_reason, p.notes, p.next_visit_date, p.created_at,
           p.approved_at, p.approved_by,
           -- approved_by = collector_id en un REJECTED → anulada por el cobrador (#208).
           p.collector_id,
           p.is_reversal, p.admin_direct, p.parent_payment_id,
           (SELECT id FROM payments rev WHERE rev.reversed_by_payment_id = p.id LIMIT 1) AS reversal_payment_id,
           i.installment_number, i.amount_due::float8, i.due_date,
           c.id AS credit_id, c.type AS credit_type,
           ${movementConceptCase('p', 'c')} AS concepto,
           cu.full_name AS customer_name, cu.dni AS customer_dni,
           u.full_name  AS collector_name
    FROM payments p
    JOIN installments i ON i.id  = p.installment_id
    JOIN credits c      ON c.id  = i.credit_id
    JOIN customers cu   ON cu.id = c.customer_id
    LEFT JOIN users u   ON u.id  = p.collector_id
    WHERE 1=1`;
  const params = [];
  if (status) {
    params.push(status);
    q += ` AND p.status = $${params.length}`;
  }
  if (collector_id) {
    params.push(collector_id);
    q += ` AND p.collector_id = $${params.length}`;
  }
  if (installment_id) {
    params.push(installment_id);
    q += ` AND p.installment_id = $${params.length}`;
  }
  // Filtro por fecha sobre approved_at (fecha en que se acreditó el cobro). Los
  // cobros sin aprobar (approved_at NULL) quedan fuera cuando se aplica el rango.
  if (date_from) {
    params.push(date_from);
    q += ` AND p.approved_at::date >= $${params.length}`;
  }
  if (date_to) {
    params.push(date_to);
    q += ` AND p.approved_at::date <= $${params.length}`;
  }
  // Filtro por fecha de registro (created_at): incluye pre-cargas PENDING y
  // REJECTED, a diferencia de date_from/date_to que solo ven cobros aprobados.
  if (created_from) {
    params.push(created_from);
    q += ` AND p.created_at::date >= $${params.length}`;
  }
  if (created_to) {
    params.push(created_to);
    q += ` AND p.created_at::date <= $${params.length}`;
  }
  q += ` ORDER BY p.created_at DESC, p.id DESC`;
  return runListQuery(q, params, pagination);
};

const findById = async (id) => {
  const r = await pool.query(
    `SELECT p.id, p.installment_id, p.collector_id, p.amount_received::float8,
            p.amount_cash::float8, p.amount_transfer::float8, p.payment_method,
            p.transfer_reference, p.status, p.rejection_reason, p.notes, p.next_visit_date,
            p.is_reversal, p.admin_direct, p.reversal_reason,
            p.created_at, p.approved_at, p.approved_by,
            i.installment_number, i.amount_due::float8, i.amount_paid::float8,
            i.due_date, i.penalty_amount::float8,
            c.id AS credit_id, c.type AS credit_type, c.customer_id, c.payment_frequency,
            cu.full_name AS customer_name, cu.dni AS customer_dni,
            u.full_name  AS collector_name,
            (SELECT id FROM payments WHERE reversed_by_payment_id = p.id LIMIT 1) AS reversal_payment_id
     FROM payments p
     JOIN installments i ON i.id  = p.installment_id
     JOIN credits c      ON c.id  = i.credit_id
     JOIN customers cu   ON cu.id = c.customer_id
     LEFT JOIN users u   ON u.id  = p.collector_id
     WHERE p.id = $1`,
    [id],
  );
  return r.rows[0] || null;
};

// Columnas que devuelve una pre-carga (creación y replay idempotente).
const PRECARGA_COLUMNS = `id, installment_id, amount_received::float8, amount_cash::float8, amount_transfer::float8, payment_method, status, next_visit_date, cash_session_id, generation_type, client_request_id, created_at`;

// Suma de pre-cargas PENDING para una cuota (monto comprometido pendiente de aprobación)
/**
 * Suma el monto comprometido en pre-cargas pendientes de una cuota.
 * @param {string} installmentId - ID de la cuota.
 * @param {object} [db=pool] - Pool o cliente de transacción.
 * @returns {Promise<number>} Total pendiente de aprobación ya comprometido.
 */
const getPendingCommittedAmount = async (installmentId, db = pool) => {
  const r = await db.query(
    `SELECT COALESCE(SUM(amount_received), 0)::float8 AS total
     FROM payments
     WHERE installment_id = $1 AND status = 'PENDING'`,
    [installmentId],
  );
  return r.rows[0].total;
};

const create = async (
  {
    installment_id,
    collector_id,
    amount_received,
    amount_cash,
    amount_transfer,
    payment_method,
    transfer_reference,
    notes,
    next_visit_date,
    cash_session_id,
    generation_type,
    client_request_id,
  },
  db = pool,
) => {
  const r = await db.query(
    `INSERT INTO payments (installment_id, collector_id, amount_received, amount_cash, amount_transfer, payment_method, transfer_reference, notes, next_visit_date, cash_session_id, generation_type, client_request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${PRECARGA_COLUMNS}`,
    [
      installment_id,
      collector_id,
      amount_received,
      amount_cash || 0,
      amount_transfer || 0,
      payment_method,
      transfer_reference || null,
      notes || null,
      next_visit_date || null,
      cash_session_id || null,
      generation_type || 'COLLECTION',
      client_request_id || null,
    ],
  );
  return r.rows[0];
};

/**
 * Busca la pre-carga creada por un cobrador con una clave de idempotencia dada.
 * Devuelve la misma forma que `create` para que un reintento responda igual.
 * @param {string} collectorId - ID del cobrador que registró la pre-carga.
 * @param {string} clientRequestId - Clave de idempotencia enviada por el cliente.
 * @param {object} [db=pool] - Pool o cliente de transacción.
 * @returns {Promise<object|null>}
 */
const findByClientRequestId = async (collectorId, clientRequestId, db = pool) => {
  const r = await db.query(
    `SELECT ${PRECARGA_COLUMNS}
     FROM payments
     WHERE collector_id = $1 AND client_request_id = $2`,
    [collectorId, clientRequestId],
  );
  return r.rows[0] || null;
};

/**
 * Fecha de la jornada en que se aprobó un cobro: la de su caja o, si es anterior
 * a la Fase 2 (sin caja), la que tenía en cash_movements, guardada por la 060 en
 * payments.legacy_register_date (#150). Nunca approved_at: es fecha calendario y
 * un cobro aprobado 00:30 de D+1 con la jornada D abierta es de la jornada D.
 * @param {object} client
 * @param {string} paymentId
 * @returns {Promise<string|null>} 'YYYY-MM-DD', o null si no se puede saber.
 */
const findPaymentJornadaDate = async (client, paymentId) => {
  const r = await client.query(
    `SELECT COALESCE(bd.business_date, p.legacy_register_date)::text AS jornada_date
       FROM payments p
       LEFT JOIN cash_sessions cs ON cs.id = p.cash_session_id
       LEFT JOIN business_days bd ON bd.id = cs.business_day_id
      WHERE p.id = $1`,
    [paymentId],
  );
  return r.rows[0]?.jornada_date || null;
};

// ── Locks transaccionales (SELECT FOR UPDATE) ─────────────────────────────────
// Deben usarse dentro de una transacción activa para serializar operaciones concurrentes.

/**
 * Obtiene un payment con lock exclusivo (FOR UPDATE) dentro de una transacción.
 * Previene aprobaciones o reversiones simultáneas sobre el mismo cobro.
 * @param {object} client - Cliente de transacción pg.
 * @param {string} id - ID del payment.
 * @returns {Promise<object|null>}
 */
const lockAndGetPayment = async (client, id) => {
  const r = await client.query(
    `SELECT p.id, p.installment_id, p.collector_id, p.amount_received::float8,
            p.amount_cash::float8, p.amount_transfer::float8,
            p.payment_method, p.transfer_reference, p.status, p.notes, p.approved_by,
            p.is_reversal, p.admin_direct, p.reversed_by_payment_id, p.generation_type,
            p.parent_payment_id, p.advance_due_dates_snapshot,
            i.installment_number, i.amount_due::float8, i.amount_paid::float8,
            i.due_date, i.penalty_amount::float8,
            c.id AS credit_id, c.type AS credit_type, c.customer_id, c.payment_frequency,
            cu.full_name AS customer_name, cu.dni AS customer_dni,
            u.full_name  AS collector_name,
            (SELECT id FROM payments rev WHERE rev.reversed_by_payment_id = p.id LIMIT 1) AS reversal_payment_id
     FROM payments p
     JOIN installments i ON i.id  = p.installment_id
     JOIN credits c      ON c.id  = i.credit_id
     JOIN customers cu   ON cu.id = c.customer_id
     LEFT JOIN users u   ON u.id  = p.collector_id
     WHERE p.id = $1
     FOR UPDATE OF p`,
    [id],
  );
  return r.rows[0] || null;
};

/**
 * Obtiene una cuota con lock exclusivo (FOR UPDATE) dentro de una transacción.
 * Previene actualizaciones concurrentes de amount_paid y status.
 * @param {object} client - Cliente de transacción pg.
 * @param {string} installmentId - ID de la cuota.
 * @returns {Promise<object|null>}
 */
const lockAndGetInstallment = async (client, installmentId) => {
  const r = await client.query(
    `SELECT i.id, i.credit_id, i.installment_number, i.due_date,
            i.amount_due::float8, i.amount_paid::float8, i.penalty_amount::float8, i.status,
            c.payment_frequency
     FROM installments i
     JOIN credits c ON c.id = i.credit_id
     WHERE i.id = $1
     FOR UPDATE OF i`,
    [installmentId],
  );
  return r.rows[0] || null;
};

/**
 * Obtiene un crédito con lock exclusivo (FOR UPDATE) dentro de una transacción.
 * Previene race conditions en la transición ACTIVE → SETTLED cuando dos cuotas
 * se pagan de forma simultánea y ambas verifican el cierre del crédito.
 * @param {object} client - Cliente de transacción pg.
 * @param {string} creditId - ID del crédito.
 * @returns {Promise<object|null>}
 */
const lockAndGetCredit = async (client, creditId) => {
  const r = await client.query(`SELECT id, status FROM credits WHERE id = $1 FOR UPDATE`, [
    creditId,
  ]);
  return r.rows[0] || null;
};

/**
 * Reimputa un pago a otra cuota del mismo crédito y agrega una nota (#203).
 * @param {object} client - Cliente de transacción pg.
 * @param {string} paymentId
 * @param {string} installmentId - Cuota destino.
 * @param {string} note - Se suma a las notas existentes del pago.
 */
const reassignInstallment = async (client, paymentId, installmentId, note) => {
  await client.query(
    `UPDATE payments
     SET installment_id = $2,
         notes = CASE WHEN COALESCE(notes, '') = '' THEN $3 ELSE notes || ' ' || $3 END
     WHERE id = $1`,
    [paymentId, installmentId, note],
  );
};

const approve = async (client, id, adminId, cashSessionId = null) => {
  // V4.2: cash_session_id se setea al aprobar (no al crear). En V4.3 el caller
  // pasará la caja activa de la jornada; por ahora puede pasar la caja del
  // admin que aprueba (comportamiento equivalente al Fase 2 pre-V4 en la
  // práctica, ya que ambos son la misma caja cuando el admin opera la jornada).
  await client.query(
    `UPDATE payments
     SET status = 'APPROVED',
         approved_by = $1,
         approved_at = NOW(),
         cash_session_id = COALESCE($3, cash_session_id)
     WHERE id = $2`,
    [adminId, id, cashSessionId],
  );
};

/**
 * Aplica un cobro sobre la cuota sin exceder el saldo real pendiente.
 * El nuevo status se deriva de tres ejes: saldo restante, due_date y grace_days,
 * en lugar de colapsar todo a PARTIAL — así una cuota vencida con pago parcial
 * mantiene su estado OVERDUE y no oscila a PARTIAL.
 *
 * Reglas de transición de status (en SQL, para evaluarse con el due_date real):
 *   1. amount_paid_nuevo ≥ amount_due                       → PAID
 *   2. due_date + grace_days < CURRENT_DATE                  → OVERDUE
 *   3. amount_paid_nuevo > 0                                 → PARTIAL
 *   4. caso restante                                         → PENDING
 *
 * @param {object} client      - Cliente de transacción pg.
 * @param {string} installmentId
 * @param {number} amountReceived - Monto recibido a aplicar.
 * @param {number} amountDue      - amount_due actual de la cuota.
 * @param {number} currentAmountPaid - amount_paid antes del cobro.
 * @param {number} graceDays      - Días de gracia del system_config.
 * @returns {Promise<string>} Status final de la cuota tras aplicar el pago.
 */
const updateInstallment = async (
  client,
  installmentId,
  amountReceived,
  amountDue,
  currentAmountPaid,
  graceDays,
) => {
  // Cálculo en centavos enteros: evita persistir amount_paid con ruido de
  // punto flotante (ej. 0.1 + 0.2 = 0.30000000000000004) que rompería el >= amount_due.
  const paidCents = toCents(currentAmountPaid);
  const remainingCents = toCents(amountDue) - paidCents;
  const toApplyCents = Math.min(toCents(amountReceived), remainingCents);
  const newTotal = fromCents(paidCents + toApplyCents);
  const r = await client.query(
    `UPDATE installments
     SET amount_paid = $1,
         status      = CASE
                         WHEN $1 >= amount_due                                          THEN 'PAID'
                         WHEN due_date < (CURRENT_DATE - ($2)::int * INTERVAL '1 day') THEN 'OVERDUE'
                         WHEN $1 > 0                                                    THEN 'PARTIAL'
                         ELSE 'PENDING'
                       END,
         updated_at  = NOW()
     WHERE id = $3
     RETURNING status`,
    [newTotal, graceDays, installmentId],
  );
  return r.rows[0].status;
};

const countPendingInstallments = async (client, creditId) => {
  const r = await client.query(
    `SELECT COUNT(*) FROM installments
     WHERE credit_id = $1 AND status NOT IN ('PAID','REFINANCED','PLAN_CHANGE_CANCELLED','WRITTEN_OFF')`,
    [creditId],
  );
  return parseInt(r.rows[0].count);
};

// Liquidación por cobro normal (última cuota pagada)
const settleCredit = async (client, creditId) => {
  await client.query(
    `UPDATE credits
     SET status = 'SETTLED', settled_at = NOW(), settlement_type = 'NORMAL', updated_at = NOW()
     WHERE id = $1`,
    [creditId],
  );
};

/**
 * Marca una pre-carga como RECHAZADA. Debe ejecutarse DENTRO de una transacción
 * con el payment ya lockeado vía lockAndGetPayment, y con guard SQL adicional
 * sobre status='PENDING' para defensa contra races entre approve y reject
 * concurrentes.
 *
 * @param {object} client - Cliente de transacción pg con el payment ya lockeado.
 * @param {string} id
 * @param {string} rejectionReason
 * @param {string} adminId
 * @returns {Promise<boolean>} true si se rechazó (status era PENDING), false si no.
 */
const reject = async (client, id, rejectionReason, adminId) => {
  const r = await client.query(
    `UPDATE payments
     SET status = 'REJECTED', rejection_reason = $1, approved_by = $2, approved_at = NOW()
     WHERE id = $3 AND status = 'PENDING'
     RETURNING id`,
    [rejectionReason, adminId, id],
  );
  return r.rowCount > 0;
};

/**
 * Tras rechazar una pre-carga RENEWAL, fija last_penalty_applied_at de su cuota
 * en hoy para no cobrar los días en que la mora estuvo congelada (#170). Solo
 * actúa si no queda otra renovación PENDING sobre la misma cuota; la mora
 * sigue normalmente desde el próximo cron.
 * @param {object} client - Cliente de transacción pg.
 * @param {string} paymentId - Pre-carga recién rechazada.
 * @returns {Promise<void>}
 */
const resetPenaltyClockAfterRenewalRejection = async (client, paymentId) => {
  await client.query(
    `UPDATE installments i
     SET last_penalty_applied_at = GREATEST(COALESCE(i.last_penalty_applied_at, CURRENT_DATE), CURRENT_DATE)
     FROM payments p
     WHERE p.id = $1
       AND p.generation_type = 'RENEWAL'
       AND i.id = p.installment_id
       AND NOT EXISTS (
         SELECT 1 FROM payments o
         WHERE o.installment_id = p.installment_id
           AND o.id <> p.id
           AND o.status = 'PENDING'
           AND o.generation_type = 'RENEWAL'
       )`,
    [paymentId],
  );
};

/**
 * Saldo pendiente total de todas las cuotas no pagadas del crédito, neto de pre-cargas PENDING.
 * @param {string} creditId - ID del crédito.
 * @param {object} [db=pool] - Pool o cliente de transacción.
 * @returns {Promise<number>}
 */
const getTotalPendingBalance = async (creditId, db = pool) => {
  const r = await db.query(
    `SELECT (
       COALESCE(SUM(i.amount_due - i.amount_paid), 0)
       - COALESCE((
           SELECT SUM(p.amount_received)
           FROM payments p
           JOIN installments i2 ON i2.id = p.installment_id
           WHERE i2.credit_id = $1 AND p.status = 'PENDING'
         ), 0)
     )::float8 AS total
     FROM installments i
     WHERE i.credit_id = $1 AND i.status NOT IN ('PAID','REFINANCED','PLAN_CHANGE_CANCELLED','WRITTEN_OFF')`,
    [creditId],
  );
  return Math.max(r.rows[0].total, 0);
};

// Cuotas pendientes/vencidas/parciales ordenadas desde un número de cuota dado
const getPendingInstallmentsFrom = async (client, creditId, fromInstallmentNumber) => {
  const r = await client.query(
    `SELECT id, installment_number, due_date,
            amount_due::float8, amount_paid::float8, penalty_amount::float8, status
     FROM installments
     WHERE credit_id = $1
       AND status NOT IN ('PAID','REFINANCED','PLAN_CHANGE_CANCELLED','WRITTEN_OFF')
       AND installment_number >= $2
     ORDER BY installment_number`,
    [creditId, fromInstallmentNumber],
  );
  return r.rows;
};

/**
 * Mapea una frecuencia de pago al intervalo de PostgreSQL correspondiente. Una
 * frecuencia desconocida lanza (nunca se cae a mensual por defecto: evita
 * corrimientos silenciosos ante una frecuencia futura). DAILY usa días corridos;
 * MONTHLY usa "1 month" (mes calendario con clamp a fin de mes que hace PostgreSQL).
 * @param {string} paymentFrequency - DAILY | WEEKLY | BIWEEKLY | MONTHLY.
 * @returns {string} '1 day' | '1 week' | '2 weeks' | '1 month'.
 */
const frequencyToInterval = (paymentFrequency) => {
  if (paymentFrequency === 'DAILY') return '1 day';
  if (paymentFrequency === 'WEEKLY') return '1 week';
  if (paymentFrequency === 'BIWEEKLY') return '2 weeks';
  if (paymentFrequency === 'MONTHLY') return '1 month';
  throw new Error(`Frecuencia de pago no soportada: ${paymentFrequency}`);
};

// Reasigna las fechas de vencimiento de las cuotas restantes (no PAID) empezando
// desde HOY + 1 período. Independientemente de cuántas cuotas se adelantaron,
// la siguiente cuota siempre vence el próximo período desde la fecha de aprobación.
// Guarda original_due_date antes de modificar (solo si aún no fue guardada).
/**
 * Recorre las fechas de las cuotas aún impagas hacia adelante conservando auditoría.
 * Guarda la fecha original solo la primera vez que una cuota es reprogramada.
 * @param {object} client - Cliente de transacción.
 * @param {string} creditId - ID del crédito afectado.
 * @param {string} paymentFrequency - Frecuencia del crédito.
 * @param {string|Date} baseDueDate - Fecha base desde la que se recalcula el plan.
 * @returns {Promise<Array<{id: string, due_date: string, original_due_date: string|null, shifted_due_date: string}>>}
 *   Estado PREVIO al corrimiento de cada cuota corrida (y la fecha que le quedó
 *   después), para poder restaurarlo si el cobro que lo provocó se revierte.
 */
const shiftInstallmentDates = async (client, creditId, paymentFrequency, baseDueDate) => {
  const interval = frequencyToInterval(paymentFrequency);

  // Las cuotas restantes toman las fechas de las cuotas adelantadas:
  // rn=1 → baseDueDate + 0 (toma la fecha de la primera cuota adelantada)
  // rn=2 → baseDueDate + 1 intervalo, etc.
  const r = await client.query(
    `WITH ordered AS (
       SELECT id, due_date AS prev_due_date, original_due_date AS prev_original_due_date,
              ROW_NUMBER() OVER (ORDER BY installment_number) AS rn
       FROM installments
       WHERE credit_id = $1 AND status NOT IN ('PAID','REFINANCED','PLAN_CHANGE_CANCELLED','WRITTEN_OFF')
     )
     UPDATE installments i
     SET original_due_date = COALESCE(i.original_due_date, i.due_date),
         due_date           = (GREATEST($3::date, CURRENT_DATE) + ((ordered.rn - 1) * $2::interval))::date,
         updated_at         = NOW()
     FROM ordered
     WHERE i.id = ordered.id
     RETURNING i.id,
               to_char(ordered.prev_due_date, 'YYYY-MM-DD')          AS due_date,
               to_char(ordered.prev_original_due_date, 'YYYY-MM-DD') AS original_due_date,
               to_char(i.due_date, 'YYYY-MM-DD')                     AS shifted_due_date`,
    [creditId, interval, baseDueDate],
  );
  return r.rows;
};

/**
 * Guarda en el cobro cabecera el estado previo de los vencimientos que su
 * adelanto corrió, para que la reversión pueda restaurarlos exactamente.
 * @param {object} client - Cliente de transacción.
 * @param {string} paymentId - Cobro cabecera que provocó el corrimiento.
 * @param {Array<object>} snapshot - Filas devueltas por shiftInstallmentDates.
 */
const saveAdvanceDueDatesSnapshot = async (client, paymentId, snapshot) => {
  await client.query(`UPDATE payments SET advance_due_dates_snapshot = $1::jsonb WHERE id = $2`, [
    JSON.stringify(snapshot),
    paymentId,
  ]);
};

/**
 * Restaura los vencimientos previos al adelanto (due_date y original_due_date)
 * de las cuotas corridas por un cobro que se revierte, y recalcula su status
 * con la nueva fecha (misma regla que updateInstallment).
 *
 * Solo se restaura una cuota si su due_date actual sigue siendo la que le dejó
 * este adelanto (shifted_due_date): si otro cobro posterior la volvió a correr,
 * se respeta ese corrimiento (reversión fuera de orden). Tampoco se tocan las
 * cuotas en REFINANCED, PLAN_CHANGE_CANCELLED o WRITTEN_OFF.
 * @param {object} client - Cliente de transacción.
 * @param {Array<{id: string, due_date: string, original_due_date: string|null, shifted_due_date: string}>} snapshot
 * @param {number} graceDays - Días de gracia del system_config.
 */
const restoreAdvanceDueDates = async (client, snapshot, graceDays) => {
  await client.query(
    `WITH s AS (
       SELECT * FROM jsonb_to_recordset($1::jsonb)
         AS x(id uuid, due_date date, original_due_date date, shifted_due_date date)
     )
     UPDATE installments i
        SET due_date          = s.due_date,
            original_due_date = s.original_due_date,
            status            = CASE
                                  WHEN i.amount_paid >= i.amount_due                              THEN 'PAID'
                                  WHEN s.due_date < (CURRENT_DATE - ($2)::int * INTERVAL '1 day') THEN 'OVERDUE'
                                  WHEN i.amount_paid > 0                                          THEN 'PARTIAL'
                                  ELSE 'PENDING'
                                END,
            updated_at        = NOW()
       FROM s
      WHERE i.id = s.id
        AND i.due_date = s.shifted_due_date
        AND i.status IN ('PENDING','PARTIAL','OVERDUE','PAID')`,
    [JSON.stringify(snapshot), graceDays],
  );
};

/**
 * Registra el sub-pago de la porción de un excedente que se imputó en forma
 * PARCIAL a la cuota siguiente (no alcanzó para cancelarla). Queda vinculado al
 * cobro cabecera vía parent_payment_id, igual que las cuotas adelantadas, para
 * que la reversión sepa exactamente cuánto restarle a esa cuota. No impacta caja
 * (cash_session_id NULL): el dinero ya está contado en el cobro cabecera.
 * @param {object} client - Cliente de transacción.
 * @param {object} data
 * @param {string} data.installmentId - Cuota que recibió el excedente parcial.
 * @param {string} data.adminId - Admin que aprueba.
 * @param {number} data.amount - Monto imputado a la cuota.
 * @param {number} data.cashRatio - Proporción efectivo/total del cobro cabecera (0..1).
 * @param {string} data.paymentMethod
 * @param {string|null} data.transferReference
 * @param {string} data.parentPaymentId - Cobro cabecera.
 */
const createPartialAdvancePayment = async (
  client,
  {
    installmentId,
    adminId,
    amount,
    cashRatio,
    paymentMethod,
    transferReference = null,
    parentPaymentId,
  },
) => {
  await client.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer,
        payment_method, transfer_reference,
        status, approved_by, approved_at, notes, parent_payment_id, generation_type)
     VALUES ($1, $2, $3::numeric, ROUND($3::numeric * $4, 2), $3::numeric - ROUND($3::numeric * $4, 2),
             $5, $6, 'APPROVED', $2, NOW(), 'Excedente imputado a cuota siguiente', $7,
             'ADVANCE_DISTRIBUTION')`,
    [
      installmentId,
      adminId,
      amount,
      cashRatio,
      paymentMethod,
      transferReference || null,
      parentPaymentId,
    ],
  );
};

/**
 * Deja la cuota de un préstamo de una sola cuota lista para el próximo período al
 * renovar (como si arrancara de nuevo): corre el vencimiento un período, resetea
 * la mora y recomputa el status.
 *   · due_date = due_date + intervalo(frecuencia), SIN clamp a hoy: el nuevo
 *     vencimiento es el anterior + 1 período aunque quede ya vencido (regla de la
 *     renovación: siempre período consecutivo, nunca la fecha de pago).
 *   · amount_due = original_amount: se restaura el importe congelado de la cuota
 *     (capital + interés original) quitando la mora que applyPenalty había sumado
 *     a amount_due. Mantiene el invariante amount_due = original_amount +
 *     penalty_amount con penalty_amount = 0. Así el próximo período vuelve a cobrar
 *     el interés original, nunca uno inflado por la mora ya cobrada.
 *   · penalty_amount = 0: la mora se cobró dentro de la renovación, así que se limpia.
 *   · status por la nueva fecha con la misma regla que updateInstallment (OVERDUE
 *     si venció + gracia, sino PENDING).
 *   · original_due_date se guarda solo la primera vez.
 *   · last_penalty_applied_at = hoy (#170): la mora ya se cobró dentro de la
 *     renovación, y si venía de una pre-carga la demora en aprobarla es de la
 *     empresa. El cron arranca a contar mora recién desde mañana, nunca
 *     retroactiva por los días que la renovación estuvo pendiente.
 * El capital efectivamente debido (amount_paid) NO se toca: sigue debiéndose igual.
 * @param {object} client - Cliente de transacción.
 * @param {string} installmentId - Cuota a renovar.
 * @param {string} paymentFrequency - Frecuencia del crédito.
 * @param {number} graceDays - Días de gracia del system_config.
 */
const renewInstallment = async (client, installmentId, paymentFrequency, graceDays) => {
  const interval = frequencyToInterval(paymentFrequency);
  await client.query(
    `UPDATE installments
       SET original_due_date = COALESCE(original_due_date, due_date),
           due_date          = (due_date + $2::interval)::date,
           amount_due        = COALESCE(original_amount, amount_due - penalty_amount),
           penalty_amount    = 0,
           last_penalty_applied_at = CURRENT_DATE,
           status            = CASE
                                 WHEN (due_date + $2::interval)::date < (CURRENT_DATE - ($3)::int * INTERVAL '1 day')
                                   THEN 'OVERDUE'
                                 ELSE 'PENDING'
                               END,
           updated_at        = NOW()
     WHERE id = $1`,
    [installmentId, interval, graceDays],
  );
};

// Marca una cuota como pagada por adelanto con nota auditada
/**
 * Marca una cuota futura como pagada por adelanto y registra el movimiento aprobado.
 * Propaga método y referencia para mantener trazabilidad cuando el cobro fue transferencia.
 * @param {object} client - Cliente de transacción.
 * @param {string} installmentId - ID de la cuota adelantada.
 * @param {string} adminId - Admin que aprueba el adelanto.
 * @param {string} note - Nota auditada del movimiento.
 * @param {string} paymentMethod - Método usado en el cobro original.
 * @param {string|null} transferReference - Referencia bancaria si aplica.
 */
/**
 * @param {string|null} parentPaymentId - ID del cobro principal que generó este sub-pago por distribución.
 * @param {number} cashRatio - Proporción del saldo a imputar a efectivo (0..1).
 *   Hereda la mezcla del cobro cabecera: 1 si fue todo efectivo, 0 si fue todo
 *   transferencia, o el ratio cash/total si fue mixto. El desglose se calcula en
 *   SQL sobre el saldo real de la cuota para que amount_cash + amount_transfer
 *   = amount_received exactamente (sin drift de redondeo JS/SQL).
 */
const markInstallmentAsPrepaid = async (
  client,
  installmentId,
  adminId,
  note,
  paymentMethod,
  transferReference = null,
  parentPaymentId = null,
  cashRatio = null,
) => {
  await client.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer,
        payment_method, transfer_reference,
        status, approved_by, approved_at, notes, parent_payment_id, generation_type)
     SELECT id, $1,
            (amount_due - amount_paid),
            ROUND((amount_due - amount_paid) * $7, 2),
            (amount_due - amount_paid) - ROUND((amount_due - amount_paid) * $7, 2),
            $2, $3, 'APPROVED', $1, NOW(), $4, $6, 'ADVANCE_DISTRIBUTION'
      FROM installments WHERE id = $5`,
    [
      adminId,
      paymentMethod,
      transferReference || null,
      note,
      installmentId,
      parentPaymentId || null,
      // Fallback por método si no se pasó ratio (llamadas legacy de un solo medio).
      cashRatio != null ? cashRatio : paymentMethod === 'CASH' ? 1 : 0,
    ],
  );
  await client.query(
    `UPDATE installments
      SET status = 'PAID', amount_paid = amount_due, updated_at = NOW()
     WHERE id = $1`,
    [installmentId],
  );
};

/**
 * Registra un pago APROBADO por una cuota adelantada AL APROBAR la venta y deja
 * la cuota en el mismo estado que un cobro normal (PAID, amount_paid = amount_due,
 * penalty intacta). Recibe la cuota YA resuelta por el flujo de aprobación: no
 * re-consulta ni lockea, porque la misma transacción que la creó ya la posee de
 * forma exclusiva. Imputa a la caja activa vía cash_session_id (el dinero se
 * recibe al aprobar) y agrupa la operación con batch_id para trazabilidad futura
 * (#138: hoy nada lo lee; queda reservado para listar o revertir un lote de adelantos).
 * @param {object} client - Cliente de transacción.
 * @param {object} data - installmentId, amountReceived, amountCash, amountTransfer,
 *   paymentMethod, transferReference, adminId, cashSessionId, batchId.
 */
const createApprovalPrepaymentPayment = async (
  client,
  {
    installmentId,
    amountReceived,
    amountCash,
    amountTransfer,
    paymentMethod,
    transferReference = null,
    adminId,
    cashSessionId = null,
    batchId,
  },
) => {
  await client.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer,
        payment_method, transfer_reference,
        status, approved_by, approved_at, generation_type, cash_session_id, batch_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED', $2, NOW(), 'APPROVAL_PREPAYMENT', $8, $9)`,
    [
      installmentId,
      adminId,
      amountReceived,
      amountCash,
      amountTransfer,
      paymentMethod,
      transferReference || null,
      cashSessionId || null,
      batchId,
    ],
  );
  await client.query(
    `UPDATE installments
       SET status = 'PAID', amount_paid = amount_due, updated_at = NOW()
     WHERE id = $1`,
    [installmentId],
  );
};

/**
 * Inserta un pago ya aprobado (flujo admin-direct o bulk).
 * @returns {Promise<object>} Pago creado con su id.
 */
const createApproved = async (
  client,
  {
    installmentId,
    adminId,
    amountReceived,
    amountCash,
    amountTransfer,
    paymentMethod,
    transferReference,
    notes,
    cashSessionId,
    generationType,
    clientRequestId,
  },
) => {
  const r = await client.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer, payment_method, transfer_reference,
        status, approved_by, approved_at, notes, admin_direct, cash_session_id, generation_type, client_request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED', $2, NOW(), $8, TRUE, $9, $10, $11)
     RETURNING id, installment_id, amount_received::float8, amount_cash::float8, amount_transfer::float8, payment_method, status, cash_session_id, created_at`,
    [
      installmentId,
      adminId,
      amountReceived,
      amountCash || 0,
      amountTransfer || 0,
      paymentMethod,
      transferReference || null,
      notes || null,
      cashSessionId || null,
      generationType || 'COLLECTION',
      clientRequestId || null,
    ],
  );
  return r.rows[0];
};

/**
 * Inserta un pago de reversión compensatoria (is_reversal=TRUE).
 * El monto es el mismo que el original (se registra como salida de caja).
 * @returns {Promise<object>} Pago de reversión con su id.
 */
const createReversal = async (
  client,
  {
    installmentId,
    adminId,
    amountReceived,
    amountCash,
    amountTransfer,
    paymentMethod,
    transferReference,
    reason,
    originalPaymentId,
    cashSessionId,
  },
) => {
  const r = await client.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer, payment_method, transfer_reference,
        status, approved_by, approved_at, notes, is_reversal, reversal_reason, reversed_by_payment_id, cash_session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED', $2, NOW(), NULL, TRUE, $8, $9, $10)
     RETURNING id, installment_id, amount_received::float8, amount_cash::float8, amount_transfer::float8, payment_method, status, cash_session_id`,
    [
      installmentId,
      adminId,
      amountReceived,
      amountCash || 0,
      amountTransfer || 0,
      paymentMethod,
      transferReference || null,
      reason,
      originalPaymentId,
      cashSessionId || null,
    ],
  );
  return r.rows[0];
};

/**
 * Devuelve los sub-pagos generados por distribución de un cobro principal.
 */
const findChildPayments = async (client, parentPaymentId) => {
  const r = await client.query(
    `SELECT p.id, p.installment_id, p.amount_received::float8,
            p.amount_cash::float8, p.amount_transfer::float8,
            p.payment_method, p.transfer_reference, p.status,
            i.installment_number, i.amount_due::float8, i.amount_paid::float8, i.due_date
     FROM payments p
     JOIN installments i ON i.id = p.installment_id
     WHERE p.parent_payment_id = $1
     ORDER BY i.installment_number`,
    [parentPaymentId],
  );
  return r.rows;
};

/**
 * Devuelve todos los pagos aprobados de un crédito (para vista de historial).
 */
const findPaymentsByCredit = async (creditId) => {
  const r = await pool.query(
    `SELECT p.id, p.installment_id, p.collector_id, p.amount_received::float8,
            p.amount_cash::float8, p.amount_transfer::float8,
            p.payment_method, p.transfer_reference, p.status, p.is_reversal,
            p.reversal_reason, p.admin_direct, p.notes, p.generation_type,
            p.created_at, p.approved_at, p.approved_by,
            p.parent_payment_id, p.reversed_by_payment_id,
            i.installment_number, i.amount_due::float8, i.due_date,
            u.full_name AS collector_name,
            adm.full_name AS approver_name
     FROM payments p
     JOIN installments i ON i.id  = p.installment_id
     JOIN credits c      ON c.id  = i.credit_id
     LEFT JOIN users u   ON u.id  = p.collector_id
     LEFT JOIN users adm ON adm.id = p.approved_by
     WHERE c.id = $1 AND p.status = 'APPROVED'
     ORDER BY p.approved_at DESC NULLS LAST`,
    [creditId],
  );
  return r.rows;
};

/**
 * Revierte una cuota a su estado anterior al cobro que se está reversando.
 * Resta el monto recibido de amount_paid y recalcula el status considerando
 * due_date + grace_days. Si tras la reversión la cuota sigue vencida, vuelve
 * a OVERDUE (antes quedaba en PENDING o PARTIAL incorrectamente).
 *
 * @param {object} client - Cliente de transacción.
 * @param {string} installmentId
 * @param {number} amountToRestore - Monto del cobro original a deshacer.
 * @param {number} graceDays - Días de gracia del system_config.
 */
const restoreInstallmentFromReversal = async (
  client,
  installmentId,
  amountToRestore,
  graceDays,
) => {
  await client.query(
    `UPDATE installments
     SET amount_paid = GREATEST(amount_paid - $1, 0),
         status      = CASE
                         WHEN GREATEST(amount_paid - $1, 0) >= amount_due               THEN 'PAID'
                         WHEN due_date < (CURRENT_DATE - ($3)::int * INTERVAL '1 day') THEN 'OVERDUE'
                         WHEN GREATEST(amount_paid - $1, 0) > 0                         THEN 'PARTIAL'
                         ELSE 'PENDING'
                       END,
         updated_at  = NOW()
     WHERE id = $2`,
    [amountToRestore, installmentId, graceDays],
  );
};

/**
 * Obtiene el estado del crédito al que pertenece una cuota (sin lock, para validaciones rápidas).
 * @param {string} installmentId
 * @returns {Promise<{credit_id: string, status: string}|null>}
 */
const getCreditStatusByInstallment = async (installmentId) => {
  const r = await pool.query(
    `SELECT c.id AS credit_id, c.status
     FROM installments i
     JOIN credits c ON c.id = i.credit_id
     WHERE i.id = $1`,
    [installmentId],
  );
  return r.rows[0] || null;
};

/**
 * Devuelve el crédito y su cuota única para evaluar una renovación de préstamo.
 * Solo tiene sentido en préstamos LOAN de una sola cuota; el servicio valida el
 * tipo, installments_count y estado. Devuelve la primera cuota (la única en un
 * préstamo de un solo pago) con su saldo y vencimiento.
 * @param {string} creditId - ID del crédito.
 * @param {object} [db=pool] - Pool o cliente de transacción.
 * @returns {Promise<object|null>} Datos del crédito + cuota, o null si no existe.
 */
const getRenewableLoan = async (creditId, db = pool) => {
  const r = await db.query(
    `SELECT c.type, c.installments_count::int AS installments_count,
            c.status AS credit_status, c.total_amount::float8 AS total_amount,
            c.payment_frequency,
            i.id AS installment_id, i.amount_due::float8 AS amount_due,
            i.original_amount::float8 AS original_amount,
            i.penalty_amount::float8 AS penalty_amount,
            i.status AS installment_status,
            to_char(i.due_date, 'YYYY-MM-DD') AS due_date
     FROM credits c
     JOIN installments i ON i.credit_id = c.id
     WHERE c.id = $1
     ORDER BY i.installment_number
     LIMIT 1`,
    [creditId],
  );
  return r.rows[0] || null;
};

module.exports = {
  reassignInstallment,
  findPaymentJornadaDate,
  findAll,
  findById,
  getPendingCommittedAmount,
  create,
  findByClientRequestId,
  lockAndGetPayment,
  lockAndGetInstallment,
  lockAndGetCredit,
  approve,
  updateInstallment,
  countPendingInstallments,
  settleCredit,
  reject,
  resetPenaltyClockAfterRenewalRejection,
  getTotalPendingBalance,
  getPendingInstallmentsFrom,
  shiftInstallmentDates,
  renewInstallment,
  markInstallmentAsPrepaid,
  createApprovalPrepaymentPayment,
  createApproved,
  createReversal,
  findChildPayments,
  findPaymentsByCredit,
  restoreInstallmentFromReversal,
  saveAdvanceDueDatesSnapshot,
  restoreAdvanceDueDates,
  createPartialAdvancePayment,
  getCreditStatusByInstallment,
  getRenewableLoan,
};
