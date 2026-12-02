const queries = require('./cashSessions.queries');
const { computeAvailableCash, computeExpectedTransfer } = require('./cashSessions.calculations');
const bdQueries = require('../businessDays/businessDays.queries');
const cashAccountsQueries = require('../cashAccounts/cashAccounts.queries');
const cashAccountsService = require('../cashAccounts/cashAccounts.service');
const paymentsService = require('../payments/payments.service');
const { withTransaction } = require('../../utils/transaction');
const { localDate } = require('../../utils/date');
const pool = require('../../config/db');
const cashRegisterQueries = require('../cashRegister/cashRegister.queries');
const { getActiveJornadaDate } = require('../businessDays/businessDays.service');

const SNAPSHOT_VERSION = 1;

const round2 = (n) => Math.round((n || 0) * 100) / 100;

/**
 * Construye el snapshot inmutable del cierre de una caja. Fuente de verdad de
 * la auditoría: el JSON guardado en closure_snapshot. La versión permite
 * evolucionar el formato sin romper snapshots viejos.
 */
/**
 * Separa los ingresos de la caja en capital nuevo (`manual_incomes`, source
 * MANUAL) y fondeos desde Caja General (`fundings`, #128). La suma de ambos es
 * `collections_manual_incomes_*`, así el esperado no cambia.
 * @param {object} totals - Resultado de computeSessionTotals.
 * @returns {{manual_incomes: {cash:number, transfer:number}, fundings: {cash:number, transfer:number}}}
 */
const splitIncomes = (totals) => {
  const fundingsCash = totals.collections_fundings_cash || 0;
  const fundingsTransfer = totals.collections_fundings_transfer || 0;
  return {
    manual_incomes: {
      cash: round2(totals.collections_manual_incomes_cash - fundingsCash),
      transfer: round2(totals.collections_manual_incomes_transfer - fundingsTransfer),
    },
    fundings: { cash: fundingsCash, transfer: fundingsTransfer },
  };
};

const buildClosureSnapshot = ({ session, totals, drops, declared, capturedBy }) => {
  const opening = { cash: session.opening_amount, transfer: 0 };
  const collections = {
    payments: {
      cash: totals.collections_payments_cash,
      transfer: totals.collections_payments_transfer,
    },
    down_payments: {
      cash: totals.collections_down_payments_cash,
      transfer: totals.collections_down_payments_transfer,
    },
    ...splitIncomes(totals),
  };
  const outflows = {
    expenses: {
      cash: totals.outflows_expenses_cash,
      transfer: totals.outflows_expenses_transfer,
    },
    commissions: {
      cash: totals.outflows_commissions_cash,
      transfer: totals.outflows_commissions_transfer,
    },
    loans: {
      cash: totals.outflows_loans_cash,
      transfer: totals.outflows_loans_transfer,
    },
  };
  const conversions = {
    cash_delta: totals.conversions_cash_delta,
    transfer_delta: totals.conversions_transfer_delta,
  };
  const dropsBlock = {
    cash: totals.drops_cash,
    transfer: totals.drops_transfer,
    items: drops
      .filter((d) => d.status === 'ACTIVE')
      .map((d) => ({
        id: d.id,
        amount: d.amount,
        payment_method: d.payment_method,
        destination: d.destination,
      })),
  };

  const expectedCash = computeAvailableCash(session, totals);
  const expectedTransfer = computeExpectedTransfer(totals);

  return {
    version: SNAPSHOT_VERSION,
    captured_at: new Date().toISOString(),
    captured_by: capturedBy,
    opening,
    collections,
    outflows,
    conversions,
    drops: dropsBlock,
    expected: { cash: expectedCash, transfer: expectedTransfer },
    declared: { cash: declared.cash, transfer: declared.transfer },
    difference: {
      cash: declared.cash - expectedCash,
      transfer: declared.transfer - expectedTransfer,
    },
  };
};

const differenceStatusOf = (n) => {
  if (n > 0) return 'SURPLUS';
  if (n < 0) return 'SHORTAGE';
  return 'EXACT';
};

/**
 * Arma todo lo que persiste un cierre (close) o una reconciliación tardía
 * (reconcile) a partir de lo declarado por método: snapshot, diferencia total
 * y detalle por método (solo CASH y TRANSFER).
 * @param {object} params
 * @param {object} params.session - Caja bloqueada.
 * @param {object} params.totals - Resultado de computeSessionTotals.
 * @param {Array} params.drops - Drops de la caja.
 * @param {Array<{payment_method, declared_amount}>} params.declaredList
 * @param {string} params.capturedBy - Usuario que captura el cierre.
 */
