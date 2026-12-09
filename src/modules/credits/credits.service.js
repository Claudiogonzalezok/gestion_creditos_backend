const { randomUUID } = require('crypto');
const pool = require('../../config/db');
const queries = require('./credits.queries');
const irQueries = require('../interestRates/interestRates.queries');
const prQueries = require('../productRates/productRates.queries');
const puQueries = require('../productUnits/productUnits.queries');
const usersQueries = require('../users/users.queries');
const { getValue } = require('../systemConfig/systemConfig.queries');
const { getGraceDays } = require('../systemConfig/graceDays');
const { withTransaction } = require('../../utils/transaction');
const { localDate } = require('../../utils/date');
const businessDaysService = require('../businessDays/businessDays.service');
const paymentsService = require('../payments/payments.service');
const notificationsService = require('../notifications/notifications.service');
const notificationsQueries = require('../notifications/notifications.queries');
const {
  getInstallmentAmount,
  getTotalToReturn,
  getTotalWithInterest,
  getDueDatesFromFirstPayment,
  adjustDueDatesWithBusinessDayRule,
  getWeekBounds,
  getProductInstallmentContribution,
  buildScheduleAmounts,
  buildSaleScheduleAmounts,
} = require('../../utils/creditCalculator');
const { round2, toCents, fromCents, parseMoneyInput } = require('../../utils/money');
const { moveToNextBusinessDay, getActiveHolidayKeysInRange } = require('../../utils/businessDay');

const { getActiveJornadaDate } = businessDaysService;

const hasValue = (v) => v !== undefined && v !== null && String(v).trim() !== '';

/**
 * Normaliza un ingreso inicial persistido en credits aceptando formato legacy o split.
 */
const normalizeCreditIntake = ({ total, cash, transfer, method }) => {
  const hasSplit = hasValue(cash) || hasValue(transfer);
  if (hasSplit) {
    const amountCash = round2(parseFloat(cash) || 0);
    const amountTransfer = round2(parseFloat(transfer) || 0);
    const amount = round2(amountCash + amountTransfer);
    const paymentMethod =
      amountCash > 0 && amountTransfer > 0
        ? 'MIXED'
        : amountTransfer > 0
          ? 'TRANSFER'
          : amount > 0
            ? 'CASH'
            : null;
    return { amount, amountCash, amountTransfer, paymentMethod };
  }

  const amount = round2(parseFloat(total || 0));
  const paymentMethod = amount > 0 ? method || 'CASH' : null;
  return {
    amount,
    amountCash: paymentMethod === 'CASH' ? amount : 0,
    amountTransfer: paymentMethod === 'TRANSFER' ? amount : 0,
    paymentMethod,
  };
};

/**
 * Ajusta un desglose declarado al monto final calculado o bloquea inconsistencias.
 */
const resolveStoredSplitForFinalAmount = ({ amount, cash, transfer, method }) => {
  const finalAmount = round2(parseFloat(amount || 0));
  const hasSplit = parseFloat(cash || 0) > 0 || parseFloat(transfer || 0) > 0;
  if (!hasSplit) {
    const paymentMethod = method || 'CASH';
    return {
      amountCash: paymentMethod === 'CASH' ? finalAmount : 0,
      amountTransfer: paymentMethod === 'TRANSFER' ? finalAmount : 0,
      paymentMethod,
    };
  }

  const amountCash = round2(parseFloat(cash || 0));
  const amountTransfer = round2(parseFloat(transfer || 0));
  const declaredTotal = round2(amountCash + amountTransfer);
  if (declaredTotal !== finalAmount) {
    throw {
      status: 409,
      message:
        'El desglose de cuotas adelantadas no coincide con el total calculado al aprobar. Revisá las condiciones o la pre-operación.',
    };
  }
  return {
    amountCash,
    amountTransfer,
    paymentMethod:
      amountCash > 0 && amountTransfer > 0 ? 'MIXED' : amountTransfer > 0 ? 'TRANSFER' : 'CASH',
  };
};

/**
 * Resuelve el desglose del préstamo entregado (#214): efectivo, transferencia o
 * ambos. Sin montos ni método, todo va en efectivo, como antes de #214.
 * @param {{total: number|string, cash?: number|string, transfer?: number|string, method?: string, reference?: string|null}} input
 * @param {number} status - Status HTTP si el desglose no suma el monto (400 al crear, 409 al aprobar).
 * @returns {{method: string, cash: number, transfer: number, reference: string|null}}
 * @throws {{status: number, message: string}} Si efectivo + transferencia no es el monto del préstamo.
 */
const resolveLoanDisbursement = ({ total, cash, transfer, method, reference }, status) => {
  const split = normalizeCreditIntake({ total, cash, transfer, method });
  if (round2(split.amountCash + split.amountTransfer) !== round2(parseFloat(total)))
    throw {
      status,
      message:
        'El detalle de la entrega (efectivo/transferencia) no coincide con el monto del préstamo.',
    };
  return {
    method: split.paymentMethod,
    cash: split.amountCash,
    transfer: split.amountTransfer,
    // El comprobante solo tiene sentido si una parte sale por transferencia.
    reference: split.amountTransfer > 0 && hasValue(reference) ? String(reference).trim() : null,
  };
};

/**
 * Calcula el capital realmente financiado de una venta a crédito.
 * Mantiene separado el precio total del producto del enganche inicial.
 * @param {number|string} totalAmount - Precio total histórico de la venta.
 * @param {number|string} downPayment - Enganche entregado por el cliente.
 * @returns {number} Capital financiado neto.
 */
const getFinancedAmount = (totalAmount, downPayment = 0) => {
  const total = parseFloat(totalAmount || 0);
  const down = parseFloat(downPayment || 0);
  return round2(total - down);
};

/**
 * Completa campos calculados de una venta para exponer capital financiado.
 * @param {object} credit - Crédito recuperado desde persistencia.
 * @returns {object|null} Crédito enriquecido para respuesta.
 */
const decorateSaleCredit = (credit) => {
  if (!credit || credit.type !== 'SALE') return credit;
  credit.financed_amount = getFinancedAmount(credit.total_amount, credit.down_payment);
  return credit;
};

/**
 * Convierte una fecha a formato YYYY-MM-DD para exponerla por API.
 * @param {Date} date - Fecha a serializar.
 * @returns {string} Fecha local simplificada.
 */
const toApiDate = (date) => localDate(date);

/**
 * Ajusta fechas de vencimiento al próximo día hábil según feriados activos y fines de semana.
 * La frecuencia DIARIA queda EXENTA: vence en días corridos (incluye domingos y
 * feriados) para no solapar cuotas consecutivas al correrlas al próximo hábil.
 * @param {Date[]} baseDueDates - Fechas base calculadas por frecuencia.
 * @param {'DAILY'|'WEEKLY'|'BIWEEKLY'|'MONTHLY'} [frequency] - Frecuencia del plan.
 * @returns {Promise<Date[]>} Fechas ajustadas a calendario hábil (sin cambios si DAILY).
 */
const applyBusinessDayRuleToDueDates = async (baseDueDates, frequency) => {
  if (!baseDueDates.length) return [];
  // DIARIA no aplica corrimiento hábil: días corridos, sin solapamiento.
  if (frequency === 'DAILY') return baseDueDates;
  const holidayKeys = await getActiveHolidayKeysInRange(
    baseDueDates[0],
    new Date(baseDueDates[baseDueDates.length - 1].getTime() + 10 * 24 * 60 * 60 * 1000),
  );
  return adjustDueDatesWithBusinessDayRule(baseDueDates, (date) =>
    moveToNextBusinessDay(date, holidayKeys),
  );
};

/**
 * Arma un cronograma orientativo con capital, interés y saldo remanente.
 * @param {object} params - Parámetros de cálculo del plan.
 * @returns {Array<object>} Filas del cronograma para la UI.
 */
const buildSimulationSchedule = async ({
  financedAmount,
  installmentAmount,
  installmentsCount,
  paymentFrequency,
  firstPaymentDate,
  totalToReturn,
}) => {
  const count = parseInt(installmentsCount || 0);
  if (count <= 0 || installmentAmount <= 0) return [];

  const baseDueDates = getDueDatesFromFirstPayment(firstPaymentDate, count, paymentFrequency);
  const dueDates = await applyBusinessDayRuleToDueDates(baseDueDates, paymentFrequency);
  // Montos en centavos: la suma del capital es exactamente el financiado.
  const amounts = buildScheduleAmounts({
    financedAmount,
    installmentAmount,
    installmentsCount: count,
    totalToReturn,
  });

  return dueDates.map((dueDate, index) => ({
    installment_number: index + 1,
    due_date: toApiDate(dueDate),
    ...amounts[index],
  }));
};

/**
 * Arma un cronograma consolidado de venta respetando la duración propia de cada línea.
 * @param {object} params - Parámetros del plan de venta.
 * @returns {Array<object>} Filas agregadas para la UI.
 */
const buildSaleSimulationSchedule = async ({
  groups,
  paymentFrequency,
  firstPaymentDate,
  installmentsCount,
}) => {
  const count = parseInt(installmentsCount || 0);
  if (count <= 0) return [];

  const baseDueDates = getDueDatesFromFirstPayment(firstPaymentDate, count, paymentFrequency);
  const dueDates = await applyBusinessDayRuleToDueDates(baseDueDates, paymentFrequency);

  // Montos en centavos: capital exacto por línea e interés nunca negativo.
  const amounts = buildSaleScheduleAmounts(groups, dueDates.length);

  const rows = dueDates.map((dueDate, index) => {
    return {
      installment_number: index + 1,
      due_date: toApiDate(dueDate),
      ...amounts[index],
    };
  });

  let remainingCents = rows.reduce((acc, row) => acc + toCents(row.amount), 0);
  return rows.map((row) => {
    remainingCents = Math.max(0, remainingCents - toCents(row.amount));
    const remaining = fromCents(remainingCents);
    return {
      ...row,
      remaining_estimated: remaining,
    };
  });
};

/**
 * Elimina campos que no aplican al tipo de crédito y agrega derivados útiles.
 * @param {object} credit - Crédito a sanitizar antes de responder.
 * @returns {object|null} Crédito listo para exponer por API.
 */
const sanitizeCredit = (credit) => {
  if (!credit) return credit;
  if (credit.type === 'LOAN') {
    delete credit.down_payment;
    delete credit.down_payment_method;
    delete credit.down_payment_cash;
    delete credit.down_payment_transfer;
    delete credit.down_payment_transfer_reference;
    delete credit.prepaid_installments;
    delete credit.prepaid_installments_method;
    delete credit.prepaid_installments_cash;
    delete credit.prepaid_installments_transfer;
    delete credit.prepaid_installments_transfer_reference;
  }
  if (credit.type === 'SALE') {
    delete credit.interest_rate;
    delete credit.disbursement_method;
    delete credit.disbursement_cash;
    delete credit.disbursement_transfer;
    delete credit.disbursement_transfer_reference;
  }
  return decorateSaleCredit(credit);
};

