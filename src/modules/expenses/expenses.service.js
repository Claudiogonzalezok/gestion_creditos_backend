const queries = require('./expenses.queries');
const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
const {
  computeAvailableCash,
  computeExpectedTransfer,
} = require('../cashSessions/cashSessions.calculations');
const cashAccountsQueries = require('../cashAccounts/cashAccounts.queries');
const cashAccountsService = require('../cashAccounts/cashAccounts.service');
const { getActiveJornadaDate } = require('../businessDays/businessDays.service');
const { round2 } = require('../../utils/money');

const getAll = async ({ dateFrom, dateTo, categoryId, page, limit } = {}) => {
  return queries.findAll({ dateFrom, dateTo, categoryId, page, limit });
};

const getById = async (id) => {
  const expense = await queries.findById(id);
  if (!expense) throw { status: 404, message: 'Gasto no encontrado.' };
  return expense;
};

/**
 * Arma el payload de expenses.queries.create a partir del body. Compartido por
 * los gastos COMPANY (Caja General) y DAILY (caja operativa).
 * @param {object} data - Body validado.
 * @param {{createdBy:string, registerDate:string, cashSessionId:string|null, source:string}} context
 * @returns {object}
 */
const buildExpensePayload = (data, { createdBy, registerDate, cashSessionId, source }) => ({
  amount: parseFloat(data.amount),
  description: data.description,
  expenseDate: data.expense_date,
  paymentMethod: data.payment_method,
  transferReference: data.transfer_reference || null,
  categoryId: data.category_id || null,
  createdBy,
  registerDate,
  cashSessionId,
  source,
});

/**
 * Valida que la caja operativa tenga saldo suficiente en el medio del gasto.
 * Compartido por create y update (fix B): al editar, el monto actual del
 * propio gasto vuelve a contar como disponible si conserva el mismo medio.
 * @param {object} client - client transaccional
 * @param {object} session - caja bloqueada (incluye opening_amount)
 * @param {{ paymentMethod: string, amount: number, ownAmount?: number }} params
 *   ownAmount: monto ya imputado por el gasto en ese mismo medio (default 0).
 * @throws {{status:409, code:"INSUFFICIENT_CASH"|"INSUFFICIENT_TRANSFER"}}
 */
const assertSessionFunds = async (client, session, { paymentMethod, amount, ownAmount = 0 }) => {
  if (paymentMethod !== 'CASH' && paymentMethod !== 'TRANSFER') return;
  const totals = await cashSessionsQueries.computeSessionTotals(session.id, client);

  if (paymentMethod === 'TRANSFER') {
    const availableTransfer = computeExpectedTransfer(totals) + ownAmount;
    if (amount > availableTransfer) {
      throw {
        status: 409,
        message: `El monto supera el saldo en transferencia de la caja (${availableTransfer.toFixed(2)}).`,
        code: 'INSUFFICIENT_TRANSFER',
      };
    }
    return;
  }

  const availableCash = computeAvailableCash(session, totals) + ownAmount;
  if (amount > availableCash) {
    throw {
      status: 409,
      message: `El monto supera el efectivo disponible en caja ($${availableCash.toFixed(2)}).`,
      code: 'INSUFFICIENT_CASH',
    };
  }
};