const buildClosureRecords = ({ session, totals, drops, declaredList, capturedBy }) => {
  // Mapeo de declared por método (default 0).
  const declaredByMethod = new Map(
    declaredList.map((d) => [d.payment_method, parseFloat(d.declared_amount)]),
  );
  const cashDeclared = declaredByMethod.get('CASH') || 0;
  const transferDeclared = declaredByMethod.get('TRANSFER') || 0;

  const snapshot = buildClosureSnapshot({
    session: { ...session },
    totals,
    drops,
    declared: { cash: cashDeclared, transfer: transferDeclared },
    capturedBy,
  });

  const totalDifference = snapshot.difference.cash + snapshot.difference.transfer;
  const totalDiffStatus = differenceStatusOf(totalDifference);

  const details = declaredList.map((d) => {
    // La validación solo admite CASH y TRANSFER (#137).
    const expected =
      d.payment_method === 'CASH' ? snapshot.expected.cash : snapshot.expected.transfer;
    const declared = parseFloat(d.declared_amount);
    const diff = declared - expected;
    return {
      payment_method: d.payment_method,
      expected_amount: expected,
      declared_amount: declared,
      difference: diff,
      difference_status: differenceStatusOf(diff),
    };
  });

  return {
    snapshot,
    cashDeclared,
    transferDeclared,
    totalDifference,
    totalDiffStatus,
    details,
  };
};

/**
 * Resuelve la jornada activa (la del día actual + sucursal default); si no
 * existe la crea. Garantiza idempotencia frente a carreras vía la unique
 * constraint (business_date, branch_id).
 */
const resolveOrCreateBusinessDay = async (client, branchId) => {
  const businessDate = localDate();
  const existing = await bdQueries.findByDateAndBranch(businessDate, branchId, client);
  if (existing) return existing;
  try {
    return await bdQueries.create(client, { businessDate, branchId });
  } catch (err) {
    // Race con otra request que creó la jornada en simultáneo → la leo.
    if (err.code === '23505') {
      const again = await bdQueries.findByDateAndBranch(businessDate, branchId, client);
      if (again) return again;
    }
    throw err;
  }
};

// ── Apertura ───────────────────────────────────────────────────────────────

/**
 * V4.6: abre una caja operativa para la jornada.
 *
 * Reglas (V4 — directiva arquitectónica oficial):
 *   1. owner_user_id deja de representar al "dueño del dinero" — pasa a ser
 *      el cajero responsable del turno. El nombre del campo se conserva por
 *      compat de schema; la semántica cambia.
 *   2. Cada jornada tiene una sola caja, siempre — sin importar su status
 *      (OPEN, PENDING_RECONCILIATION o CLOSED). Si ya existe cualquier caja
 *      para el business_day, esta apertura falla con 409
 *      ACTIVE_SESSION_IN_BUSINESS_DAY. No existe reapertura ni multi-turno:
 *      una jornada cerrada (su única caja CLOSED) no vuelve a aceptar
 *      aperturas nuevas.
 *
 * El invariante "una sola caja por jornada, siempre" está endurecido a nivel
 * DB con la migración 037 (índice único total sobre business_day_id, sin
 * filtro de status). El chequeo a nivel service da el mensaje de error
 * legible; la constraint de DB es la defensa final contra carreras.
 *
 * @param {object} data
 * @param {number} data.opening_amount
 * @param {string} [data.owner_user_id]   (cajero del turno)
 * @param {string} [data.branch_id]
 * @param {string} [data.observations]
 * @param {string} [data.shift_label] - En desuso desde la migración 037 (sin
 *   multi-turno): se ignora y no se persiste; la columna se conserva solo por
 *   datos históricos y la API ya no la expone (#138).
 * @param {object} requestingUser
 */
const open = async (data, requestingUser) => {
  const ownerUserId = data.owner_user_id || requestingUser.id;
  const openingAmount = parseFloat(data.opening_amount);
  if (!Number.isFinite(openingAmount) || openingAmount < 0)
    throw { status: 422, message: 'opening_amount debe ser un número >= 0.' };

  return withTransaction(async (client) => {
    // Resuelve sucursal (default HQ).
    let branchId = data.branch_id;
    if (branchId) {
      const branch = await bdQueries.findActiveBranchById(branchId, client);
      if (!branch) throw { status: 404, message: 'Sucursal no encontrada o inactiva.' };
    } else {
      const def = await bdQueries.findDefaultBranch(client);
      if (!def) throw { status: 500, message: 'No hay sucursales configuradas.' };
      branchId = def.id;
    }

    // Resolver o crear la jornada del día.
    const businessDay = await resolveOrCreateBusinessDay(client, branchId);
    if (['CLOSED', 'AUDITED'].includes(businessDay.status))
      throw {
        status: 409,
        message: `La jornada del ${businessDay.business_date} ya está ${businessDay.status}. No se pueden abrir nuevas cajas.`,
      };

    // V4.6: unicidad por jornada, siempre (no solo mientras está OPEN). Cada
    // business_day acepta una sola caja en toda su vida, sin importar su
    // status actual.
    const existingSession = await queries.findAnySessionByBusinessDay(businessDay.id, client);
    if (existingSession) {
      throw {
        status: 409,
        message: `Ya existe una caja para esta jornada (id ${existingSession.id}, status ${existingSession.status}). Cada jornada tiene una sola caja.`,
        code: 'ACTIVE_SESSION_IN_BUSINESS_DAY',
        existing_session_id: existingSession.id,
      };
    }

    try {
      const session = await queries.create(client, {
        businessDayId: businessDay.id,
        ownerUserId,
        openedBy: requestingUser.id,
        openingAmount,
        observations: data.observations,
      });
      return { ...session, business_day: businessDay };
    } catch (err) {
      if (err.code === '23505') {
        // V4.6 (migración 037): índice único total one_session_per_business_day_idx
        // (sin filtro de status) → este error indica que otra request creó
        // la caja de la jornada en simultáneo (race ganada por la otra).
        throw {
          status: 409,
          message: 'Otra caja operativa fue abierta en la jornada en simultáneo. Reintentá.',
          code: 'ACTIVE_SESSION_IN_BUSINESS_DAY',
        };
      }
      throw err;
    }
  });
};