/**
 * Hook: notifica a los admins activos que hay una nueva solicitud de
 * aprobación de crédito (nace PENDING_APPROVAL). Best-effort, post-commit —
 * un fallo de notify() nunca debe afectar el resultado del alta.
 * @param {object} credit - Crédito recién creado.
 * @param {string} creditType - 'LOAN' | 'SALE'.
 */
const _notifyApprovalRequest = async (credit, creditType) => {
  try {
    const adminIds = await notificationsQueries.getActiveAdminUserIds();
    await notificationsService.notify({
      type: 'APPROVAL_REQUEST',
      title: 'Nueva solicitud de aprobación',
      message: `Se generó una nueva operación de tipo ${creditType} pendiente de aprobación (ID: ${credit.id}).`,
      targetUserIds: adminIds,
      channels: ['push'],
      entityType: 'credit',
      entityId: credit.id,
    });
  } catch (err) {
    console.error('🔴  [notifications] Falló el hook de APPROVAL_REQUEST (crédito):', err);
  }
};

const getAll = async (filters) => {
  // Todos los roles autorizados ven todos los créditos. El solo-lectura para
  // vendedor/mixto se mantiene por otra vía: las mutaciones (aprobar, rechazar,
  // refinanciar, etc.) siguen siendo solo-ADMIN y la info financiera sensible se
  // enmascara en el front. Antes se forzaba created_by para SELLER/SELLER_COLLECTOR;
  // el dueño pidió visibilidad total de la cartera.
  return queries.findAll(filters);
};

/**
 * Lanza 404 si el usuario es COLLECTOR puro y el crédito no le corresponde
 * (ver credits.queries.isVisibleToCollector). SELLER, SELLER_COLLECTOR y ADMIN
 * ven toda la cartera (decisión del dueño, commit af1c17d).
 * @param {string} creditId
 * @param {{ id: string, role: string }} requestingUser
 */
const assertCreditVisible = async (creditId, requestingUser) => {
  // Falla cerrado: sin usuario no hay alcance que evaluar.
  if (!requestingUser?.role) throw { status: 404, message: 'Crédito no encontrado.' };
  if (requestingUser.role !== 'COLLECTOR') return;
  if (!(await queries.isVisibleToCollector(creditId, requestingUser.id)))
    throw { status: 404, message: 'Crédito no encontrado.' };
};

/**
 * Devuelve el detalle de un crédito respetando el alcance por rol.
 * @param {string} id
 * @param {{ id: string, role: string }} requestingUser
 */
const getById = async (id, requestingUser) => {
  await assertCreditVisible(id, requestingUser);
  const credit = await queries.findById(id);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  const chain = await queries.getRefinancingChain(id);
  credit.refinancing_chain = chain;
  return sanitizeCredit(credit);
};

/**
 * Crea una pre-operación de crédito respetando las reglas de LOAN y SALE.
 * En ventas conserva el precio total para comisión y calcula el capital financiado aparte.
 * @param {object} data - Datos validados de entrada.
 * @param {object} requestingUser - Usuario autenticado que origina la operación.
 * @returns {Promise<object>} Crédito pendiente listo para aprobación.
 */
const create = async (data, requestingUser) => {
  const customerCheck = await pool.query(`SELECT id, status FROM customers WHERE id = $1`, [
    data.customer_id,
  ]);
  if (!customerCheck.rows.length) throw { status: 404, message: 'Cliente no encontrado.' };
  if (customerCheck.rows[0].status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'No se puede generar una operación para un cliente inactivo.',
    };

  // ── LOAN ─────────────────────────────────────────────────────
  if (data.type === 'LOAN') {
    // El vendedor declara cómo se entrega el préstamo (#214); el admin puede
    // cambiarlo al aprobar.
    const disbursement = resolveLoanDisbursement(
      {
        total: data.total_amount,
        cash: data.disbursement_cash,
        transfer: data.disbursement_transfer,
        method: data.disbursement_method,
        reference: data.disbursement_transfer_reference,
      },
      400,
    );
    const credit = await withTransaction(async (client) => {
      const newCredit = await queries.create(client, {
        customer_id: data.customer_id,
        created_by: requestingUser.id,
        type: 'LOAN',
        total_amount: data.total_amount,
        disbursement_method: disbursement.method,
        disbursement_cash: disbursement.cash,
        disbursement_transfer: disbursement.transfer,
        disbursement_transfer_reference: disbursement.reference,
        down_payment: 0,
        installments_count: data.installments_count,
        payment_frequency: data.payment_frequency,
        first_payment_date: data.first_payment_date,
        notes: data.notes,
      });
      delete newCredit.down_payment;
      delete newCredit.down_payment_method;
      delete newCredit.down_payment_cash;
      delete newCredit.down_payment_transfer;
      delete newCredit.down_payment_transfer_reference;
      delete newCredit.prepaid_installments;
      delete newCredit.prepaid_installments_method;
      delete newCredit.prepaid_installments_cash;
      delete newCredit.prepaid_installments_transfer;
      delete newCredit.prepaid_installments_transfer_reference;
      return newCredit;
    });
    await _notifyApprovalRequest(credit, 'LOAN');
    return credit;
  }

  // ── SALE: requiere unit_ids ───────────────────────────────────
  if (!data.unit_ids || data.unit_ids.length === 0)
    throw {
      status: 400,
      message: 'Las ventas a crédito deben incluir al menos una unidad de producto.',
    };

  // Dedupe defensivo: si el frontend manda el mismo unitId dos veces, evita
  // que ambos pasen el SELECT FOR UPDATE (el lock no se bloquea contra la
  // misma tx) y el segundo intente reservar algo ya reservado por el primero.
  const uniqueUnitIds = [...new Set(data.unit_ids)];
  if (uniqueUnitIds.length !== data.unit_ids.length)
    throw {
      status: 400,
      message: 'No se pueden repetir unidades en una misma venta.',
    };

  const saleCredit = await withTransaction(async (client) => {
    let totalAmount = 0;
    // Cache de precios durante la validación: se usa en la fase de reserva
    // sin re-consultar la DB, manteniendo consistencia con lo que se vio bajo
    // el lock.
    const priceByUnit = new Map();
    const titleByUnit = new Map();

    for (const unitId of uniqueUnitIds) {
      // SELECT FOR UPDATE OF pu: bloquea la fila de product_units hasta el
      // COMMIT/ROLLBACK. Cierra la TOCTOU entre la validación de AVAILABLE y
      // la transición a RESERVED. Dos requests concurrentes para la misma
      // unidad serializan: el segundo espera, y al leer ve el status ya
      // RESERVED por el primero → 409.
      const unitRes = await client.query(
        `SELECT pu.id, pu.status,
                pv.id AS variant_id, pv.current_price::float8, pv.product_id,
                pv.status AS variant_status,
                p.title, p.status AS product_status
         FROM product_units    pu
         JOIN product_variants pv ON pv.id = pu.variant_id
         JOIN products         p  ON p.id  = pv.product_id
         WHERE pu.id = $1
         FOR UPDATE OF pu`,
        [unitId],
      );
      const unit = unitRes.rows[0];
      if (!unit) throw { status: 404, message: `Unidad ${unitId} no encontrada.` };
      if (unit.product_status !== 'ACTIVE')
        throw {
          status: 409,
          message: `El producto "${unit.title}" no está activo.`,
        };
      if (unit.variant_status !== 'ACTIVE')
        throw {
          status: 409,
          message: `La variante del producto "${unit.title}" no está activa.`,
        };
      if (unit.status !== 'AVAILABLE')
        throw {
          status: 409,
          message: `La unidad "${unit.title}" (ID: ${unitId}) no está disponible (estado: ${unit.status}).`,
        };

      // Verificar tasa para el producto padre de esta variante. La venta de
      // contado no se financia (no hay interés), así que NO requiere tasa.
      if (data.payment_condition !== 'CASH') {
        const rateRecord = await prQueries.findActiveRate(
          unit.product_id,
          data.payment_frequency,
          data.installments_count,
          client,
        );
        if (!rateRecord)
          throw {
            status: 409,
            message: `No existe tasa configurada para "${unit.title}" con ${data.installments_count} cuotas ${data.payment_frequency}.`,
          };
      }

      totalAmount += unit.current_price;
      priceByUnit.set(unitId, unit.current_price);
      titleByUnit.set(unitId, unit.title);
    }

    let creditData;
    if (data.payment_condition === 'CASH') {
      // ── Venta de CONTADO ─────────────────────────────────────────
      // El precio total se cobra de una vez al aprobar. El vendedor declara el
      // split (efectivo/transferencia/mixto) al crear, igual que en la venta
      // financiada. Se persiste en prepaid_installments_* porque el cobro lo
      // procesa el mecanismo de cuotas prepagas al aprobar; prepaid_installments
      // queda en 0 (respeta su CHECK < installments_count). El marcador real es
      // payment_condition='CASH'. No se usa tasa, frecuencia ni cronograma:
      // installments_count=1 y la frecuencia es un sentinel inerte.
      const saleSplit = normalizeCreditIntake({
        total: data.payment_amount,
        cash: data.payment_cash,
        transfer: data.payment_transfer,
        method: data.payment_method,
      });
      if (saleSplit.amount !== round2(totalAmount))
        throw {
          status: 400,
          message:
            'El detalle de pago (efectivo/transferencia) no coincide con el total de la venta de contado.',
        };

      creditData = {
        customer_id: data.customer_id,
        created_by: requestingUser.id,
        type: 'SALE',
        payment_condition: 'CASH',
        total_amount: totalAmount,
        down_payment: 0,
        prepaid_installments: 0,
        prepaid_installments_method: saleSplit.paymentMethod,
        prepaid_installments_cash: saleSplit.amountCash,
        prepaid_installments_transfer: saleSplit.amountTransfer,
        prepaid_installments_transfer_reference: data.transfer_reference || null,
        installments_count: 1,
        payment_frequency: 'WEEKLY',
        first_payment_date: localDate(new Date()),
        notes: data.notes,
      };
    } else {
      // ── Venta FINANCIADA ─────────────────────────────────────────
      const downPaymentSplit = normalizeCreditIntake({
        total: data.down_payment,
        cash: data.down_payment_cash,
        transfer: data.down_payment_transfer,
        method: data.down_payment_method,
      });
      const downPayment = downPaymentSplit.amount;
      const prepaidSplit = normalizeCreditIntake({
        total: 0,
        cash: data.prepaid_installments_cash,
        transfer: data.prepaid_installments_transfer,
        method: data.prepaid_installments_method,
      });
      const prepaidInstallments = parseInt(data.prepaid_installments || 0, 10);
      // El monto adelantado se conoce solo al aprobar (depende de la tasa), por eso
      // normalizeCreditIntake recibe total:0 acá — pero eso anula el método elegido
      // porque su rama "sin split" descarta method cuando amount es 0. Forzamos a
      // persistir el método declarado en el alta para no perderlo antes de aprobar.
      const prepaidPaymentMethod =
        prepaidInstallments > 0
          ? prepaidSplit.paymentMethod || data.prepaid_installments_method || 'CASH'
          : prepaidSplit.paymentMethod;
      if (downPayment >= totalAmount)
        throw {
          status: 400,
          message: 'El enganche no puede ser igual o mayor al monto total del crédito.',
        };
      if (prepaidInstallments >= data.installments_count)
        throw {
          status: 400,
          message: 'Las cuotas adelantadas deben ser menores a la cantidad total de cuotas.',
        };

      creditData = {
        customer_id: data.customer_id,
        created_by: requestingUser.id,
        type: 'SALE',
        total_amount: totalAmount,
        down_payment: downPayment,
        down_payment_method: downPaymentSplit.paymentMethod,
        down_payment_cash: downPaymentSplit.amountCash,
        down_payment_transfer: downPaymentSplit.amountTransfer,
        down_payment_transfer_reference: data.down_payment_transfer_reference || null,
        prepaid_installments: prepaidInstallments,
        prepaid_installments_method: prepaidPaymentMethod,
        prepaid_installments_cash: prepaidSplit.amountCash,
        prepaid_installments_transfer: prepaidSplit.amountTransfer,
        prepaid_installments_transfer_reference:
          data.prepaid_installments_transfer_reference || null,
        installments_count: data.installments_count,
        payment_frequency: data.payment_frequency,
        first_payment_date: data.first_payment_date,
        notes: data.notes,
      };
    }

    const credit = await queries.create(client, creditData);

    // Vincular unidades al crédito (precio congelado del SELECT bajo lock) y
    // hacer la transición AVAILABLE → RESERVED con guard SQL: si por alguna
    // razón la fila ya no está AVAILABLE, transitionStatus devuelve false y
    // abortamos con 409 (la transacción rollback libera todo lo previo).
    for (const unitId of uniqueUnitIds) {
      await queries.createCreditUnit(client, credit.id, unitId, priceByUnit.get(unitId));
      const reserved = await puQueries.transitionStatus(client, unitId, 'AVAILABLE', 'RESERVED');
      if (!reserved) {
        throw {
          status: 409,
          message: `La unidad "${titleByUnit.get(unitId)}" cambió de estado durante la operación. Reintentá la venta.`,
        };
      }
    }

    return sanitizeCredit(credit);
  });
  await _notifyApprovalRequest(saleCredit, 'SALE');
  return saleCredit;
};

