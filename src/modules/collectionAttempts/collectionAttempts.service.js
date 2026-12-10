const pool = require('../../config/db');
const queries = require('./collectionAttempts.queries');
const collectionsQueries = require('../collections/collections.queries');
const { withTransaction } = require('../../utils/transaction');

/**
 * Registra una gestión de cobranza (NO_PAYMENT, NOT_FOUND o SCHEDULED_VISIT).
 * Valida cuota activa, ownership del cobrador y reglas por tipo.
 *
 * Ownership — ETAPA 1 (Opción A):
 *   collector_id = requestingUser.id para NO_PAYMENT/NOT_FOUND, incluyendo Admin.
 *   El Admin puede registrar gestiones de campo, pero quedan a su nombre.
 *   Excepción SCHEDULED_VISIT (gestión administrativa): collector_id = cobrador
 *   asignado del cliente, para que la visita caiga en SU planilla de la fecha
 *   agendada. created_by siempre es quien registra.
 *   Opción B (Admin elige cobrador libremente) queda pendiente para ETAPA futura.
 *
 * @param {object} data - Datos del intento.
 * @param {object} requestingUser - Usuario autenticado.
 * @returns {Promise<object>} Intento registrado.
 */
const create = async (data, requestingUser) => {
  // La visita programada (SCHEDULED_VISIT) la pueden cargar ADMIN, vendedor y
  // mixto: andan en el campo y el cliente les avisa cuándo va a pagar. Los demás
  // tipos (NO_PAYMENT/NOT_FOUND) conservan su flujo de cobrador.
  const isScheduledVisit = data.attempt_type === 'SCHEDULED_VISIT';
  if (isScheduledVisit && !['ADMIN', 'SELLER', 'SELLER_COLLECTOR'].includes(requestingUser.role))
    throw { status: 403, message: 'No tenés permiso para programar visitas sobre cuotas.' };

  // Verificar que la cuota exista y obtener datos del crédito/cliente
  const instRes = await pool.query(
    `SELECT i.id, i.status AS installment_status,
            c.id AS credit_id, c.status AS credit_status,
            cu.assigned_collector_id,
            (SELECT COALESCE(SUM(p.amount_received), 0)
               FROM payments p
              WHERE p.installment_id = i.id
                AND p.status = 'PENDING'
                AND p.is_reversal = FALSE) >= (i.amount_due - i.amount_paid) AS pending_covers_balance,
            to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today_date,
            to_char(CURRENT_DATE + 1, 'YYYY-MM-DD') AS tomorrow_date
     FROM installments i
     JOIN credits c   ON c.id  = i.credit_id
     JOIN customers cu ON cu.id = c.customer_id
     WHERE i.id = $1`,
    [data.installment_id],
  );
  if (!instRes.rows.length) throw { status: 404, message: 'Cuota no encontrada.' };

  const inst = instRes.rows[0];

  if (inst.credit_status !== 'ACTIVE')
    throw {
      status: 409,
      message: `No se pueden registrar intentos en un crédito en estado ${inst.credit_status}.`,
    };

  // Validar ownership: en gestiones de campo (NO_PAYMENT/NOT_FOUND) el cobrador
  // solo puede registrar sobre sus propios clientes. La visita programada queda
  // exenta: cualquier vendedor/mixto puede agendarla para cualquier cliente (se
  // imputa al cobrador asignado, no al que la registra).
  if (!isScheduledVisit && ['COLLECTOR', 'SELLER_COLLECTOR'].includes(requestingUser.role)) {
    if (inst.assigned_collector_id !== requestingUser.id)
      throw {
        status: 403,
        message: 'No tenés acceso a esta cuota. El cliente no está asignado a tu cartera.',
      };
  }

  // Reglas por tipo de intento
  if (data.attempt_type === 'NO_PAYMENT') {
    if (!data.reason || !data.reason.trim())
      throw { status: 422, message: 'El motivo es obligatorio para intentos de tipo NO_PAYMENT.' };
    if (!data.next_visit_date)
      throw {
        status: 422,
        message: 'La fecha de próxima visita es obligatoria para intentos de tipo NO_PAYMENT.',
      };
  }

  // Visita programada por el admin: solo cuotas no pagadas, con fecha de visita
  // (no anterior a hoy) y observación obligatorias. No se modifica due_date.
  if (isScheduledVisit) {
    if (!['PENDING', 'PARTIAL', 'OVERDUE'].includes(inst.installment_status))
      throw {
        status: 409,
        message: `No se puede programar una visita sobre una cuota en estado ${inst.installment_status}. Solo se permite sobre cuotas pendientes, parciales o vencidas.`,
      };
    // Si las pre-cargas PENDING cubren todo el saldo, la cuota ya tiene su cobro
    // en camino (#220): la visita se programa cuando el admin lo apruebe o lo
    // rechace. Con una pre-carga parcial la cuota sigue debiendo y se puede
    // programar o cambiar la visita.
    if (inst.pending_covers_balance)
      throw {
        status: 409,
        message:
          'No se puede programar una visita: la cuota tiene un cobro pendiente de aprobación por todo su saldo.',
      };
    if (!data.next_visit_date)
      throw {
        status: 422,
        message: 'La fecha de visita es obligatoria para programar una visita.',
      };
    if (String(data.next_visit_date).slice(0, 10) < inst.today_date)
      throw { status: 422, message: 'La fecha de visita no puede ser anterior a hoy.' };
    if (!data.notes || !data.notes.trim())
      throw { status: 422, message: 'La observación es obligatoria para programar una visita.' };
  }

  // Imputación del cobrador responsable (ver JSDoc): SCHEDULED_VISIT va al
  // cobrador asignado del cliente; el resto, a quien registra. created_by
  // siempre es el usuario autenticado.
  const ownerCollectorId = isScheduledVisit
    ? inst.assigned_collector_id || requestingUser.id
    : requestingUser.id;

  // Fecha de próxima visita según el tipo:
  //   NOT_FOUND → se agenda automáticamente el día siguiente (el cobrador vuelve
  //     mañana). Así la cuota entra en la planilla del día siguiente.
  //   NO_PAYMENT / SCHEDULED_VISIT → la fecha indicada por el cliente.
  const nextVisitDate =
    data.attempt_type === 'NOT_FOUND' ? inst.tomorrow_date : data.next_visit_date;

  // Intento + hook de planilla en una sola transacción (#49): si el hook
  // falla no queda un intento registrado sin reflejar en la planilla.
  return withTransaction(async (client) => {
    const attempt = await queries.create(
      {
        installmentId: data.installment_id,
        collectorId: ownerCollectorId,
        createdBy: requestingUser.id,
        attemptType: data.attempt_type,
        reason: data.reason,
        nextVisitDate,
        notes: data.notes,
      },
      client,
    );

    // Hook: reflejar el intento en la planilla activa del día del cobrador.
    // No falla si no hay planilla del día (no-op silencioso).
    // La visita programada es trabajo a futuro, NO una gestión "de hoy": no debe
    // alterar el management_status de la planilla del día del cobrador.
    if (!isScheduledVisit) {
      const newStatus = data.attempt_type === 'NOT_FOUND' ? 'NOT_FOUND' : 'NO_PAYMENT';
      await collectionsQueries.updateManagementStatusForActiveTodaySheet(
        requestingUser.id,
        data.installment_id,
        newStatus,
        client,
      );
    }

    return attempt;
  });
};