// ── Snapshot vivo (X report) ───────────────────────────────────────────────

const snapshot = async (id) => {
  const session = await queries.findByIdWithDetails(id);
  if (!session) throw { status: 404, message: 'Caja no encontrada.' };

  const totals = await queries.computeSessionTotals(id);
  const opening = { cash: session.opening_amount, transfer: 0 };
  const dropsBlock = {
    cash: totals.drops_cash,
    transfer: totals.drops_transfer,
    items: session.drops
      .filter((d) => d.status === 'ACTIVE')
      .map((d) => ({
        id: d.id,
        amount: d.amount,
        payment_method: d.payment_method,
        destination: d.destination,
      })),
  };
  const expectedCash = computeAvailableCash(session, totals);
  const expectedTransfer = computeExpectedTransfer(totals);

  return {
    session_id: session.id,
    status: session.status,
    owner_user_id: session.owner_user_id,
    opened_at: session.opened_at,
    opening,
    collections: {
      payments: {
        cash: totals.collections_payments_cash,
        transfer: totals.collections_payments_transfer,
      },
      down_payments: {
        cash: totals.collections_down_payments_cash,
        transfer: totals.collections_down_payments_transfer,
      },
      ...splitIncomes(totals),
    },
    outflows: {
      expenses: {
        cash: totals.outflows_expenses_cash,
        transfer: totals.outflows_expenses_transfer,
      },
      commissions: {
        cash: totals.outflows_commissions_cash,
        transfer: totals.outflows_commissions_transfer,
      },
      loans: {
        cash: totals.outflows_loans_cash,
        transfer: totals.outflows_loans_transfer,
      },
    },
    conversions: {
      cash_delta: totals.conversions_cash_delta,
      transfer_delta: totals.conversions_transfer_delta,
    },
    drops: dropsBlock,
    expected: { cash: expectedCash, transfer: expectedTransfer },
  };
};

// ── Auto-fondeo a Caja General ──────────────────────────────────────────────

/**
 * Fondea Caja General con lo declarado al cerrar una caja operativa.
 * Genera UN movimiento `DROP_IN` (split cash/transfer) en la MISMA transacción
 * del cierre/reconciliación, vía `insertMovementWithBalance`.
 *
 * Idempotente: además del índice único `cam_one_drop_in_per_closure_idx`, esta
 * función chequea `findMovementByReference` antes de insertar.
 *
 * No inserta nada si `declared.cash + declared.transfer <= 0`.
 *
 * @param {object} client - cliente de la transacción en curso.
 * @param {object} params
 * @param {object} params.session - la `cash_session` (requiere id, owner_user_id).
 * @param {{cash:number, transfer:number}} params.declared - montos declarados al cierre.
 * @param {string} params.capturedBy - id del usuario que ejecuta el cierre/reconciliación.
 * @returns {Promise<object|null>} el movimiento `DROP_IN` (nuevo o preexistente), o `null` si declared = 0.
 */
const transferDeclaredToGeneralCash = async (client, { session, declared, capturedBy }) => {
  const cash = round2(declared.cash);
  const transfer = round2(declared.transfer);
  const total = round2(cash + transfer);
  if (total <= 0) return null;

  const general = await cashAccountsQueries.findGeneralCashAccount(client);
  if (!general) throw { status: 500, message: 'No hay Caja General configurada.' };

  // Idempotencia a nivel app (defensa adicional al índice único de la migración 036).
  const existing = await cashAccountsQueries.findMovementByReference(
    {
      referenceType: 'CASH_SESSION_CLOSURE',
      referenceId: session.id,
      movementType: 'DROP_IN',
    },
    client,
  );
  if (existing) return existing;

  const owner = await client.query(`SELECT full_name FROM users WHERE id = $1`, [
    session.owner_user_id,
  ]);
  const ownerName = owner.rows[0]?.full_name || null;

  const { movement } = await cashAccountsService.insertMovementWithBalance(client, {
    cashAccountId: general.id,
    movementType: 'DROP_IN',
    direction: 'IN',
    amount: total,
    amountCash: cash,
    amountTransfer: transfer,
    description: `Cierre de caja ${session.id} — declarado CASH ${cash} / TRANSFER ${transfer}`,
    beneficiaryName: ownerName,
    referenceType: 'CASH_SESSION_CLOSURE',
    referenceId: session.id,
    createdBy: capturedBy,
  });
  return movement;
};