// simulate: SALE acepta products[{variant_id, quantity}]
/**
 * Simula el plan de cuotas según el tipo de operación y sus tasas vigentes.
 * Para SALE usa tasas por producto y muestra el capital financiado luego del enganche.
 * @param {object} params - Parámetros del cotizador.
 * @returns {Promise<object>} Resultado orientativo de la simulación.
 */
const simulate = async ({
  type,
  total_amount,
  installments_count,
  payment_frequency,
  products,
  down_payment,
  first_payment_date,
}) => {
  // ── LOAN ─────────────────────────────────────────────────────
  if (type === 'LOAN') {
    const amount = parseFloat(total_amount);
    const rateRecord = await irQueries.findActiveRate(
      payment_frequency,
      installments_count,
      amount,
    );
    if (!rateRecord)
      throw {
        status: 404,
        message: 'No existe una tasa configurada para esta combinación y monto.',
      };

    const coef = parseFloat(rateRecord.rate);
    const installmentAmount = getInstallmentAmount(amount, coef, installments_count);
    const totalToReturn = getTotalToReturn(amount, coef, installments_count);
    return {
      type,
      payment_frequency,
      installments_count,
      total_amount: amount,
      rate: coef,
      installment_amount: installmentAmount,
      total_to_return: totalToReturn,
      interest_amount: Math.max(0, round2(totalToReturn - amount)),
      summary: {
        financed_amount: amount,
        down_payment: 0,
        interest_amount: Math.max(0, round2(totalToReturn - amount)),
      },
      schedule: await buildSimulationSchedule({
        financedAmount: amount,
        installmentAmount,
        installmentsCount: installments_count,
        paymentFrequency: payment_frequency,
        firstPaymentDate: first_payment_date,
        totalToReturn,
      }),
      note: 'Los valores son orientativos. La operación queda sujeta a aprobación.',
    };
  }

  // ── SALE: products[{variant_id, quantity}] ───────────────────
  const groups = [];
  let totalBase = 0;

  for (const item of products) {
    const varRes = await pool.query(
      `SELECT pv.id, pv.current_price::float8, pv.status AS variant_status,
              pv.color, pv.size, pv.capacity,
              p.id AS product_id, p.title, p.status AS product_status
       FROM product_variants pv
       JOIN products p ON p.id = pv.product_id
       WHERE pv.id = $1`,
      [item.variant_id],
    );
    const v = varRes.rows[0];
    if (!v)
      throw {
        status: 404,
        message: `Variante ${item.variant_id} no encontrada.`,
      };
    if (v.product_status !== 'ACTIVE')
      throw {
        status: 409,
        message: `El producto "${v.title}" no está disponible.`,
      };
    if (v.variant_status !== 'ACTIVE')
      throw {
        status: 409,
        message: `La variante de "${v.title}" no está activa.`,
      };

    const lineInstallmentsCount = parseInt(item.installments_count || installments_count);
    const rateRecord = await prQueries.findActiveRate(
      v.product_id,
      payment_frequency,
      lineInstallmentsCount,
    );
    if (!rateRecord)
      throw {
        status: 404,
        message: `No existe tasa configurada para "${v.title}" con ${lineInstallmentsCount} cuotas ${payment_frequency}.`,
      };

    const lineTotal = v.current_price * item.quantity;
    totalBase += lineTotal;
    groups.push({
      variant_id: v.id,
      product_id: v.product_id,
      product_name: v.title,
      color: v.color,
      size: v.size,
      capacity: v.capacity,
      quantity: item.quantity,
      installments_count: lineInstallmentsCount,
      unit_price: v.current_price,
      line_total: lineTotal,
      rate: parseFloat(rateRecord.rate),
    });
  }

  const downPayment = parseFloat(down_payment || 0);
  const financedAmount = getFinancedAmount(totalBase, downPayment);

  if (downPayment >= totalBase)
    throw {
      status: 400,
      message: 'El enganche no puede ser igual o mayor al monto total del crédito.',
    };

  const capitalRatio = downPayment > 0 ? financedAmount / totalBase : 1;
  let totalInstallment = 0;

  for (const g of groups) {
    const netLine = g.line_total * capitalRatio;
    g.financed_line_total = round2(netLine);
    g.installment_contribution = getProductInstallmentContribution(
      netLine,
      g.rate,
      g.installments_count,
    );
    totalInstallment += g.installment_contribution;
  }

  const totalInstallmentsCount = Math.max(
    parseInt(installments_count || 0),
    ...groups.map((group) => parseInt(group.installments_count || 0)),
  );
  const financedAmountRounded = round2(financedAmount);
  const schedule = await buildSaleSimulationSchedule({
    groups,
    installmentsCount: totalInstallmentsCount,
    paymentFrequency: payment_frequency,
    firstPaymentDate: first_payment_date,
  });
  const scheduledTotal = fromCents(schedule.reduce((acc, row) => acc + toCents(row.amount), 0));
  const totalToReturn = round2(scheduledTotal + downPayment);
  const interestAmount = Math.max(0, round2(totalToReturn - totalBase));

  const result = {
    type,
    payment_frequency,
    installments_count: totalInstallmentsCount,
    total_amount: round2(totalBase),
    installment_amount: totalInstallment,
    total_to_return: totalToReturn,
    interest_amount: interestAmount,
    summary: {
      financed_amount: financedAmountRounded,
      down_payment: downPayment,
      interest_amount: interestAmount,
    },
    schedule,
    items: groups,
    note: 'Los valores son orientativos. La operación queda sujeta a aprobación.',
  };

  if (downPayment > 0) {
    result.down_payment = downPayment;
    result.financed_amount = round2(financedAmount);
  }

  return result;
};

/**
 * Plan de un préstamo al aprobarlo: tasa por frecuencia, cuotas y monto, monto
 * de la cuota y vencimientos. Única fuente del cálculo: lo usan approve() y la
 * vista previa (#216), así lo que se ve antes de aprobar es lo que se genera.
 * @param {object} credit - crédito LOAN (fila de findById)
 * @param {number} installmentsCount - cantidad de cuotas a generar
 * @returns {Promise<{rate: number, installmentAmount: number, dueDates: Date[]}>}
 */
const buildLoanApprovalPlan = async (credit, installmentsCount) => {
  const rateRecord = await irQueries.findActiveRate(
    credit.payment_frequency,
    installmentsCount,
    credit.total_amount,
  );
  if (!rateRecord)
    throw {
      status: 409,
      message: 'No existe tasa de interés activa para esta combinación y monto.',
    };

  const installmentAmount = getInstallmentAmount(
    credit.total_amount,
    rateRecord.rate,
    installmentsCount,
  );
  // Ancla del cronograma: si el credito tiene first_payment_date persistido
  // (elegido en el wizard), arrancamos desde ahi. Sino fallback a "hoy +
  // frecuencia" (comportamiento legacy para creditos pre-migracion 028).
  const baseDueDates = getDueDatesFromFirstPayment(
    credit.first_payment_date,
    installmentsCount,
    credit.payment_frequency,
  );
  const dueDates = await applyBusinessDayRuleToDueDates(baseDueDates, credit.payment_frequency);
  return { rate: rateRecord.rate, installmentAmount, dueDates };
};

/**
 * Plan de una venta financiada al aprobarla: tasa de cada producto, cuota total
 * (con el enganche descontado del capital) y vencimientos. Toma el precio con
 * el que se cargó la venta (historical_price), no el precio actual. Única
 * fuente del cálculo: lo usan approve() y la vista previa (#216).
 * @param {object} credit - crédito SALE financiado (fila de findById)
 * @param {Array<object>} creditUnits - unidades de la venta (findCreditUnits)
 * @param {number} installmentsCount - cantidad de cuotas a generar
 * @returns {Promise<{downPayment: number, financedAmount: number, productGroups: Map, totalInstallment: number, dueDates: Date[]}>}
 */