const create = async (data, requestingUser) => {
  if (data.category_id) {
    const category = await queries.findActiveCategoryById(data.category_id);
    if (!category)
      throw {
        status: 422,
        message: 'La categoría seleccionada no existe o está inactiva.',
      };
  }

  const source = data.source || 'DAILY';
  const registerDate = await getActiveJornadaDate();
  // #119: la fecha del gasto puede ser la de la jornada o el día calendario
  // actual (gasto post medianoche, CA-05); fuera de ese rango se rechaza.
  const { localDate } = require('../../utils/date');
  const expenseDate = data.expense_date ? String(data.expense_date).slice(0, 10) : null;
  if (expenseDate && (expenseDate < registerDate || expenseDate > localDate()))
    throw {
      status: 400,
      message: `La fecha del gasto debe estar entre la jornada (${registerDate}) y hoy.`,
      code: 'INVALID_EXPENSE_DATE',
    };

  const { withTransaction } = require('../../utils/transaction');
  return withTransaction(async (client) => {
    // Issue #48: serializa en la base los envíos idénticos concurrentes del
    // mismo usuario; sin este lock dos transacciones ven "sin duplicado" y
    // ambas insertan. Se libera al terminar la transacción.
    // #186: la clave usa el monto redondeado a centavos, igual que lo guarda
    // la columna NUMERIC(12,2); con el valor crudo, un monto con ruido de
    // flotante (11.120000000000001) no chocaba contra el ya guardado (11.12).
    const guardAmount = round2(data.amount);
    await queries.lockDuplicateGuard(
      {
        amount: guardAmount,
        categoryId: data.category_id || null,
        expenseDate: data.expense_date,
        createdBy: requestingUser.id,
      },
      client,
    );
    const duplicate = await queries.findRecentDuplicate(
      {
        amount: guardAmount,
        categoryId: data.category_id || null,
        expenseDate: data.expense_date,
        createdBy: requestingUser.id,
      },
      client,
    );
    if (duplicate)
      throw {
        status: 409,
        message:
          'Ya existe un gasto idéntico registrado en los últimos 30 segundos. Verificá antes de reintentar.',
      };

    // COMPANY: el gasto sale de Caja General, sin pasar por la caja operativa.
    // insertMovementWithBalance valida current_balance >= 0 (409 INSUFFICIENT_BALANCE).
    if (source === 'COMPANY') {
      const account = await cashAccountsQueries.findGeneralCashAccount(client);
      if (!account)
        throw {
          status: 409,
          message: 'No existe una Caja General activa.',
          code: 'NO_GENERAL_CASH_ACCOUNT',
        };

      const expense = await queries.create(
        buildExpensePayload(data, {
          createdBy: requestingUser.id,
          registerDate,
          cashSessionId: null,
          source,
        }),
        client,
      );

      await cashAccountsService.insertMovementWithBalance(client, {
        cashAccountId: account.id,
        movementType: 'EXPENSE',
        direction: 'OUT',
        amount: parseFloat(data.amount),
        // Sale del medio declarado en el gasto (#93).
        ...cashAccountsService.splitByMethod(data.payment_method, parseFloat(data.amount)),
        description: data.description,
        referenceType: 'EXPENSE',
        referenceId: expense.id,
        createdBy: requestingUser.id,
      });

      return expense;
    }

    // DAILY (default): V4.3, imputar a la caja activa de la jornada.
    const activeSession = await cashSessionsQueries.lockActiveSessionForCurrentJornada(client);
    if (!activeSession)
      throw {
        status: 409,
        message: 'No hay caja operativa abierta. Abrí una caja para registrar gastos.',
        code: 'NO_ACTIVE_SESSION',
      };

    await assertSessionFunds(client, activeSession, {
      paymentMethod: data.payment_method,
      amount: parseFloat(data.amount),
    });

    return queries.create(
      buildExpensePayload(data, {
        createdBy: requestingUser.id,
        registerDate,
        cashSessionId: activeSession.id,
        source,
      }),
      client,
    );
  });
};

/**
 * IMP-7: un gasto queda inmutable cuando su caja contable (cash_session) está
 * CLOSED — fuente de verdad post-Fase 2/3. El check por jornada cerrada
 * (business_days, antes cash_registers, #150) aplica SOLO a gastos DAILY
 * pre-Fase 2 sin cash_session_id:
 * un gasto COMPANY nunca pasó por la caja operativa (sale de Caja General), y
 * un gasto con cash_session_id ya queda cubierto por el estado de su sesión.
 */