/**
 * Rechaza movimientos de dinero sobre una caja cuya jornada ya está CLOSED o
 * AUDITED (#171). Solo queda la conciliación tardía (mark-pending + reconcile).
 * @param {object} client - Cliente de la transacción (sesión ya bloqueada).
 * @param {{business_day_id:string}} session - Caja a validar.
 */
const assertDayAcceptsMovements = async (client, session) => {
  const day = await bdQueries.findById(session.business_day_id, client);
  if (day && ['CLOSED', 'AUDITED'].includes(day.status))
    throw {
      status: 409,
      message: `La jornada de esta caja está ${day.status}: no acepta movimientos. Marcá la caja pendiente y conciliala.`,
      code: 'BUSINESS_DAY_CLOSED',
    };
};

// ── Cierre ──────────────────────────────────────────────────────────────────

/**
 * Cierra una caja OPEN. Requiere `declared` por método de pago (solo CASH y
 * TRANSFER; el que no se reporta se toma como 0).
 *
 * @param {string} id
 * @param {object} data
 * @param {Array<{payment_method, declared_amount, notes?}>} data.declared
 * @param {object} requestingUser
 */
const close = async (id, data, requestingUser) => {
  if (!Array.isArray(data.declared) || data.declared.length === 0)
    throw {
      status: 422,
      message: 'declared debe ser un array con al menos un método de pago.',
    };

  await withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, id);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'OPEN')
      throw {
        status: 409,
        message: `La caja no está OPEN (estado actual: ${session.status}).`,
      };
    await assertDayAcceptsMovements(client, session);

    const totals = await queries.computeSessionTotals(id, client);
    const drops = await queries.findDropsBySession(id);

    const { snapshot, cashDeclared, transferDeclared, totalDifference, totalDiffStatus, details } =
      buildClosureRecords({
        session,
        totals,
        drops,
        declaredList: data.declared,
        capturedBy: requestingUser.id,
      });

    // Persistir cierre + detalles por método.
    const closed = await queries.close(client, id, {
      closedBy: requestingUser.id,
      snapshot,
      totalDifference,
      diffStatus: totalDiffStatus,
    });
    if (!closed)
      throw {
        status: 409,
        message: 'La caja cambió de estado durante el cierre. Reintentá.',
      };

    await queries.insertClosureDetails(client, id, details);

    // Auto-fondeo a Caja General con lo declarado (CASH + TRANSFER), misma tx.
    await transferDeclaredToGeneralCash(client, {
      session,
      declared: { cash: cashDeclared, transfer: transferDeclared },
      capturedBy: requestingUser.id,
    });

    // Si todas las cajas de la jornada terminales → READY_TO_CLOSE automático.
    await bdQueries.maybeTransitionToReadyToClose(client, session.business_day_id);
  });
  return queries.findByIdWithDetails(id);
};

// ── PENDING_RECONCILIATION ─────────────────────────────────────────────────

const markPending = async (id, data, _requestingUser) => {
  const reason = (data.reason || '').trim();
  if (!reason)
    throw {
      status: 422,
      message: 'Tenés que indicar el motivo para marcar la caja PENDING.',
    };

  await withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, id);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'OPEN')
      throw {
        status: 409,
        message: `Solo se pueden marcar PENDING cajas OPEN (estado actual: ${session.status}).`,
      };

    const updated = await queries.markPending(client, id, { reason });
    if (!updated) throw { status: 409, message: 'La caja cambió de estado. Reintentá.' };
  });
  return queries.findByIdWithDetails(id);
};

const reconcile = async (id, data, requestingUser) => {
  if (!Array.isArray(data.declared) || data.declared.length === 0)
    throw {
      status: 422,
      message: 'declared debe ser un array con al menos un método de pago.',
    };

  await withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, id);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'PENDING_RECONCILIATION')
      throw {
        status: 409,
        message: `Solo se reconcilian cajas PENDING_RECONCILIATION (estado actual: ${session.status}).`,
      };

    const totals = await queries.computeSessionTotals(id, client);
    const drops = await queries.findDropsBySession(id);

    const { snapshot, cashDeclared, transferDeclared, totalDifference, totalDiffStatus, details } =
      buildClosureRecords({
        session,
        totals,
        drops,
        declaredList: data.declared,
        capturedBy: requestingUser.id,
      });
    snapshot.late_reconciliation = true;

    const ok = await queries.reconcile(client, id, {
      reconciledBy: requestingUser.id,
      snapshot,
      totalDifference,
      diffStatus: totalDiffStatus,
    });
    if (!ok) throw { status: 409, message: 'La caja cambió de estado. Reintentá.' };
    await queries.insertClosureDetails(client, id, details);

    // Auto-fondeo a Caja General con lo declarado (CASH + TRANSFER), misma tx.
    await transferDeclaredToGeneralCash(client, {
      session,
      declared: { cash: cashDeclared, transfer: transferDeclared },
      capturedBy: requestingUser.id,
    });

    await bdQueries.maybeTransitionToReadyToClose(client, session.business_day_id);
  });
  return queries.findByIdWithDetails(id);
};