const buildSaleApprovalPlan = async (credit, creditUnits, installmentsCount) => {
  const downPayment = parseFloat(credit.down_payment || 0);
  const totalBase = parseFloat(credit.total_amount);
  const financedAmount = getFinancedAmount(totalBase, downPayment);
  const capitalRatio = downPayment > 0 ? financedAmount / totalBase : 1;

  // Agrupar por product_id para buscar la tasa (la tasa es por producto, no por variante)
  const productGroups = new Map();
  for (const u of creditUnits) {
    if (!productGroups.has(u.product_id)) {
      const rateRecord = await prQueries.findActiveRate(
        u.product_id,
        credit.payment_frequency,
        installmentsCount,
      );
      if (!rateRecord)
        throw {
          status: 409,
          message: `No existe tasa configurada para "${u.title}" con ${installmentsCount} cuotas ${credit.payment_frequency}.`,
        };
      productGroups.set(u.product_id, {
        rate: parseFloat(rateRecord.rate),
        description: u.title,
        lineTotal: 0,
        creditProductIds: [],
      });
    }
    const g = productGroups.get(u.product_id);
    g.lineTotal += u.historical_price;
    g.creditProductIds.push(u.credit_product_id);
  }

  let totalInstallment = 0;
  for (const g of productGroups.values()) {
    const netLine = g.lineTotal * capitalRatio;
    totalInstallment += getProductInstallmentContribution(netLine, g.rate, installmentsCount);
  }

  // Ancla del cronograma: si el credito tiene first_payment_date persistido
  // (elegido en el wizard), arrancamos desde ahi. Sino fallback a "hoy +
  // frecuencia" (comportamiento legacy para creditos pre-migracion 028).
  const baseDueDates = getDueDatesFromFirstPayment(
    credit.first_payment_date,
    installmentsCount,
    credit.payment_frequency,
  );
  const dueDates = await applyBusinessDayRuleToDueDates(baseDueDates, credit.payment_frequency);
  return { downPayment, financedAmount, productGroups, totalInstallment, dueDates };
};

/**
 * Corta si alguna unidad de la venta ya no está reservada para el crédito.
 * Lo usan approve() y la vista previa (#216), con el mismo mensaje.
 * @param {Array<object>} creditUnits - unidades de la venta (findCreditUnits)
 */
const assertUnitsReserved = (creditUnits) => {
  for (const u of creditUnits) {
    if (u.unit_status !== 'RESERVED')
      throw {
        status: 409,
        message: `La unidad del producto "${u.title}" ya no está disponible (estado: ${u.unit_status}).`,
      };
  }
};

/**
 * Productos de la venta para la vista previa: uno por producto, con el total
 * de sus unidades al precio con el que se cargó la venta.
 * @param {Array<object>} creditUnits - unidades de la venta (findCreditUnits)
 * @returns {Array<{title: string, amount: number}>}
 */
const previewProducts = (creditUnits) => {
  const byProduct = new Map();
  for (const u of creditUnits) {
    const line = byProduct.get(u.product_id) || { title: u.title, amount: 0 };
    line.amount = round2(line.amount + u.historical_price);
    byProduct.set(u.product_id, line);
  }
  return [...byProduct.values()];
};

/**
 * Vista previa de la aprobación (#216): cómo quedaría el crédito si se aprueba
 * ahora, sin guardar nada. Usa los mismos planes que approve(). Con cuotas
 * adelantadas replica lo que hace la aprobación: las adelantadas vencen hoy
 * (se cobran al aprobar) y las demás ocupan las fechas desde la primera cuota
 * (o desde hoy, si ya pasó), igual que shiftInstallmentDates.
 * @param {string} id - crédito PENDING_APPROVAL
 * @returns {Promise<object>} operación, productos, montos y cronograma
 */
const getApprovalPreview = async (id) => {
  const credit = await queries.findById(id);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (credit.status !== 'PENDING_APPROVAL')
    throw {
      status: 409,
      message: 'Solo los créditos pendientes de aprobación tienen vista previa.',
    };

  const today = localDate();
  const totalAmount = parseFloat(credit.total_amount);
  const result = (fields, schedule) => ({
    type: credit.type,
    payment_condition: credit.payment_condition,
    payment_frequency: credit.payment_frequency,
    total_amount: totalAmount,
    down_payment: 0,
    financed_amount: totalAmount,
    products: [],
    prepaid_installments: 0,
    ...fields,
    installments_count: schedule.length,
    installment_amount: schedule.length ? schedule[schedule.length - 1].amount : 0,
    total_to_return: round2(schedule.reduce((sum, row) => sum + row.amount, 0)),
    schedule,
  });
  const row = (index, dueDate, amount, prepaid = false) => ({
    installment_number: index + 1,
    due_date: dueDate,
    amount,
    prepaid,
  });

  if (credit.type === 'LOAN') {
    const { installmentAmount, dueDates } = await buildLoanApprovalPlan(
      credit,
      credit.installments_count,
    );
    const amount = round2(installmentAmount);
    return result(
      {},
      dueDates.map((d, i) => row(i, toApiDate(d), amount)),
    );
  }

  const creditUnits = await queries.findCreditUnits(id);
  if (!creditUnits.length)
    throw { status: 409, message: 'El crédito no tiene unidades asociadas.' };
  assertUnitsReserved(creditUnits);
  const products = previewProducts(creditUnits);

  // Contado: una sola cuota por el total, cobrada en el acto.
  if (credit.payment_condition === 'CASH')
    return result({ products }, [row(0, today, totalAmount, true)]);

  const count = credit.installments_count;
  const { downPayment, financedAmount, totalInstallment, dueDates } = await buildSaleApprovalPlan(
    credit,
    creditUnits,
    count,
  );
  const amount = round2(totalInstallment);
  const prepaid = Math.min(parseInt(credit.prepaid_installments || 0), count);
  let schedule = dueDates.map((d, i) => row(i, toApiDate(d), amount));
  if (prepaid > 0) {
    // Misma base que approve() le pasa a shiftInstallmentDates: first_payment_date
    // tal como está guardada (sin regla de día hábil), o hoy si ya pasó o no hay
    // (GREATEST ignora el NULL).
    const firstPayment = credit.first_payment_date;
    const shiftBase = firstPayment && firstPayment > today ? firstPayment : today;
    const shifted = getDueDatesFromFirstPayment(
      shiftBase,
      count - prepaid,
      credit.payment_frequency,
    );
    schedule = schedule.map((r, i) =>
      i < prepaid
        ? { ...r, due_date: today, prepaid: true }
        : { ...r, due_date: toApiDate(shifted[i - prepaid]) },
    );
  }
  return result(
    {
      products,
      down_payment: downPayment,
      financed_amount: financedAmount,
      prepaid_installments: prepaid,
    },
    schedule,
  );
};

/**
 * Aprueba un crédito pendiente y congela sus condiciones históricas.
 * Para SALE toma product_rates por producto y registra enganches sin afectar la comisión.
 * El adelanto de cuotas posterior se procesa exclusivamente desde el módulo de cobros.
 * @param {string} id - ID del crédito.
 * @param {string} adminId - Admin que aprueba la operación.
 * @param {number} [newInstallmentsCount] - Nueva cantidad de cuotas opcional.
 * @param {object} [disbursementChange] - Solo LOAN (#214): desglose con el que el admin
 *   reemplaza el declarado (disbursement_cash, disbursement_transfer, disbursement_method,
 *   disbursement_transfer_reference). Sin él se entrega como lo declaró el vendedor. Con
 *   solo el comprobante, se mantiene el desglose declarado y se corrige el comprobante.
 * @returns {Promise<object>} Crédito aprobado con su estado actualizado.
 */