/**
 * Lista intentos con scope por rol.
 * @param {object} filters
 * @param {object} requestingUser
 */
const getAll = async (filters, requestingUser) => {
  if (['COLLECTOR', 'SELLER_COLLECTOR'].includes(requestingUser.role))
    filters = { ...filters, collectorId: requestingUser.id };
  return queries.findAll(filters);
};

/**
 * Obtiene un intento por ID con scope por rol.
 * @param {string} id
 * @param {object} requestingUser
 */
const getById = async (id, requestingUser) => {
  const attempt = await queries.findById(id);
  if (!attempt) throw { status: 404, message: 'Intento de cobranza no encontrado.' };

  if (
    ['COLLECTOR', 'SELLER_COLLECTOR'].includes(requestingUser.role) &&
    attempt.collector_id !== requestingUser.id
  )
    throw { status: 403, message: 'No tenés acceso a este intento de cobranza.' };

  return attempt;
};

/**
 * Anula un intento de cobranza (supersede pattern). Reglas:
 *   - Solo quien lo registró (created_by) puede anularlo (excepto ADMIN).
 *   - Solo el mismo día calendario en que fue registrado.
 *   - No se puede anular un intento ya anulado.
 *   - Nunca se elimina físicamente: queda voided_at / voided_by para auditoría.
 *
 * @param {string} id
 * @param {object} requestingUser
 * @returns {Promise<object>}
 */