// ── Drops ──────────────────────────────────────────────────────────────────

/**
 * Resuelve la cuenta destino del drop. Si el caller no especifica
 * destination_account_id, defaultea a la Caja General. Valida que la cuenta
 * exista y esté activa.
 */
const resolveDropDestinationAccount = async (client, destinationAccountId) => {
  if (destinationAccountId) {
    const acc = await cashAccountsQueries.findById(destinationAccountId, client);
    if (!acc || !acc.is_active)
      throw {
        status: 404,
        message: 'Cuenta destino no encontrada o inactiva.',
      };
    return acc;
  }
  const def = await cashAccountsQueries.findGeneralCashAccount(client);
  if (!def) throw { status: 500, message: 'No hay Caja General configurada.' };
  return def;
};

/**
 * @deprecated El fondeo de Caja General ahora ocurre AUTOMÁTICAMENTE al
 * cerrar/reconciliar una `cash_session` (ver `transferDeclaredToGeneralCash`).
 * Los drops manuales no representan una operación real del negocio: en V4 toda
 * la caja operativa se vuelca a Caja General en el cierre. Se mantiene esta
 * función (y su ruta) por compatibilidad hacia atrás, pero NO debe usarse en
 * flujos nuevos. La eliminación física queda para `feat/cash-system-cleanup`.
 */
const addDrop = async (id, data, requestingUser) => {
  const amount = parseFloat(data.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    throw { status: 422, message: 'amount debe ser un número > 0.' };
  if (!['CASH', 'TRANSFER'].includes(data.payment_method))
    throw { status: 422, message: 'payment_method debe ser CASH o TRANSFER.' };
  // destination (texto libre) es opcional desde Fase 3: si no viene, se deja
  // null. La cuenta destino real va por destination_account_id.
  const destination = (data.destination || '').trim() || null;

  return withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, id);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'OPEN')
      throw {
        status: 409,
        message: `Solo se agregan drops a cajas OPEN (estado actual: ${session.status}).`,
      };
    await assertDayAcceptsMovements(client, session);

    const destinationAccount = await resolveDropDestinationAccount(
      client,
      data.destination_account_id,
    );

    // Fix D: el drop no puede sacar más de lo que la caja tiene en su medio.
    const totals = await queries.computeSessionTotals(session.id, client);
    const available =
      data.payment_method === 'CASH'
        ? computeAvailableCash(session, totals)
        : computeExpectedTransfer(totals);
    if (amount > available)
      throw {
        status: 409,
        message: `El monto supera el saldo disponible en ${data.payment_method === 'CASH' ? 'efectivo' : 'transferencia'} de la caja (${available.toFixed(2)}).`,
        code: data.payment_method === 'CASH' ? 'INSUFFICIENT_CASH' : 'INSUFFICIENT_TRANSFER',
      };

    const drop = await queries.createDrop(client, id, {
      amount,
      paymentMethod: data.payment_method,
      destination,
      destinationAccountId: destinationAccount.id,
      reason: data.reason,
      receiptReference: data.receipt_reference,
      performedBy: requestingUser.id,
    });

    // Generar el DROP_IN automático en la cuenta destino, misma transacción.
    // beneficiary_name = owner de la sesión (para trazabilidad por beneficiario).
    const ownerName = await queries.findUserFullName(client, session.owner_user_id);

    await cashAccountsService.insertMovementWithBalance(client, {
      cashAccountId: destinationAccount.id,
      movementType: 'DROP_IN',
      direction: 'IN',
      amount,
      amountCash: data.payment_method === 'CASH' ? amount : 0,
      amountTransfer: data.payment_method === 'TRANSFER' ? amount : 0,
      description: `Drop ${data.payment_method} de caja ${id}`,
      beneficiaryName: ownerName,
      referenceType: 'CASH_SESSION_DROP',
      referenceId: drop.id,
      createdBy: requestingUser.id,
    });

    return drop;
  });
};

/**
 * Registra una entrada manual de dinero en una caja operativa OPEN.
 * No crea créditos ni operaciones comerciales: solo movimiento de caja.
 */
const addManualIncome = async (id, data, requestingUser) => {
  const hasSplit = data.amount_cash !== undefined || data.amount_transfer !== undefined;
  const normalizedPayment = paymentsService._normalizePaymentAmounts({
    amount_cash: data.amount_cash,
    amount_transfer: data.amount_transfer,
    amount_received: hasSplit ? undefined : data.amount,
    payment_method: data.payment_method,
  });
  if (!Number.isFinite(normalizedPayment.amountReceived) || normalizedPayment.amountReceived <= 0)
    throw {
      status: 422,
      message: 'El monto del ingreso debe ser un número > 0.',
    };
  const description = (data.description || '').trim();
  if (!description) throw { status: 422, message: 'description es obligatoria.' };

  return withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, id);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'OPEN')
      throw {
        status: 409,
        message: `Solo se registran ingresos en cajas OPEN (estado actual: ${session.status}).`,
      };
    await assertDayAcceptsMovements(client, session);

    return queries.createManualIncome(client, id, {
      amount: normalizedPayment.amountReceived,
      amountCash: normalizedPayment.amountCash,
      amountTransfer: normalizedPayment.amountTransfer,
      paymentMethod: normalizedPayment.paymentMethod,
      description,
      receiptReference: data.receipt_reference,
      createdBy: requestingUser.id,
    });
  });
};