const approve = async (id, adminId, newInstallmentsCount, disbursementChange = {}) => {
  const credit = await queries.findById(id);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (credit.status !== 'PENDING_APPROVAL')
    throw {
      status: 409,
      message: 'Solo se pueden aprobar créditos en estado PENDIENTE DE APROBACIÓN.',
    };

  const installmentsCount = newInstallmentsCount || credit.installments_count;
  const commissionRate = parseFloat((await getValue('commission_rate')) || '0.08');
  const { week_start, week_end } = getWeekBounds();

  // ── LOAN ─────────────────────────────────────────────────────
  if (credit.type === 'LOAN') {
    const { rate, installmentAmount, dueDates } = await buildLoanApprovalPlan(
      credit,
      installmentsCount,
    );

    // Desglose de la entrega (#214): el que manda el admin al aprobar o, si no
    // manda nada, el que declaró el vendedor al crear.
    const changed = ['disbursement_cash', 'disbursement_transfer', 'disbursement_method'].some(
      (key) => hasValue(disbursementChange[key]),
    );
    // Una pre-operación guardada sin desglose (0 y 0, cargada fuera del alta)
    // se entrega toda en efectivo, como antes de #214.
    const declared =
      parseFloat(credit.disbursement_cash || 0) + parseFloat(credit.disbursement_transfer || 0) > 0;
    const disbursement = resolveLoanDisbursement(
      changed
        ? {
            total: credit.total_amount,
            cash: disbursementChange.disbursement_cash,
            transfer: disbursementChange.disbursement_transfer,
            method: disbursementChange.disbursement_method,
            reference: disbursementChange.disbursement_transfer_reference,
          }
        : {
            total: credit.total_amount,
            cash: declared ? credit.disbursement_cash : undefined,
            transfer: declared ? credit.disbursement_transfer : undefined,
            method: declared ? credit.disbursement_method : 'CASH',
            // El admin puede corregir solo el comprobante.
            reference:
              disbursementChange.disbursement_transfer_reference !== undefined
                ? disbursementChange.disbursement_transfer_reference
                : credit.disbursement_transfer_reference,
          },
      409,
    );

    await withTransaction(async (client) => {
      const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
      const {
        computeAvailableCash,
        computeExpectedTransfer,
      } = require('../cashSessions/cashSessions.calculations');

      // El préstamo se entrega al cliente al aprobarlo: requiere caja operativa
      // activa de la jornada (rama DAILY — la única implementada por ahora; ver
      // disbursement_source en migración 044).
      const activeSession = await cashSessionsQueries.lockActiveSessionForCurrentJornada(client);
      if (!activeSession)
        throw {
          status: 409,
          message: 'No hay caja operativa abierta. Abrí una caja para aprobar un préstamo.',
          code: 'NO_ACTIVE_SESSION',
        };

      // Cada parte sale del saldo de la caja en su medio.
      const totals = await cashSessionsQueries.computeSessionTotals(activeSession.id, client);
      const availableCash = computeAvailableCash(activeSession, totals);
      if (disbursement.cash > availableCash) {
        throw {
          status: 409,
          message: `El efectivo del préstamo supera el efectivo disponible en caja ($${availableCash.toFixed(2)}).`,
          code: 'INSUFFICIENT_CASH',
        };
      }
      const availableTransfer = computeExpectedTransfer(totals);
      if (disbursement.transfer > availableTransfer) {
        throw {
          status: 409,
          message: `La transferencia del préstamo supera la transferencia disponible en caja ($${availableTransfer.toFixed(2)}).`,
          code: 'INSUFFICIENT_TRANSFER',
        };
      }

      await queries.approve(
        client,
        id,
        adminId,
        rate,
        installmentsCount,
        activeSession.id,
        disbursement,
      );
      await queries.generateInstallments(
        client,
        id,
        installmentAmount,
        dueDates,
        credit.payment_frequency,
      );
    });

    return sanitizeCredit(await queries.findById(id));
  }

  // ── SALE de CONTADO ──────────────────────────────────────────
  // No se financia: nace SETTLED con una sola cuota cobrada al instante. El
  // cobro se registra como pago APROBADO imputado a la caja activa, reusando el
  // mecanismo de cuotas prepagas. Stock y comisión idénticos a la venta
  // financiada. El resto del flujo financiero (cuotas reales, cobranzas, mora,
  // tasas) queda fuera por el estado SETTLED + cuota PAID, sin tocarse.
  if (credit.payment_condition === 'CASH') {
    const creditUnits = await queries.findCreditUnits(id);
    if (!creditUnits.length)
      throw { status: 409, message: 'El crédito no tiene unidades asociadas.' };
    assertUnitsReserved(creditUnits);

    const totalBase = parseFloat(credit.total_amount);
    // Split declarado al crear (guardado en prepaid_installments_*). Se valida
    // que sume exactamente el total de la venta o se aborta la aprobación.
    const saleSplit = resolveStoredSplitForFinalAmount({
      amount: totalBase,
      cash: credit.prepaid_installments_cash,
      transfer: credit.prepaid_installments_transfer,
      method: credit.prepaid_installments_method,
    });

    await withTransaction(async (client) => {
      const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
      const activeSession = await cashSessionsQueries.lockActiveSessionForCurrentJornada(client);
      if (!activeSession)
        throw {
          status: 409,
          message:
            'No hay caja operativa abierta. Abrí una caja para aprobar una venta de contado.',
          code: 'NO_ACTIVE_SESSION',
        };

      // Aprobar sin tasa, con una única cuota.
      await queries.approve(client, id, adminId, null, 1);

      // La única cuota vale el precio total (sin interés). Se fija su
      // vencimiento a CURRENT_DATE (coincide con approved_at::date del pago en
      // esta misma tx).
      const generated = await queries.generateInstallments(
        client,
        id,
        totalBase,
        [new Date()],
        credit.payment_frequency,
      );
      await queries.setPrepaidInstallmentsDueDate(client, id, 1);

      // Cobro de la cuota: pago APROBADO imputado a la caja activa (mismo
      // mecanismo que las cuotas adelantadas), agrupado por batch_id.
      const batchId = randomUUID();
      await paymentsService.generatePrepaidInstallmentPayments(client, {
        installments: generated.map((i) => ({
          id: i.id,
          amountDue: i.amount_due,
        })),
        amountCash: saleSplit.amountCash,
        amountTransfer: saleSplit.amountTransfer,
        transferReference: credit.prepaid_installments_transfer_reference || null,
        adminId,
        cashSessionId: activeSession.id,
        batchId,
      });

      // Unidades vendidas.
      const unitIds = creditUnits.map((u) => u.unit_id);
      await puQueries.updateStatusBulk(client, unitIds, 'SOLD');

      // Comisión: total de la venta × tasa (#206). En contado el total es el
      // precio: una sola cuota por el total, sin interés ni enganche.
      if (credit.created_by) {
        const commissionAmount = totalBase * commissionRate;
        await queries.createCommission(
          client,
          credit.created_by,
          id,
          commissionAmount,
          totalBase,
          week_start,
          week_end,
        );
      }

      // Saldada en el acto: la única cuota quedó PAID.
      await queries.settleCredit(client, id);
    });

    return sanitizeCredit(await queries.findById(id));
  }

  // ── SALE ─────────────────────────────────────────────────────
  const creditUnits = await queries.findCreditUnits(id);
  if (!creditUnits.length)
    throw { status: 409, message: 'El crédito no tiene unidades asociadas.' };

  assertUnitsReserved(creditUnits);

  const { downPayment, productGroups, totalInstallment, dueDates } = await buildSaleApprovalPlan(
    credit,
    creditUnits,
    installmentsCount,
  );
  const registerDate = await getActiveJornadaDate();

  // V4.3: si el crédito implica un movimiento de caja (downPayment o prepaid),
  // se imputa a la CAJA ACTIVA de la jornada (no a la caja del admin).
  const needsActiveSession = downPayment > 0 || credit.prepaid_installments > 0;

  await withTransaction(async (client) => {
    let activeCashSessionId = null;
    if (needsActiveSession) {
      const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
      const activeSession = await cashSessionsQueries.lockActiveSessionForCurrentJornada(client);
      if (!activeSession)
        throw {
          status: 409,
          message:
            'No hay caja operativa abierta. Abrí una caja para aprobar un crédito con enganche o cuotas adelantadas.',
          code: 'NO_ACTIVE_SESSION',
        };
      activeCashSessionId = activeSession.id;
    }

    await queries.approve(client, id, adminId, null, installmentsCount);

    for (const [, g] of productGroups) {
      for (const cpId of g.creditProductIds) {
        await queries.saveHistoricalRate(client, cpId, g.rate);
      }
    }

    const generatedInstallments = await queries.generateInstallments(
      client,
      id,
      totalInstallment,
      dueDates,
      credit.payment_frequency,
    );

    if (credit.prepaid_installments > 0) {
      const n = credit.prepaid_installments;
      // Cuotas adelantadas YA resueltas (recién creadas en esta misma tx): se
      // pasan al servicio de payments sin re-consultar ni lockear la base.
      const prepaidInstallments = generatedInstallments
        .filter((i) => i.installment_number <= n)
        .map((i) => ({ id: i.id, amountDue: i.amount_due }));
      const prepaidTotal = round2(prepaidInstallments.reduce((sum, i) => sum + i.amountDue, 0));
      const prepaidSplit = resolveStoredSplitForFinalAmount({
        amount: prepaidTotal,
        cash: credit.prepaid_installments_cash,
        transfer: credit.prepaid_installments_transfer,
        method: credit.prepaid_installments_method,
      });

      // Unificación de trazabilidad: cada cuota adelantada se registra como un
      // cobro APROBADO en `payments` (única fuente de verdad de la fecha de
      // cobro = approved_at), imputado a la caja activa y agrupado por batch_id.
      // Ya NO se crea un credit_down_payments PREPAID_INSTALLMENT — los registros
      // históricos siguen funcionando igual (caja y reportes). El servicio valida
      // que la suma de los pagos coincida con el adelanto o aborta la tx.
      const batchId = randomUUID();
      await paymentsService.generatePrepaidInstallmentPayments(client, {
        installments: prepaidInstallments,
        amountCash: prepaidSplit.amountCash,
        amountTransfer: prepaidSplit.amountTransfer,
        transferReference: credit.prepaid_installments_transfer_reference || null,
        adminId,
        cashSessionId: activeCashSessionId,
        batchId,
      });

      // Las cuotas adelantadas vencen el día real de la aprobación (CURRENT_DATE,
      // que coincide con approved_at::date del pago en esta misma tx). Conserva
      // original_due_date para auditar la fecha que tenían en el plan. No afecta
      // el corrimiento de abajo (solo toca las cuotas PAID adelantadas).
      await queries.setPrepaidInstallmentsDueDate(client, id, n);

      // Correr las fechas de las cuotas pendientes: la primera no-pagada toma
      // el lugar de la cuota 1 (first_payment_date), la siguiente la fecha de
      // la cuota 2, etc. Reusa el helper de payments.queries que ya se usa
      // para cobros adelantados post-aprobacion — mismo invariante: cuando
      // hay adelanto, las cuotas restantes ocupan los huecos liberados.
      // GREATEST(baseDueDate, CURRENT_DATE) del helper protege si el approve
      // ocurre despues de first_payment_date (fecha en el pasado).
      const paymentsQueries = require('../payments/payments.queries');
      await paymentsQueries.shiftInstallmentDates(
        client,
        id,
        credit.payment_frequency,
        credit.first_payment_date,
      );
    }

    const unitIds = creditUnits.map((u) => u.unit_id);
    await puQueries.updateStatusBulk(client, unitIds, 'SOLD');

    if (downPayment > 0) {
      const downPaymentMethod =
        parseFloat(credit.down_payment_cash || 0) > 0 &&
        parseFloat(credit.down_payment_transfer || 0) > 0
          ? 'MIXED'
          : parseFloat(credit.down_payment_transfer || 0) > 0
            ? 'TRANSFER'
            : credit.down_payment_method || 'CASH';
      await queries.createDownPayment(client, {
        creditId: id,
        amount: downPayment,
        amountCash:
          parseFloat(credit.down_payment_cash || 0) > 0 ||
          parseFloat(credit.down_payment_transfer || 0) > 0
            ? credit.down_payment_cash
            : downPaymentMethod === 'CASH'
              ? downPayment
              : 0,
        amountTransfer:
          parseFloat(credit.down_payment_cash || 0) > 0 ||
          parseFloat(credit.down_payment_transfer || 0) > 0
            ? credit.down_payment_transfer
            : downPaymentMethod === 'TRANSFER'
              ? downPayment
              : 0,
        paymentMethod: downPaymentMethod,
        transferReference: credit.down_payment_transfer_reference || null,
        approvedBy: adminId,
        registerDate,
        cashSessionId: activeCashSessionId,
      });
    }

    // Comisión sobre el TOTAL de la venta (#206): enganche + cuotas del plan
    // recién generadas (original_amount = amount_due al crearlas), no sobre el
    // precio de contado. Queda fija al aprobar: un cambio de plan no la toca.
    if (credit.created_by) {
      const saleTotal = round2(
        downPayment + generatedInstallments.reduce((sum, i) => sum + i.amount_due, 0),
      );
      const commissionAmount = saleTotal * commissionRate;
      await queries.createCommission(
        client,
        credit.created_by,
        id,
        commissionAmount,
        saleTotal,
        week_start,
        week_end,
      );
    }
  });

  return sanitizeCredit(await queries.findById(id));
};