const assertExpenseMutable = async (expense) => {
  if (expense.status === 'CANCELLED')
    throw { status: 409, message: 'El gasto está anulado.', code: 'EXPENSE_CANCELLED' };
  if (expense.cash_session_id && expense.cash_session_status === 'CLOSED')
    throw {
      status: 409,
      message: 'No se puede modificar un gasto cuya caja ya fue cerrada.',
    };
  // #171: la caja puede seguir PENDING_RECONCILIATION tras un cierre forzado,
  // pero su jornada CLOSED/AUDITED ya no acepta movimientos de dinero.
  if (expense.cash_session_id && ['CLOSED', 'AUDITED'].includes(expense.business_day_status))
    throw {
      status: 409,
      message: `La jornada de la caja de este gasto está ${expense.business_day_status}: no se puede modificar.`,
      code: 'BUSINESS_DAY_CLOSED',
    };
  if (expense.cash_session_id || expense.source === 'COMPANY') return;
  const closedLegacy = await queries.isBusinessDayClosed(
    expense.expense_date || expense.created_at,
  );
  if (closedLegacy)
    throw {
      status: 409,
      message: 'No se puede modificar un gasto que ya fue incluido en un cierre de caja.',
    };
};

/**
 * #179 / #193: bloquea la caja del gasto (el mismo lock que el cierre toma
 * primero; la jornada no se bloquea acá) y revalida con datos frescos. Sin el lock, un cierre concurrente
 * podía declarar el arqueo mientras se editaba o anulaba el gasto. Con el
 * arqueo ya declarado (PENDING_RECONCILIATION) el gasto no se toca: cambiaría
 * el esperado por detrás de lo que se declaró.
 * @param {object} client - client transaccional
 * @param {object} expense - gasto ya bloqueado con findById(..., { forUpdate: true })
 * @param {string} action - verbo para el mensaje ('modificar' | 'anular')
 * @returns {Promise<{ expense: object, session: object|null }>} gasto fresco y su caja bloqueada (null si no tiene).
 */
const lockSessionAndRecheck = async (client, expense, action) => {
  if (!expense.cash_session_id) return { expense, session: null };
  const session = await cashSessionsQueries.lockAndGetById(client, expense.cash_session_id);
  const fresh = await queries.findById(expense.id, client);
  await assertExpenseMutable(fresh);
  if (fresh.cash_session_status === 'PENDING_RECONCILIATION')
    throw {
      status: 409,
      message: `La caja de este gasto ya tiene el arqueo declarado: no se puede ${action}.`,
      code: 'CASH_SESSION_NOT_OPEN',
    };
  return { expense: fresh, session };
};

/**
 * Issue #50 + fix A: compensa en la Caja General la diferencia POR MEDIO entre
 * lo que el gasto COMPANY tenía registrado y lo que pasa a tener, con
 * movimientos ADJUSTMENT. Si cambia el medio, devuelve (IN) el medio viejo y
 * descuenta (OUT) el nuevo; primero los IN para no rechazar un egreso que el
 * propio reintegro cubre. insertMovementWithBalance bloquea la cuenta y
 * rechaza saldo negativo (409).
 * @param {object} client - client transaccional
 * @param {{ expense: object, newAmount: number, newMethod?: string, description: string, userId: string }} params
 *   expense: gasto original bloqueado; newAmount: monto final (0 al eliminar);
 *   newMethod: medio final (default: el del gasto original).
 */
const adjustCompanyLedger = async (
  client,
  { expense, newAmount, newMethod, description, userId },
) => {
  if (expense.source !== 'COMPANY') return;

  const oldSplit = cashAccountsService.splitByMethod(
    expense.payment_method,
    Number(expense.amount),
  );
  const newSplit = cashAccountsService.splitByMethod(
    newMethod || expense.payment_method,
    newAmount,
  );
  // delta > 0: sale más dinero de ese medio (OUT); delta < 0: vuelve (IN).
  const deltas = {
    amountCash: Number((newSplit.amountCash - oldSplit.amountCash).toFixed(2)),
    amountTransfer: Number((newSplit.amountTransfer - oldSplit.amountTransfer).toFixed(2)),
  };

  const legs = ['IN', 'OUT']
    .map((direction) => {
      const pick = (d) => ((direction === 'OUT' ? d > 0 : d < 0) ? Math.abs(d) : 0);
      const amountCash = pick(deltas.amountCash);
      const amountTransfer = pick(deltas.amountTransfer);
      return {
        direction,
        amountCash,
        amountTransfer,
        amount: Number((amountCash + amountTransfer).toFixed(2)),
      };
    })
    .filter((leg) => leg.amount > 0);
  if (legs.length === 0) return;

  const accountId =
    (await queries.findCompanyExpenseAccountId(expense.id, client)) ||
    (await cashAccountsQueries.findGeneralCashAccount(client))?.id;
  if (!accountId)
    throw {
      status: 409,
      message: 'No existe una Caja General activa.',
      code: 'NO_GENERAL_CASH_ACCOUNT',
    };

  for (const leg of legs) {
    await cashAccountsService.insertMovementWithBalance(client, {
      cashAccountId: accountId,
      movementType: 'ADJUSTMENT',
      ...leg,
      description,
      referenceType: 'EXPENSE',
      referenceId: expense.id,
      createdBy: userId,
    });
  }
};