const FUNDING_INSUFFICIENT_CODE = { CASH: 'INSUFFICIENT_CASH', TRANSFER: 'INSUFFICIENT_TRANSFER' };

/**
 * Fondea una caja OPEN con plata de Caja General (#128). En una transacción:
 * registra el ingreso en la sesión (source GENERAL_CASH) y el egreso
 * SESSION_FUNDING en Caja General, en el medio elegido. No es capital nuevo:
 * lo que vuelve al cierre como DROP_IN compensa este egreso.
 *
 * Idempotente por `client_request_id`: un reintento devuelve el fondeo ya
 * registrado sin debitar de nuevo (`replayed: true`).
 *
 * @param {string} id - Caja operativa a fondear.
 * @param {{amount:number, payment_method:'CASH'|'TRANSFER', notes?:string, client_request_id?:string}} data
 * @param {object} requestingUser
 * @returns {Promise<{income: object, replayed: boolean}>}
 */
const addFunding = async (id, data, requestingUser) => {
  // amount y payment_method ya vienen validados por express-validator.
  const amount = round2(parseFloat(data.amount));
  const method = data.payment_method;
  const notes = (data.notes || '').trim();
  const clientRequestId = data.client_request_id || null;

  /**
   * Busca un fondeo previo con la misma clave. Compara contra el id de la
   * caja normalizado (Postgres devuelve los UUID en minúsculas).
   * @param {object} db - Cliente o pool.
   * @param {string} sessionId - Id de la caja.
   */
  const findReplay = async (db, sessionId) => {
    if (!clientRequestId) return null;
    const existing = await queries.findManualIncomeByClientRequestId(db, clientRequestId);
    if (!existing) return null;
    if (
      existing.cash_session_id !== String(sessionId).toLowerCase() ||
      existing.source !== 'GENERAL_CASH'
    )
      throw {
        status: 409,
        message: 'client_request_id ya se usó para otra operación.',
        code: 'CLIENT_REQUEST_ID_REUSED',
      };
    // Misma clave con otro monto o medio: no se devuelve el fondeo viejo en silencio.
    if (round2(existing.amount) !== amount || existing.payment_method !== method)
      throw {
        status: 409,
        message: 'client_request_id ya se usó con otro monto o medio de pago.',
        code: 'CLIENT_REQUEST_ID_MISMATCH',
      };
    return { income: existing, replayed: true };
  };

  try {
    return await withTransaction(async (client) => {
      // Mismo orden de locks que el cierre (sesión → cuenta): sin deadlocks.
      const session = await queries.lockAndGetById(client, id);
      if (!session) throw { status: 404, message: 'Caja no encontrada.' };

      const replay = await findReplay(client, session.id);
      if (replay) return replay;

      if (session.status !== 'OPEN')
        throw {
          status: 409,
          message: `Solo se fondean cajas OPEN (estado actual: ${session.status}).`,
        };
      // #195: una jornada CLOSED/AUDITED no acepta movimientos (#171), tampoco
      // un fondeo que saca plata de Caja General.
      await assertDayAcceptsMovements(client, session);

      const general = await cashAccountsQueries.findGeneralCashAccount(client);
      if (!general)
        throw {
          status: 409,
          message: 'No existe una Caja General activa.',
          code: 'NO_GENERAL_CASH_ACCOUNT',
        };

      const { amountCash, amountTransfer } = cashAccountsService.splitByMethod(method, amount);
      const income = await queries.createManualIncome(client, session.id, {
        amount,
        amountCash,
        amountTransfer,
        paymentMethod: method,
        description: notes ? `Fondeo desde Caja General · ${notes}` : 'Fondeo desde Caja General',
        createdBy: requestingUser.id,
        source: 'GENERAL_CASH',
        clientRequestId,
      });

      // insertMovementWithBalance bloquea la cuenta y valida el saldo total y el
      // del medio bajo ese mismo lock (#195: antes se bloqueaba dos veces). Si no
      // alcanza, la transacción revierte también el ingreso de arriba. Se responde
      // con el código que usa la caja del día (INSUFFICIENT_CASH / _TRANSFER).
      const ownerName = await queries.findUserFullName(client, session.owner_user_id);
      try {
        await cashAccountsService.insertMovementWithBalance(client, {
          cashAccountId: general.id,
          movementType: 'SESSION_FUNDING',
          direction: 'OUT',
          amount,
          amountCash,
          amountTransfer,
          description: `Fondeo de caja ${session.id}${notes ? ` · ${notes}` : ''}`,
          beneficiaryName: ownerName,
          referenceType: 'CASH_SESSION_FUNDING',
          referenceId: income.id,
          createdBy: requestingUser.id,
        });
      } catch (e) {
        if (e && ['INSUFFICIENT_METHOD_BALANCE', 'INSUFFICIENT_BALANCE'].includes(e.code))
          throw {
            ...e,
            message: `Caja General: ${e.message}`,
            code: FUNDING_INSUFFICIENT_CODE[method],
          };
        throw e;
      }

      return { income, replayed: false };
    });
  } catch (err) {
    // Dos reintentos simultáneos sobre cajas distintas: el índice único gana.
    if (err && err.code === '23505' && err.constraint === 'ux_csmi_client_request') {
      const replay = await findReplay(pool, id);
      if (replay) return replay;
    }
    throw err;
  }
};