/**
 * Reasigna el vendedor de un crédito ANTES de aprobarlo. El vendedor que figure
 * al aprobar es el oficial (la comisión lee created_by en vivo). created_by es la
 * única fuente de verdad: no se crea historial ni estructuras nuevas; comisiones,
 * reportes y filtros derivan de él sin cambios.
 * @param {string} creditId
 * @param {string} sellerId - Nuevo vendedor (rol SELLER o SELLER_COLLECTOR).
 * @param {string} adminId - Admin que ejecuta el cambio.
 * @returns {Promise<object>} Crédito actualizado.
 */
const changeSeller = async (creditId, sellerId, _adminId) => {
  const credit = await queries.findById(creditId);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (credit.status !== 'PENDING_APPROVAL')
    throw {
      status: 409,
      message: 'Solo se puede cambiar el vendedor antes de aprobar el crédito.',
    };
  if (credit.created_by === sellerId)
    throw { status: 409, message: 'El crédito ya pertenece a ese vendedor.' };

  const seller = await usersQueries.findById(sellerId);
  if (!seller || seller.status !== 'ACTIVE')
    throw { status: 404, message: 'El vendedor no existe o está inactivo.' };
  if (!['SELLER', 'SELLER_COLLECTOR'].includes(seller.role))
    throw {
      status: 400,
      message: 'El usuario seleccionado no tiene rol de vendedor.',
    };

  await withTransaction(async (client) => {
    const updated = await queries.updateCreditSeller(client, creditId, sellerId);
    // Guard final contra carreras: si dejó de estar PENDING_APPROVAL, no se tocó.
    if (updated === 0)
      throw {
        status: 409,
        message: 'Solo se puede cambiar el vendedor antes de aprobar el crédito.',
      };
  });

  return sanitizeCredit(await queries.findById(creditId));
};

const reject = async (id, rejectionReason, adminId) => {
  const credit = await queries.findById(id);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (credit.status !== 'PENDING_APPROVAL')
    throw {
      status: 409,
      message: 'Solo se pueden rechazar créditos en estado PENDIENTE DE APROBACIÓN.',
    };

  await withTransaction(async (client) => {
    if (credit.type === 'SALE') {
      const unitIds = await queries.findCreditUnitIds(id);
      if (unitIds.length) await puQueries.updateStatusBulk(client, unitIds, 'AVAILABLE');
    }
    await client.query(
      `UPDATE credits
       SET status = 'REJECTED', rejection_reason = $1, approved_by = $2,
           approved_at = NOW(), updated_at = NOW()
       WHERE id = $3`,
      [rejectionReason, adminId, id],
    );
    // Si es una refinanciación rechazada, revertir el crédito original a ACTIVE
    // y restaurar sus cuotas al estado correcto según vencimiento y pagos parciales.
    if (credit.refinanced_from_credit_id) {
      const rejectedNote = `Refinanciación rechazada (${new Date().toLocaleDateString('es-AR')}): ${rejectionReason}`;
      await client.query(
        `UPDATE credits
         SET status            = 'ACTIVE',
             refinanced_at     = NULL,
             refinanced_by     = NULL,
             refinanced_reason = NULL,
             notes = CASE
               WHEN notes IS NULL THEN $2
               ELSE notes || ' | ' || $2
             END,
             updated_at = NOW()
         WHERE id = $1 AND status = 'REFINANCED'`,
        [credit.refinanced_from_credit_id, rejectedNote],
      );
      const graceDays = await getGraceDays();
      await client.query(
        `UPDATE installments
         SET status = CASE
               WHEN due_date < CURRENT_DATE - ($1 * INTERVAL '1 day') THEN 'OVERDUE'
               WHEN amount_paid > 0                                    THEN 'PARTIAL'
               ELSE 'PENDING'
             END,
             updated_at = NOW()
         WHERE credit_id = $2
           AND status = 'REFINANCED'`,
        [graceDays, credit.refinanced_from_credit_id],
      );
    }
  });
};

/**
 * Cancelación anticipada con idempotencia opcional por `client_request_id`
 * (#73): reutiliza el mecanismo de P08 (la clave va en el primer payment
 * creado; índice UNIQUE (collector_id, client_request_id)). Un reintento con
 * la misma clave devuelve el resultado original con `idempotent_replay: true`.
 * @param {string} id - Crédito a cancelar.
 * @param {object} paymentData - Body validado.
 * @param {string} adminId - Admin que registra.
 * @returns {Promise<object>} Resumen de la cancelación.
 */
const earlySettlement = async (id, paymentData, adminId) =>
  paymentsService._runIdempotentAdminOperation(
    adminId,
    paymentData.client_request_id || null,
    async (existing) => {
      const rows = await queries.findEarlySettlementPaymentsByAnchor(id, existing.id);
      if (!rows.length) throw paymentsService._idempotencyKeyReused();
      const sum = (field) => fromCents(rows.reduce((acc, r) => acc + toCents(r[field]), 0));
      return {
        credit_id: id,
        settlement_amount: sum('amount_received'),
        payment_method: rows[0].payment_method,
        amount_cash: sum('amount_cash'),
        amount_transfer: sum('amount_transfer'),
        payment_ids: rows.map((r) => r.id),
        message: 'Cancelación anticipada creada. Los pagos están pendientes de aprobación.',
        idempotent_replay: true,
      };
    },
    () => _earlySettlementOnce(id, paymentData, adminId),
  );

/**
 * Cuerpo de la cancelación anticipada sin la capa de idempotencia.
 * Sin lock propio: dos requests concurrentes con la misma clave se serializan
 * en el INSERT del primer payment (índice UNIQUE) y la segunda resulta replay.
 * @returns {Promise<object>} Resumen de la cancelación creada.
 */
const _earlySettlementOnce = async (id, paymentData, adminId) => {
  const credit = await queries.findById(id);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (credit.status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'Solo se puede cancelar anticipadamente un crédito ACTIVO.',
    };

  const pendingInstallments = await queries.getPendingInstallments(id);
  if (!pendingInstallments.length)
    throw { status: 409, message: 'Este crédito no tiene cuotas pendientes.' };

  // Validar que no haya pagos pendientes de aprobación
  const pendingPaymentsResult = await pool.query(
    `SELECT COUNT(*)::int AS count FROM payments p
     JOIN installments i ON i.id = p.installment_id
     WHERE i.credit_id = $1 AND p.status = 'PENDING'`,
    [id],
  );
  if (pendingPaymentsResult.rows[0].count > 0)
    throw {
      status: 409,
      message:
        'El crédito tiene pagos pendientes de aprobación. Apruébalos o rechazalos antes de cancelar anticipadamente.',
    };

  const settlementAmount = fromCents(
    pendingInstallments.reduce(
      (sum, inst) => sum + toCents(inst.amount_due) - toCents(inst.amount_paid),
      0,
    ),
  );
  const normalizedPayment = paymentsService._normalizePaymentAmounts({
    ...paymentData,
    amount_received:
      hasValue(paymentData.amount_cash) || hasValue(paymentData.amount_transfer)
        ? undefined
        : settlementAmount,
  });
  if (normalizedPayment.amountReceived !== settlementAmount) {
    throw {
      status: 409,
      message: 'El desglose de pago no coincide con el saldo de cancelación anticipada.',
    };
  }
  const cashRatio = settlementAmount > 0 ? normalizedPayment.amountCash / settlementAmount : 0;

  return withTransaction(async (client) => {
    // Un payment por cuota para mantener trazabilidad completa en reportes y auditoría
    // Se crean en PENDING status para requerir aprobación explícita (doble aprobación)
    const paymentIds = [];
    let remainingCash = normalizedPayment.amountCash;
    for (let i = 0; i < pendingInstallments.length; i++) {
      const inst = pendingInstallments[i];
      const instAmount = round2(inst.amount_due - inst.amount_paid);
      const instCash =
        i === pendingInstallments.length - 1
          ? round2(remainingCash)
          : round2(instAmount * cashRatio);
      const instTransfer = round2(instAmount - instCash);
      remainingCash = round2(remainingCash - instCash);
      const paymentResult = await client.query(
        `INSERT INTO payments
           (installment_id, collector_id, amount_received, amount_cash, amount_transfer, payment_method, transfer_reference,
             status, notes, client_request_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', 'Cancelación anticipada', $8)
          RETURNING id`,
        [
          inst.id,
          adminId,
          instAmount,
          instCash,
          instTransfer,
          normalizedPayment.paymentMethod,
          paymentData.transfer_reference || null,
          // #73: la clave va solo en el primer payment (ancla del replay).
          i === 0 ? paymentData.client_request_id || null : null,
        ],
      );
      paymentIds.push(paymentResult.rows[0].id);
    }

    // Store settlement info but keep credit ACTIVE until payments are approved
    // Once all payments are APPROVED, credit will be SETTLED via a separate process
    await client.query(
      `UPDATE credits
       SET settlement_amount = $1, settlement_type = 'EARLY_CANCELLATION',
           updated_at = NOW()
       WHERE id = $2`,
      [settlementAmount, id],
    );

    return {
      credit_id: id,
      settlement_amount: settlementAmount,
      payment_method: normalizedPayment.paymentMethod,
      amount_cash: normalizedPayment.amountCash,
      amount_transfer: normalizedPayment.amountTransfer,
      payment_ids: paymentIds,
      message: 'Cancelación anticipada creada. Los pagos están pendientes de aprobación.',
    };
  });
};

/**
 * Calcula todas las combinaciones activas de cuotas/frecuencia para un monto o producto dado.
 * Omite silenciosamente las combinaciones sin tasa configurada.
 * @param {object} params
 * @param {string}   params.type         - 'LOAN' o 'SALE'.
 * @param {number}   [params.total_amount] - Monto (requerido para LOAN).
 * @param {object[]} [params.products]    - Variantes con cantidad (requerido para SALE).
 * @returns {Promise<object[]>} Array con los resultados de todas las simulaciones válidas.
 */