/**
 * Actualiza un gasto validando que no pertenezca a una caja ya cerrada.
 * Si es COMPANY, ajusta el saldo de la Caja General en la misma transacción.
 * @param {string} id
 * @param {{ amount: number|string, description: string, expense_date?: string, payment_method: 'CASH'|'TRANSFER', transfer_reference?: string|null, category_id?: string|null }} data
 * @param {{ id: string }} requestingUser
 * @returns {Promise<object>}
 */
const update = async (id, data, requestingUser) => {
  if (data.category_id) {
    const category = await queries.findActiveCategoryById(data.category_id);
    if (!category)
      throw {
        status: 422,
        message: 'La categoría seleccionada no existe o está inactiva.',
      };
  }

  const { withTransaction } = require('../../utils/transaction');
  return withTransaction(async (client) => {
    const found = await queries.findById(id, client, { forUpdate: true });
    if (!found) throw { status: 404, message: 'Gasto no encontrado.' };

    await assertExpenseMutable(found);
    const { expense, session } = await lockSessionAndRecheck(client, found, 'modificar');

    const amount = parseFloat(data.amount);

    // Fix B: un gasto DAILY editado revalida el saldo de su caja.
    if (expense.source !== 'COMPANY' && session) {
      await assertSessionFunds(client, session, {
        paymentMethod: data.payment_method,
        amount,
        ownAmount: expense.payment_method === data.payment_method ? Number(expense.amount) : 0,
      });
    }

    await adjustCompanyLedger(client, {
      expense,
      newAmount: amount,
      newMethod: data.payment_method,
      description: `Ajuste por edición de gasto: ${data.description}`,
      userId: requestingUser.id,
    });

    return queries.update(
      {
        id,
        amount,
        description: data.description,
        expenseDate: data.expense_date,
        paymentMethod: data.payment_method,
        transferReference: data.transfer_reference || null,
        categoryId: data.category_id || null,
      },
      client,
    );
  });
};

/**
 * Anula un gasto (baja lógica, #172): la fila queda con status CANCELLED, quién,
 * cuándo y el motivo. Si es COMPANY, devuelve su monto a la Caja General en la
 * misma transacción; el ADJUSTMENT sigue apuntando a un gasto que existe.
 * @param {string} id
 * @param {{ reason: string }} data
 * @param {{ id: string }} requestingUser
 * @returns {Promise<object>} El gasto anulado.
 */
const cancel = async (id, data, requestingUser) => {
  // El validador ya exige el motivo (3 a 255 caracteres, recortado).
  const reason = data.reason;

  const { withTransaction } = require('../../utils/transaction');
  await withTransaction(async (client) => {
    const found = await queries.findById(id, client, { forUpdate: true });
    if (!found) throw { status: 404, message: 'Gasto no encontrado.' };

    await assertExpenseMutable(found);
    const { expense } = await lockSessionAndRecheck(client, found, 'anular');

    await adjustCompanyLedger(client, {
      expense,
      newAmount: 0,
      description: `Ajuste por anulación de gasto: ${expense.description} (${reason})`,
      userId: requestingUser.id,
    });

    const ok = await queries.cancel(id, { cancelledBy: requestingUser.id, reason }, client);
    if (!ok) throw { status: 409, message: 'El gasto está anulado.', code: 'EXPENSE_CANCELLED' };
  });
  return queries.findById(id);
};

module.exports = { getAll, getById, create, update, cancel };