/**
 * @deprecated Contraparte de `addDrop` (también `@deprecated`). Con el
 * auto-fondeo al cierre, los drops manuales no existen en el negocio real, por
 * lo que tampoco hace falta revertirlos en flujos nuevos. Se mantiene como
 * ÚNICO mecanismo para corregir drops históricos backfilleados (migración 025,
 * `reference_type='CASH_SESSION_DROP'`). NO usar para nada relacionado al
 * cierre/reconciliación (esos movimientos usan `reference_type='CASH_SESSION_CLOSURE'`
 * y no tienen flujo de reversa — ver design de
 * `sdd/auto-drop-on-cash-session-close`).
 */
const reverseDrop = async (sessionId, dropId, data, requestingUser) => {
  const reason = (data.reason || '').trim();
  if (!reason)
    throw {
      status: 422,
      message: 'reason es obligatorio para revertir un drop.',
    };

  return withTransaction(async (client) => {
    const session = await queries.lockAndGetById(client, sessionId);
    if (!session) throw { status: 404, message: 'Caja no encontrada.' };
    if (session.status !== 'OPEN')
      throw { status: 409, message: 'Solo se revierten drops de cajas OPEN.' };
    await assertDayAcceptsMovements(client, session);

    const drop = await queries.findDropById(dropId, client);
    if (!drop || drop.cash_session_id !== sessionId)
      throw { status: 404, message: 'Drop no encontrado en esta caja.' };
    if (drop.status !== 'ACTIVE')
      throw {
        status: 409,
        message: `Solo se revierten drops ACTIVE (estado actual: ${drop.status}).`,
      };

    // 1) Marcar el drop como REVERSED.
    const reversed = await queries.reverseDrop(client, dropId, {
      reversedBy: requestingUser.id,
      reason,
    });
    if (!reversed) throw { status: 409, message: 'El drop cambió de estado. Reintentá.' };

    // 2) Compensar en la cuenta destino con un ADJUSTMENT OUT por el mismo monto.
    //    Apunta polimórficamente al DROP_IN original. Puede fallar 409
    //    INSUFFICIENT_BALANCE — en ese caso toda la tx (incluido el step 1)
    //    revierte y el drop queda intacto.
    const originalDropIn = await cashAccountsQueries.findMovementByReference(
      {
        referenceType: 'CASH_SESSION_DROP',
        referenceId: dropId,
        movementType: 'DROP_IN',
      },
      client,
    );
    if (!originalDropIn) {
      // Caso de drop legacy backfilleado sin DROP_IN: no se puede compensar.
      // Lanzamos 500 con mensaje claro — debería investigarse manualmente.
      throw {
        status: 500,
        message: 'No se encontró el DROP_IN asociado al drop. Investigar manualmente.',
      };
    }

    await cashAccountsService.insertMovementWithBalance(client, {
      cashAccountId: originalDropIn.cash_account_id,
      movementType: 'ADJUSTMENT',
      direction: 'OUT',
      amount: drop.amount,
      // El reverso sale del mismo medio con que entró el drop (#93).
      ...cashAccountsService.splitByMethod(drop.payment_method, drop.amount),
      description: `Reverso de drop ${dropId} — ${reason}`,
      beneficiaryName: originalDropIn.beneficiary_name,
      referenceType: 'CASH_ACCOUNT_MOVEMENT',
      referenceId: originalDropIn.id,
      createdBy: requestingUser.id,
    });

    return queries.findDropById(dropId, client);
  });
};

// ── Listados / detalle ────────────────────────────────────────────────────

/**
 * V4: devuelve la caja operativa activa de la jornada actual (sucursal default).
 *
 * Reemplaza el concepto viejo "mi caja" (que en V4 ya no existe — los cobradores
 * no tienen caja, y la caja es de la jornada no del usuario). El parámetro
 * `_ownerUserId` se acepta por compat con callers viejos del controller pero
 * se ignora: la caja activa es única por jornada.
 *
 * Devuelve null si no hay caja activa (jornada cerrada o sin abrir todavía).
 */
const getActive = async (/* _ownerUserId */) => {
  const branch = await bdQueries.findDefaultBranch();
  if (!branch) return null;
  const businessDay = await bdQueries.findActiveBusinessDay(branch.id);
  if (!businessDay) return null;
  return queries.findActiveSessionByBusinessDay(businessDay.id);
};