const simulateAll = async ({ type, total_amount, products }) => {
  if (type === 'LOAN') {
    const options = await irQueries.findActiveInstallmentOptions();
    const results = [];
    for (const [payment_frequency, installments_counts] of Object.entries(options)) {
      for (const installments_count of installments_counts) {
        try {
          const result = await simulate({
            type,
            total_amount,
            installments_count,
            payment_frequency,
          });
          results.push(result);
        } catch {
          // Sin tasa para esta combinación y monto — se omite
        }
      }
    }
    return results;
  }

  // ── SALE ─────────────────────────────────────────────────────
  const variantId = products[0].variant_id;
  const varRes = await pool.query(
    `SELECT pv.product_id, pv.status AS variant_status, p.status AS product_status
     FROM product_variants pv
     JOIN products p ON p.id = pv.product_id
     WHERE pv.id = $1`,
    [variantId],
  );
  if (!varRes.rows[0]) throw { status: 404, message: 'Variante no encontrada.' };
  if (varRes.rows[0].variant_status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'La variante seleccionada no está disponible.',
    };
  if (varRes.rows[0].product_status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'El producto seleccionado no está disponible.',
    };
  const productId = varRes.rows[0].product_id;

  const options = await prQueries.findActiveInstallmentOptionsForProduct(productId);
  const results = [];
  for (const [payment_frequency, installments_counts] of Object.entries(options)) {
    for (const installments_count of installments_counts) {
      try {
        const result = await simulate({
          type,
          products,
          installments_count,
          payment_frequency,
        });
        results.push(result);
      } catch {
        // Sin tasa para esta combinación — se omite
      }
    }
  }
  return results;
};

/**
 * Refinancia un crédito ACTIVE creando un nuevo crédito LOAN que absorbe el saldo pendiente.
 * El crédito original pasa a REFINANCED (deuda trasladada, no cancelada).
 *
 * Flujo atómico dentro de una transacción con FOR UPDATE:
 *   1. Lock del crédito original e installments
 *   2. Validaciones (estado, pagos pendientes, saldo)
 *   3. Crea nuevo crédito LOAN en PENDING_APPROVAL
 *   4. Marca original como REFINANCED
 *   5. Inserta registro en credit_refinancings
 *
 * El nuevo crédito debe ser aprobado normalmente mediante POST /credits/:id/approve.
 *
 * @param {string} creditId - ID del crédito a refinanciar.
 * @param {object} data - Parámetros de la refinanciación.
 * @param {number}  data.installments_count - Cantidad de cuotas del nuevo crédito.
 * @param {string}  data.payment_frequency  - Frecuencia del nuevo crédito.
 * @param {string}  data.reason             - Motivo obligatorio (mín. 5 caracteres).
 * @param {number}  [data.extra_charges]    - Cargos adicionales a sumar al saldo (default 0).
 * @param {string}  [data.notes]            - Notas opcionales para el nuevo crédito.
 * @param {string} adminId - ID del admin que ejecuta la operación.
 * @returns {Promise<object>} Nuevo crédito en PENDING_APPROVAL + info de la operación.
 */
const refinance = async (creditId, data, adminId) => {
  const result = await withTransaction(async (client) => {
    // ── 1. Lock exclusivo: impide doble refinanciación y race conditions ─────
    const credit = await queries.lockCredit(client, creditId);
    if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
    if (credit.status !== 'ACTIVE')
      throw {
        status: 409,
        message: 'Solo se pueden refinanciar créditos en estado ACTIVO.',
      };

    // ── 2. Lock de cuotas + validación de saldo ──────────────────────────────
    const installments = await queries.lockInstallments(client, creditId);

    const pendingInstallments = installments.filter((i) =>
      ['PENDING', 'PARTIAL', 'OVERDUE'].includes(i.status),
    );
    if (!pendingInstallments.length)
      throw {
        status: 409,
        message: 'El crédito no tiene saldo pendiente para refinanciar.',
      };

    const pendingBalance = fromCents(
      pendingInstallments.reduce(
        (sum, i) => sum + (toCents(i.amount_due) - toCents(i.amount_paid)),
        0,
      ),
    );

    // ── 3. Validación de pagos PENDING (cobros sin confirmar) ────────────────
    const hasPending = await queries.hasPendingPayments(client, creditId);
    if (hasPending)
      throw {
        status: 409,
        message:
          'El crédito tiene cobros pendientes de aprobación. Resolvalos antes de refinanciar.',
      };

    // ── 4. Calcular monto total trasladado ───────────────────────────────────
    const extraCharges = parseMoneyInput(data.extra_charges, 'Los cargos adicionales');
    if (extraCharges < 0)
      throw {
        status: 400,
        message: 'Los cargos adicionales no pueden ser negativos.',
      };
    const totalTransferred = round2(pendingBalance + extraCharges);

    // ── 5. Crear nuevo crédito LOAN en PENDING_APPROVAL ──────────────────────
    const newCredit = await queries.createRefinancing(client, {
      customer_id: credit.customer_id,
      created_by: adminId,
      total_amount: totalTransferred,
      installments_count: data.installments_count,
      payment_frequency: data.payment_frequency,
      refinanced_from_credit_id: creditId,
      notes: data.notes || null,
    });

    // ── 6. Marcar crédito original como REFINANCED ───────────────────────────
    await queries.markAsRefinanced(client, creditId, adminId, data.reason);

    // ── 7. Registrar trazabilidad en credit_refinancings ────────────────────
    await queries.createRefinancingRecord(client, {
      original_credit_id: creditId,
      new_credit_id: newCredit.id,
      pending_balance: pendingBalance,
      extra_charges: extraCharges,
      total_transferred: totalTransferred,
      refinancing_type: 'STANDARD',
      reason: data.reason,
      notes: data.notes || null,
      executed_by: adminId,
    });

    return {
      original_credit_id: creditId,
      new_credit: newCredit,
      pending_balance: pendingBalance,
      extra_charges: extraCharges,
      total_transferred: totalTransferred,
      message: 'Refinanciación creada. El nuevo crédito está pendiente de aprobación.',
    };
  });
  await _notifyApprovalRequest(result.new_credit, 'LOAN');
  return result;
};

/**
 * CAMBIO DE PLAN — núcleo de cálculo + validación, compartido por la simulación
 * (Etapa 1) y la ejecución (Etapa 2). No persiste nada.
 *
 * Reglas de negocio (cambio-de-plan.md):
 *  - nuevo_plan = cuotas_pagadas + 1 (determinístico, plan más corto).
 *  - nuevo_total = capital × (1 + tasa_nuevo_plan); nuevo_saldo = nuevo_total − total_pagado.
 *  - La cuota sobreviviente es la (pagadas+1); las posteriores se anulan.
 *  - Si nuevo_saldo ≤ 0, el crédito se cancela (no sobrevive ninguna cuota).
 *  - Si nuevo_saldo < 0, el cliente pagó de más: el excedente (excessAmount) se
 *    informa y la ejecución exige elegir su destino (excess_disposition).
 *  - Aplica a LOAN (tasa de interest_rates) y SALE (tasa de product_rates).
 *  - Simulación y ejecución comparten este núcleo: cancelledInstallments es
 *    exactamente lo que se anula al ejecutar.
 *
 * @param {object} credit - Crédito con type, status, total_amount, down_payment,
 *   installments_count, payment_frequency, interest_rate.
 * @param {object[]} rawInstallments - Cuotas con id, installment_number, status,
 *   amount_due, amount_paid.
 * @returns {Promise<{result: object, plan: object}>} `result` = shape público de la
 *   simulación; `plan` = datos internos para ejecutar/auditar.
 */
const _resolvePlanChange = async (credit, rawInstallments, db = pool) => {
  if (credit.status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'Solo se puede cambiar el plan de un crédito ACTIVO.',
    };

  const installments = (rawInstallments || [])
    .slice()
    .sort((a, b) => a.installment_number - b.installment_number);

  // La cuota sobreviviente es la primera no pagada.
  const firstUnpaidIdx = installments.findIndex((i) => i.status !== 'PAID');
  if (firstUnpaidIdx === -1)
    throw { status: 409, message: 'El crédito no tiene cuotas pendientes.' };

  // Las cuotas pagadas deben ser un prefijo contiguo: no puede haber una PAID
  // después de la sobreviviente (pagos fuera de orden invalidan el modelo).
  const paidAfter = installments.slice(firstUnpaidIdx + 1).some((i) => i.status === 'PAID');
  if (paidAfter)
    throw {
      status: 409,
      message:
        'El crédito tiene cuotas pagadas fuera de orden; no es elegible para cambio de plan.',
    };

  const surviving = installments[firstUnpaidIdx];
  const paidCount = firstUnpaidIdx; // cuotas PAID del prefijo
  const newInstallmentsCount = paidCount + 1; // = surviving.installment_number

  if (newInstallmentsCount >= credit.installments_count)
    throw {
      status: 409,
      message:
        'El cambio de plan requiere un plan más corto que el actual; este crédito no es elegible.',
    };

  const capital = getFinancedAmount(credit.total_amount, credit.down_payment);
  const totalPaid = round2(installments.reduce((sum, i) => sum + parseFloat(i.amount_paid), 0));
  const pendingBefore = round2(
    installments
      .filter((i) => i.status !== 'PAID')
      .reduce((s, i) => s + (parseFloat(i.amount_due) - parseFloat(i.amount_paid)), 0),
  );

  // Tasa del plan destino, según el tipo (misma fuente que simulate/approve).
  let newCoef;
  let originalCoef;
  if (credit.type === 'LOAN') {
    const rateRecord = await irQueries.findActiveRate(
      credit.payment_frequency,
      newInstallmentsCount,
      capital,
    );
    if (!rateRecord)
      throw {
        status: 422,
        message: `No existe una tasa configurada para un plan de ${newInstallmentsCount} cuotas ${credit.payment_frequency}.`,
      };
    newCoef = parseFloat(rateRecord.rate);
    originalCoef = parseFloat(credit.interest_rate || 0);
  } else {
    // SALE: un crédito = un producto. La tasa sale de product_rates del producto.
    const products = await queries.getSaleCreditProducts(credit.id, db);
    if (products.length !== 1)
      throw {
        status: 409,
        message: 'El crédito no tiene exactamente un producto; no es elegible para cambio de plan.',
      };
    const { product_id, historical_rate, product_name } = products[0];
    const rateRecord = await prQueries.findActiveRate(
      product_id,
      credit.payment_frequency,
      newInstallmentsCount,
      db,
    );
    if (!rateRecord)
      throw {
        status: 422,
        message: `No existe una tasa configurada para "${product_name}" con ${newInstallmentsCount} cuotas ${credit.payment_frequency}.`,
      };
    newCoef = parseFloat(rateRecord.rate);
    originalCoef = parseFloat(historical_rate || 0);
  }

  const newCreditTotal = getTotalWithInterest(capital, newCoef); // capital × (1 + coef)
  const newBalance = round2(newCreditTotal - totalPaid);
  const willSettle = newBalance <= 0;

  const cancelledAfter = installments.slice(firstUnpaidIdx + 1);
  // Al ejecutar: si el crédito se cancela (saldo ≤ 0) también se anula la
  // sobreviviente; si no, solo las posteriores.
  const cancelledForExecute = willSettle ? [surviving, ...cancelledAfter] : cancelledAfter;

  const toPct = (coef) => Math.round(parseFloat(coef) * 10000) / 100;

  // Excedente del cliente: lo pagado por encima del total del nuevo plan.
  const excessAmount = newBalance < 0 ? round2(-newBalance) : 0;

  const result = {
    currentPlan: {
      installments: credit.installments_count,
      rate: toPct(originalCoef),
    },
    newPlan: { installments: newInstallmentsCount, rate: toPct(newCoef) },
    totalPaid,
    newCreditTotal,
    newBalance,
    survivingInstallmentId: willSettle ? null : surviving.id,
    cancelledInstallments: cancelledForExecute.map((i) => i.installment_number),
    creditWillBeSettled: willSettle,
    excessAmount,
    requiresExcessDisposition: excessAmount > 0,
  };

  const plan = {
    surviving,
    newBalance,
    willSettle,
    excessAmount,
    cancelledForExecuteIds: cancelledForExecute.map((i) => i.id),
    snapshot: {
      original_installments_count: credit.installments_count,
      original_rate: originalCoef,
      original_total: getTotalWithInterest(capital, originalCoef),
      paid_so_far: totalPaid,
      pending_before: pendingBefore,
      new_installments_count: newInstallmentsCount,
      new_rate: newCoef,
      new_total: newCreditTotal,
      new_balance: newBalance,
    },
  };

  return { result, plan };
};