const voidAttempt = async (id, requestingUser) => {
  const attempt = await queries.findRawById(id);
  if (!attempt) throw { status: 404, message: 'Intento de cobranza no encontrado.' };

  if (attempt.voided_at) throw { status: 409, message: 'Este intento ya fue anulado.' };

  // ADMIN puede anular siempre; el resto solo lo que creó. Se valida
  // created_by y no collector_id: una visita programada por el ADMIN queda
  // imputada al cobrador asignado, pero él no debe poder anularla.
  if (requestingUser.role !== 'ADMIN') {
    if (attempt.created_by !== requestingUser.id)
      throw { status: 403, message: 'Solo quien registró el intento puede anularlo.' };
  }

  // Solo mismo día calendario, según la fecha de la BD (created_at::date =
  // CURRENT_DATE), no el reloj del proceso Node (#49).
  if (!attempt.created_today)
    throw { status: 409, message: 'Solo se pueden anular intentos registrados en el día actual.' };

  await withTransaction(async (client) => {
    // UPDATE condicional: si otra request lo anuló en paralelo, 409.
    const voided = await queries.markVoided(id, requestingUser.id, client);
    if (!voided) throw { status: 409, message: 'Este intento ya fue anulado.' };

    // Hook: el intento anulado deja de ser gestión vigente. Recalcular el
    // management_status de la planilla del día para que vuelva a PENDING (o
    // refleje la gestión viva restante) y el cobrador pueda gestionar de nuevo.
    await collectionsQueries.recalcManagementStatusForActiveTodaySheet(
      attempt.collector_id,
      attempt.installment_id,
      client,
    );
  });

  return queries.findById(id);
};

/**
 * Aviso al cargar una visita (#222): cuántas otras cuotas vencidas del cliente
 * toman la fecha de la visita. Es informativo, no bloquea nada. El cobrador puro
 * solo consulta su cartera; admin, vendedor y mixto, cualquier cliente (pueden
 * programar visitas a cualquiera).
 * @param {{installment_id: string, date: string}} params
 * @param {object} requestingUser
 * @returns {Promise<object>} visit_date, overdue_installments, credits_count
 */
const getVisitCoverage = async ({ installment_id: installmentId, date }, requestingUser) => {
  const owner = await queries.findCoverageOwner(installmentId);
  if (!owner) throw { status: 404, message: 'Cuota no encontrada.' };
  if (requestingUser.role === 'COLLECTOR' && owner.assigned_collector_id !== requestingUser.id)
    throw {
      status: 403,
      message: 'No tenés acceso a esta cuota. El cliente no está asignado a tu cartera.',
    };
  return queries.countVisitCoverage(installmentId, date);
};

module.exports = { create, getAll, getById, voidAttempt, getVisitCoverage };