const getById = async (id) => {
  const s = await queries.findByIdWithDetails(id);
  if (!s) throw { status: 404, message: 'Caja no encontrada.' };
  return s;
};
const getAll = async (filters) => queries.findAll(filters);

/**
 * Obtiene los movimientos normalizados de una caja operativa.
 * @param {string} cashSessionId - ID de cash_sessions.
 * @returns {Promise<object[]>} Movimientos unificados de la sesión.
 */
const getSessionMovements = async (cashSessionId) =>
  queries.findMovementsBySessionId(cashSessionId);

/**
 * Registra una conversión interna entre efectivo y transferencia para la jornada activa.
 * @param {object} data - Datos de conversión enviados por el cliente.
 * @param {string} adminId - Usuario ADMIN que ejecuta la conversión.
 * @returns {Promise<object>} Conversión creada.
 */
const createConversion = async (data, adminId) => {
  // #119: la conversión se imputa a la jornada activa; se ignora register_date
  // para no guardar una fecha distinta de la caja a la que se asocia.
  const registerDate = await getActiveJornadaDate();

  const amount = parseFloat(data.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    throw {
      status: 422,
      message: 'El monto de conversión debe ser mayor a 0.',
    };

  const sourceMethod = data.source_method;
  const targetMethod = sourceMethod === 'CASH' ? 'TRANSFER' : 'CASH';
  const criteria = data.criteria;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let cashSessionId = null;
    if (criteria === 'COMPANY') {
      // COMPANY: la conversión es plata de Caja General, no de la caja activa.
      // current_balance es un pool único (no separa efectivo/transferencia),
      // así que una conversión CASH<->TRANSFER tiene delta neto 0 sobre él —
      // no se inserta movimiento en cash_account_movements, solo se valida
      // que el monto no supere el saldo disponible.
      const account = await cashAccountsQueries.findGeneralCashAccount(client);
      if (!account) {
        await client.query('ROLLBACK');
        throw {
          status: 409,
          message: 'No existe una Caja General activa.',
          code: 'NO_GENERAL_CASH_ACCOUNT',
        };
      }
      if (amount > account.current_balance) {
        await client.query('ROLLBACK');
        throw {
          status: 409,
          message: `Saldo insuficiente en Caja General. Saldo actual: ${account.current_balance}. Monto requerido: ${amount}.`,
          code: 'INSUFFICIENT_BALANCE',
        };
      }
      // Valida también el saldo del medio de origen (#93), bajo el mismo lock de la cuenta.
      try {
        await cashAccountsService.assertMethodAvailable(client, account.id, sourceMethod, amount);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    } else {
      // DAILY: V4.3, la conversión se imputa a la caja activa de la jornada.
      // El chequeo de caja legacy cerrada solo aplica a esta rama — COMPANY
      // no depende de la jornada en absoluto (mismo patrón que expenses.service.create).
      // Se mantiene mientras POST /cash-register/close (legacy) siga escribiendo
      // cash_registers: un cierre legacy de la fecha bloquea conversiones DAILY.
      const existing = await cashRegisterQueries.findByDate(registerDate);
      if (existing) {
        await client.query('ROLLBACK');
        throw {
          status: 409,
          message: `La caja del ${registerDate} ya está cerrada. No se pueden registrar conversiones.`,
        };
      }

      const activeSession = await queries.lockActiveSessionForCurrentJornada(client);
      if (!activeSession) {
        await client.query('ROLLBACK');
        throw {
          status: 409,
          message: 'No hay caja operativa abierta. Abrí una caja para registrar conversiones.',
          code: 'NO_ACTIVE_SESSION',
        };
      }
      cashSessionId = activeSession.id;

      // #117: el medio de origen tiene que tener saldo suficiente en la caja.
      const totals = await queries.computeSessionTotals(activeSession.id, client);
      const available =
        sourceMethod === 'CASH'
          ? computeAvailableCash(activeSession, totals)
          : computeExpectedTransfer(totals);
      if (amount > available) {
        await client.query('ROLLBACK');
        throw {
          status: 409,
          message: `El monto supera el saldo disponible en ${sourceMethod === 'CASH' ? 'efectivo' : 'transferencia'} de la caja (${available.toFixed(2)}).`,
          code: sourceMethod === 'CASH' ? 'INSUFFICIENT_CASH' : 'INSUFFICIENT_TRANSFER',
        };
      }
    }

    const conversion = await queries.createConversion(client, {
      registerDate,
      criteria,
      sourceMethod,
      targetMethod,
      amount,
      notes: data.notes,
      cashSessionId,
      createdBy: adminId,
    });
    await client.query('COMMIT');
    return conversion;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

module.exports = {
  open,
  close,
  snapshot,
  markPending,
  reconcile,
  addDrop,
  reverseDrop,
  addManualIncome,
  addFunding,
  getActive,
  getById,
  getAll,
  getSessionMovements,
  createConversion,
  computeAvailableCash,
  // exportado para tests unitarios (cashSessions.service.test.js)
  transferDeclaredToGeneralCash,
};