/**
 * CAMBIO DE PLAN — Etapa 1: SIMULACIÓN (solo lectura, no persiste).
 * @param {string} creditId
 * @returns {Promise<object>} Shape público de la simulación.
 */
const simulatePlanChange = async (creditId) => {
  const credit = await queries.findById(creditId);
  if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
  if (await queries.hasPlanChange(pool, creditId))
    throw {
      status: 409,
      message: 'Este crédito ya tuvo un cambio de plan; solo se permite uno.',
    };
  const { result } = await _resolvePlanChange(credit, credit.installments);
  return result;
};

/**
 * Destinos válidos del sobrepago en un cambio de plan. Solo REFUND (#136): con
 * sobrepago el crédito siempre queda cancelado, así que un saldo a favor no
 * tendría cuotas donde aplicarse. credits.credit_balance queda sin uso (sin migración).
 */
const EXCESS_DISPOSITIONS = ['REFUND'];

/**
 * CAMBIO DE PLAN — Etapa 2: EJECUCIÓN (admin-only, sin doble aprobación).
 *
 * Operación atómica: bloquea crédito + cuotas, revalida (mismo núcleo que la
 * simulación), aplica el recálculo y registra la auditoría. Sin estado PENDING.
 * Definitiva (sin reversión en V1).
 *
 * Sobrepago (saldo recalculado < 0): el crédito se cancela y el excedente se
 * devuelve en efectivo (REFUND, único destino desde #136) desde la caja operativa
 * activa de la jornada (409 NO_ACTIVE_SESSION si no hay).
 * Si hay excedente y excess_disposition falta o es inválido → 422
 * EXCESS_DISPOSITION_REQUIRED.
 *
 * @param {string} creditId
 * @param {{ reason?: string, excess_disposition?: string }} data
 * @param {string} adminId
 * @returns {Promise<object>} Resultado del cambio + id de auditoría.
 */
const changePlan = async (creditId, { reason, excess_disposition } = {}, adminId) => {
  const graceDays = await getGraceDays();

  return withTransaction(async (client) => {
    const credit = await queries.lockCredit(client, creditId);
    if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };

    // Solo se permite UN cambio de plan por crédito. Se verifica bajo el lock
    // del crédito para serializar intentos concurrentes.
    if (await queries.hasPlanChange(client, creditId))
      throw {
        status: 409,
        message: 'Este crédito ya tuvo un cambio de plan; solo se permite uno.',
      };

    // Un cobro sin aprobar invalidaría el cálculo del saldo → bloquear.
    const hasPending = await queries.hasPendingPayments(client, creditId);
    if (hasPending)
      throw {
        status: 409,
        message:
          'El crédito tiene cobros pendientes de aprobación. Resolvelos antes de cambiar el plan.',
      };

    const installments = await queries.lockInstallments(client, creditId);
    const { result, plan } = await _resolvePlanChange(credit, installments, client);

    // El excedente nunca se descarta: el cliente debe elegir su destino.
    if (plan.excessAmount > 0 && !EXCESS_DISPOSITIONS.includes(excess_disposition))
      throw {
        status: 422,
        code: 'EXCESS_DISPOSITION_REQUIRED',
        message: `El cliente pagó $${plan.excessAmount.toFixed(2)} de más. Se devuelve en efectivo desde la caja: indicá excess_disposition: REFUND.`,
      };
    const excessDisposition = plan.excessAmount > 0 ? excess_disposition : null;

    // Devolución: egreso de efectivo imputado a la caja activa de la jornada.
    let refundCashSessionId = null;
    if (excessDisposition === 'REFUND') {
      const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
      const activeSession = await cashSessionsQueries.lockActiveSessionForCurrentJornada(client);
      if (!activeSession)
        throw {
          status: 409,
          code: 'NO_ACTIVE_SESSION',
          message:
            'No hay caja operativa abierta. Abrí una caja para devolver el excedente al cliente.',
        };
      refundCashSessionId = activeSession.id;
    }

    if (plan.willSettle) {
      // Saldo ≤ 0: se anulan todas las pendientes y el crédito queda cancelado.
      await queries.cancelInstallmentsForPlanChange(client, plan.cancelledForExecuteIds);
      // Sin saldo a favor (#136): el excedente, si hay, se devolvió en efectivo.
      await queries.settleCreditByPlanChange(client, creditId, 0);
    } else {
      // Saldo > 0: la sobreviviente toma el nuevo saldo; las futuras se anulan.
      await queries.setSurvivingInstallment(client, plan.surviving.id, plan.newBalance, graceDays);
      await queries.cancelInstallmentsForPlanChange(client, plan.cancelledForExecuteIds);
    }

    // El plan vigente del crédito pasa a ser el nuevo (cuotas + tasa), para que
    // todo lo que lee credits (detalle, label "Cuota X de N" de la planilla,
    // reportes) refleje el cambio. El plan original queda en credit_plan_changes.
    // LOAN: la tasa vive en credits.interest_rate. SALE: interest_rate sigue NULL
    // y la tasa por producto se actualiza en credit_products.
    const newInterestRate = credit.type === 'LOAN' ? plan.snapshot.new_rate : null;
    await queries.updateCreditPlanColumns(
      client,
      creditId,
      plan.snapshot.new_installments_count,
      newInterestRate,
    );
    if (credit.type === 'SALE') {
      await queries.updateSaleCreditProductRate(client, creditId, plan.snapshot.new_rate);
    }

    const record = await queries.createPlanChangeRecord(client, {
      credit_id: creditId,
      ...plan.snapshot,
      surviving_installment_id: plan.willSettle ? null : plan.surviving.id,
      cancelled_installment_ids: plan.cancelledForExecuteIds,
      credit_cancelled: plan.willSettle,
      excess_amount: plan.excessAmount,
      excess_disposition: excessDisposition,
      refund_cash_session_id: refundCashSessionId,
      reason: reason || null,
      executed_by: adminId,
    });

    return {
      ...result,
      excessDisposition,
      plan_change_id: record.id,
      executed_at: record.executed_at,
      message: plan.willSettle
        ? 'Cambio de plan aplicado. El saldo resultó ≤ 0 y el crédito quedó cancelado.'
        : 'Cambio de plan aplicado. Quedó una única cuota viva con el saldo recalculado.',
    };
  });
};

/**
 * CASTIGO DE CRÉDITO (write off) — retira un crédito ACTIVE de la cobranza.
 *
 * Operación atómica admin-only y definitiva (V1): bloquea crédito + cuotas,
 * valida, marca las cuotas abiertas y el crédito como WRITTEN_OFF y registra la
 * auditoría en credit_write_offs. No toca cuotas pagadas, pagos, ni comisiones.
 * El saldo castigado (lo que se deja de cobrar) se preserva en la auditoría.
 *
 * Elegibilidad: crédito ACTIVE con al menos una cuota abierta (cualquier saldo
 * pendiente, incluso parcial). Sin pre-cargas PENDING sin resolver.
 *
 * @param {string} creditId
 * @param {{ reason: string, observations?: string }} data
 * @param {string} adminId
 * @returns {Promise<object>} Resumen del castigo + id de auditoría.
 */
const writeOffCredit = async (creditId, { reason, observations } = {}, adminId) => {
  return withTransaction(async (client) => {
    const credit = await queries.lockCredit(client, creditId);
    if (!credit) throw { status: 404, message: 'Crédito no encontrado.' };
    if (credit.status !== 'ACTIVE')
      throw {
        status: 409,
        message: 'Solo se puede castigar un crédito ACTIVO.',
      };

    // Un cobro sin aprobar dejaría dinero a medio imputar sobre un crédito que
    // se retira de cobranza → resolverlo antes (igual que refinanciación).
    const hasPending = await queries.hasPendingPayments(client, creditId);
    if (hasPending)
      throw {
        status: 409,
        message:
          'El crédito tiene cobros pendientes de aprobación. Resolvelos antes de castigarlo.',
      };

    const installments = await queries.lockInstallments(client, creditId);
    const openInstallments = installments.filter((i) =>
      ['PENDING', 'PARTIAL', 'OVERDUE'].includes(i.status),
    );
    if (!openInstallments.length)
      throw {
        status: 409,
        message: 'El crédito no tiene saldo pendiente para castigar.',
      };

    // Saldo que se deja de cobrar (snapshot para auditoría / cartera castigada).
    const writtenOffBalance = fromCents(
      openInstallments.reduce(
        (sum, i) => sum + (toCents(i.amount_due) - toCents(i.amount_paid)),
        0,
      ),
    );

    await queries.writeOffInstallments(client, creditId);
    await queries.writeOffCredit(client, creditId);

    const record = await queries.createWriteOffRecord(client, {
      credit_id: creditId,
      written_off_balance: writtenOffBalance,
      reason,
      observations: observations || null,
      executed_by: adminId,
    });

    return {
      credit_id: creditId,
      written_off_balance: writtenOffBalance,
      write_off_id: record.id,
      executed_at: record.executed_at,
      message: 'Crédito castigado y retirado de la operatoria de cobranza.',
    };
  });
};

module.exports = {
  getAll,
  getById,
  assertCreditVisible,
  create,
  simulate,
  simulateAll,
  approve,
  getApprovalPreview,
  changeSeller,
  reject,
  earlySettlement,
  refinance,
  simulatePlanChange,
  changePlan,
  writeOffCredit,
};
