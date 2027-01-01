const pool = require('../../config/db');
const queries = require('./commissions.queries');
const cashAccountsQueries = require('../cashAccounts/cashAccounts.queries');
const cashAccountsService = require('../cashAccounts/cashAccounts.service');
const { withTransaction } = require('../../utils/transaction');
const { toCents, fromCents } = require('../../utils/money');
const { getSalaryWeekStart, getSalaryWeekEnd } = require('./salaryWeek');

// ── Consultas de comisiones ───────────────────────────────────

const getCommissions = async (filters, requestingUser) => {
  if (requestingUser.role !== 'ADMIN') filters = { ...filters, userId: requestingUser.id };
  return queries.findCommissions(filters);
};

// ── Sueldo fijo ───────────────────────────────────────────────

const getSalary = async (userId) => {
  const check = await pool.query(
    `SELECT id FROM users WHERE id = $1 AND role IN ('SELLER','COLLECTOR','SELLER_COLLECTOR') AND status = 'ACTIVE'`,
    [userId],
  );
  if (!check.rows.length) throw { status: 404, message: 'Usuario no encontrado o inactivo.' };

  const salary = await queries.findSalary(userId);
  return salary || { user_id: userId, weekly_amount: 0, active: false };
};

const setSalary = async (userId, weeklyAmount) => {
  const check = await pool.query(
    `SELECT id FROM users WHERE id = $1 AND role IN ('SELLER','COLLECTOR','SELLER_COLLECTOR') AND status = 'ACTIVE'`,
    [userId],
  );
  if (!check.rows.length) throw { status: 404, message: 'Usuario no encontrado o inactivo.' };

  const existing = await queries.findSalary(userId);
  if (existing) return queries.updateSalary(existing.id, weeklyAmount);
  return queries.createSalary(userId, weeklyAmount);
};

// ── Resumen semanal ───────────────────────────────────────────

const getWeeklySummary = async () => {
  const rows = await queries.getWeeklySummary();
  return { employees: rows };
};

// ── Liquidación ───────────────────────────────────────────────

/** Roles que cobran sueldo semanal (además de comisiones). */
const SALARY_ROLES = ['SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'];

/**
 * true si al usuario se le liquida sueldo: activo y con rol de venta/cobranza.
 * Las comisiones PENDING se liquidan siempre (#189); el sueldo, solo con esto.
 * @param {{ status: string, role: string }} user
 * @returns {boolean}
 */
const isSalaryEligible = (user) => user.status === 'ACTIVE' && SALARY_ROLES.includes(user.role);

// ── Liquidaciones ─────────────────────────────────────────────
// Orden de bloqueo en todos los caminos: liquidación, comisiones (por id) y
// Caja General (insertMovementWithBalance).

const SALARY_INDEX = 'uq_comm_liq_salary_week';
const ALREADY_LIQUIDATED = 'Este empleado ya fue liquidado para el período correspondiente.';

const arsAmount = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2 });

const conflict = (code, message, data) => ({ status: 409, code, message, data });

const findUser = async (client, userId) => {
  const r = await client.query(`SELECT id, role, status, full_name FROM users WHERE id = $1`, [
    userId,
  ]);
  if (!r.rows.length) throw { status: 404, message: 'Usuario no encontrado.' };
  return r.rows[0];
};

/** Sueldo vigente a incluir: 0 si no se pidió; 409 si se pidió y no corresponde. */
const resolveSalary = async (client, user, includeSalary) => {
  if (!includeSalary) return 0;
  const record = isSalaryEligible(user) ? await queries.findSalary(user.id, client) : null;
  if (!record)
    throw conflict(
      'SALARY_NOT_AVAILABLE',
      'El empleado no tiene un sueldo para liquidar. Solo cobran sueldo los vendedores y cobradores activos con sueldo cargado.',
    );
  return record.weekly_amount;
};

/** Las comisiones deben ser del empleado, estar PENDING y no estar en otra liquidación. */
const assertAvailable = (rows, ids, userId, liquidationId = null) => {
  const found = rows.filter((r) => ids.includes(r.id));
  const usable = found.every(
    (r) =>
      r.user_id === userId &&
      r.status === 'PENDING' &&
      (r.liquidation_id === null || r.liquidation_id === liquidationId),
  );
  if (found.length !== ids.length || !usable)
    throw conflict(
      'COMMISSION_NOT_AVAILABLE',
      'Alguna comisión ya no está disponible. Actualizá la lista e intentá de nuevo.',
    );
  return found;
};

/**
 * Totales y rango de semanas de una liquidación, sumando en centavos.
 * Sin comisiones (solo sueldo), el período es la semana del sueldo.
 */
const summarize = (commissions, salaryAmount, salaryWeekStart) => {
  const commissionsCents = commissions.reduce((sum, r) => sum + toCents(r.amount), 0);
  const totalCents = commissionsCents + toCents(salaryAmount);
  if (totalCents <= 0)
    throw conflict(
      'NOTHING_TO_LIQUIDATE',
      `El total neto es $${fromCents(totalCents).toFixed(2)}. No hay monto positivo a liquidar.`,
    );
  const starts = commissions.map((r) => r.week_start).sort();
  const ends = commissions.map((r) => r.week_end).sort();
  return {
    commissionsTotal: fromCents(commissionsCents),
    salaryAmount,
    totalPaid: fromCents(totalCents),
    weekStart: starts[0] ?? salaryWeekStart,
    weekEnd: ends[ends.length - 1] ?? getSalaryWeekEnd(salaryWeekStart),
  };
};

const formatDate = (ymd) => ymd.split('-').reverse().join('/');

/** Semana del sueldo: la elegida; si no, la ya guardada o la actual. */
const resolveSalaryWeek = (salaryAmount, requested, saved = null) =>
  salaryAmount > 0 ? (requested ?? saved ?? getSalaryWeekStart()) : null;

const salaryWeekConflict = (holder, week) =>
  holder === 'PAID'
    ? conflict(
        'SALARY_ALREADY_PAID',
        `El sueldo de la semana del ${formatDate(week)} ya fue pagado a este empleado.`,
      )
    : conflict(
        'SALARY_WEEK_TAKEN',
        `El sueldo de la semana del ${formatDate(week)} ya está reservado en una liquidación pendiente.`,
      );

/**
 * Ejecuta una escritura que ocupa la semana del sueldo. Chequea antes y, si otra
 * transacción la tomó mientras tanto, traduce el choque de ese índice.
 */
const takingSalaryWeek = async (client, { userId, week, excludeId }, write) => {
  if (!week) return write();
  const holder = () => queries.findSalaryWeekHolder(client, userId, week, excludeId);
  const current = await holder();
  if (current) throw salaryWeekConflict(current, week);
  await client.query('SAVEPOINT salary_week');
  try {
    return await write();
  } catch (err) {
    if (err.code !== '23505' || err.constraint !== SALARY_INDEX) throw err;
    await client.query('ROLLBACK TO SAVEPOINT salary_week');
    throw salaryWeekConflict(await holder(), week);
  }
};

/**
 * Único camino de pago (crear y pagar, /pay y /liquidate). La liquidación y sus
 * comisiones ya tienen que estar bloqueadas por la transacción.
 */
const payLiquidation = async (
  client,
  { liquidation, user, commissions, salaryAmount, salaryWeekStart, payment, adminId },
) => {
  const totals = summarize(commissions, salaryAmount, salaryWeekStart);
  const { expected_total, payment_method, transfer_reference } = payment;
  if (expected_total !== undefined && toCents(expected_total) !== toCents(totals.totalPaid))
    throw conflict(
      'TOTAL_CHANGED',
      `El total cambió: ahora es $${arsAmount.format(totals.totalPaid)}. Revisalo antes de pagar.`,
      { total: totals.totalPaid },
    );

  const generalCash = await cashAccountsQueries.findGeneralCashAccount(client);
  if (!generalCash) throw { status: 500, message: 'No hay Caja General configurada.' };

  const week = { userId: user.id, week: salaryWeekStart, excludeId: liquidation.id };
  const paid = await takingSalaryWeek(client, week, async () => {
    await queries.markCommissionsPaid(
      client,
      commissions.map((r) => r.id),
    );
    return queries.markLiquidationPaid(client, liquidation.id, {
      ...totals,
      salaryWeekStart,
      paymentMethod: payment_method,
      transferReference: transfer_reference,
      paidBy: adminId,
    });
  });

  // En solo sueldo el período ya es la semana del sueldo.
  const salaryNote =
    salaryWeekStart && commissions.length ? `, sueldo semana ${formatDate(salaryWeekStart)}` : '';

  // La regla de saldo no negativo puede rechazar el egreso; en ese caso revierte
  // toda la transacción y nada queda pagado.
  await cashAccountsService.insertMovementWithBalance(client, {
    cashAccountId: generalCash.id,
    movementType: 'SALARY_PAYMENT',
    direction: 'OUT',
    amount: totals.totalPaid,
    // El medio declarado en la liquidación define de qué saldo sale (#93).
    ...cashAccountsService.splitByMethod(payment_method, totals.totalPaid),
    description: `Liquidación ${user.full_name} (${totals.weekStart}..${totals.weekEnd})${salaryNote}`,
    beneficiaryName: user.full_name,
    referenceType: 'COMMISSION_LIQUIDATION',
    referenceId: paid.id,
    createdBy: adminId,
  });

  return paid;
};

/** Inserta la liquidación PENDING y le asigna las comisiones ya bloqueadas. */
const insertDraft = async (
  client,
  { userId, commissions, salaryAmount, salaryWeekStart, adminId },
) => {
  const totals = summarize(commissions, salaryAmount, salaryWeekStart);
  const liquidation = await takingSalaryWeek(client, { userId, week: salaryWeekStart }, () =>
    queries.createLiquidation(client, {
      ...totals,
      salaryWeekStart,
      userId,
      createdBy: adminId,
    }),
  );
  await queries.assignCommissions(
    client,
    liquidation.id,
    commissions.map((r) => r.id),
  );
  return liquidation;
};

/** Bloquea la liquidación y exige que siga PENDING. */
const lockPending = async (client, id) => {
  const liquidation = await queries.lockLiquidation(client, id);
  if (!liquidation) throw { status: 404, message: 'Liquidación no encontrada.' };
  if (liquidation.status !== 'PENDING')
    throw conflict('LIQUIDATION_NOT_PENDING', 'La liquidación ya no está pendiente.');
  return liquidation;
};

const normalizeIds = (ids) => ids.map((id) => id.toLowerCase());

/** Arma una liquidación; con `payment` además la paga en la misma transacción. */
const createLiquidation = async (data, adminId) =>
  withTransaction(async (client) => {
    const { user_id, include_salary, payment } = data;
    const user = await findUser(client, user_id);
    const ids = normalizeIds(data.commission_ids);
    const commissions = assertAvailable(await queries.lockCommissions(client, ids), ids, user.id);
    const salaryAmount = await resolveSalary(client, user, include_salary);
    const salaryWeekStart = resolveSalaryWeek(salaryAmount, data.salary_week_start);
    const draft = { commissions, salaryAmount, salaryWeekStart, adminId };
    const liquidation = await insertDraft(client, { ...draft, userId: user.id });
    if (!payment) return liquidation;
    return payLiquidation(client, { ...draft, liquidation, user, payment });
  });

/** Reemplaza las comisiones y el sueldo de una liquidación PENDING. */
const updateLiquidation = async (id, data) =>
  withTransaction(async (client) => {
    const liquidation = await lockPending(client, id);
    const user = await findUser(client, liquidation.user_id);
    const ids = normalizeIds(data.commission_ids);
    const rows = await queries.lockCommissions(client, ids, liquidation.id);
    const commissions = assertAvailable(rows, ids, user.id, liquidation.id);
    const salaryAmount = await resolveSalary(client, user, data.include_salary);
    const salaryWeekStart = resolveSalaryWeek(
      salaryAmount,
      data.salary_week_start,
      liquidation.salary_week_start,
    );
    const totals = summarize(commissions, salaryAmount, salaryWeekStart);
    await queries.releaseCommissions(client, liquidation.id);
    await queries.assignCommissions(client, liquidation.id, ids);
    const week = { userId: user.id, week: salaryWeekStart, excludeId: liquidation.id };
    return takingSalaryWeek(client, week, () =>
      queries.updatePendingLiquidation(client, liquidation.id, { ...totals, salaryWeekStart }),
    );
  });

const payPendingLiquidation = async (id, data, adminId) =>
  withTransaction(async (client) => {
    const liquidation = await lockPending(client, id);
    const user = await findUser(client, liquidation.user_id);
    const commissions = await queries.lockCommissions(client, [], liquidation.id);
    const ids = commissions.map((r) => r.id);
    assertAvailable(commissions, ids, user.id, liquidation.id);
    // Sin include_salary se respeta lo armado; el monto se vuelve a leer.
    const includeSalary = data.include_salary ?? liquidation.salary_amount > 0;
    if (data.salary_week_start !== undefined && !includeSalary)
      throw {
        status: 400,
        message: 'salary_week_start solo se puede enviar si la liquidación incluye sueldo.',
      };
    const salaryAmount = await resolveSalary(client, user, includeSalary);
    return payLiquidation(client, {
      liquidation,
      user,
      commissions,
      salaryAmount,
      salaryWeekStart: resolveSalaryWeek(
        salaryAmount,
        data.salary_week_start,
        liquidation.salary_week_start,
      ),
      payment: data,
      adminId,
    });
  });

/** Baja lógica de una liquidación PENDING: libera sus comisiones. */
const cancelLiquidation = async (id, reason, adminId) =>
  withTransaction(async (client) => {
    const liquidation = await lockPending(client, id);
    await queries.lockCommissions(client, [], liquidation.id);
    await queries.releaseCommissions(client, liquidation.id);
    return queries.cancelLiquidation(client, liquidation.id, { cancelledBy: adminId, reason });
  });

/**
 * Liquidación en un paso (transición, hasta que el front use /liquidations):
 * todas las comisiones disponibles más el sueldo de la semana actual si está
 * libre (ni pagado ni reservado).
 */
const liquidate = async (data, adminId) => {
  const { user_id, payment_method, transfer_reference } = data;
  try {
    return await withTransaction(async (client) => {
      const user = await findUser(client, user_id);
      const commissions = await queries.lockAvailableCommissions(client, user.id);

      // #189: las comisiones se liquidan aunque el usuario esté inactivo o haya
      // cambiado de rol. El sueldo, solo a vendedores y cobradores activos.
      const salaryEligible = isSalaryEligible(user);
      const record = salaryEligible ? await queries.findSalary(user.id, client) : null;
      const currentWeek = getSalaryWeekStart();
      const holder = record
        ? await queries.findSalaryWeekHolder(client, user.id, currentWeek)
        : null;
      const salaryAmount = record && !holder ? record.weekly_amount : 0;

      if (holder && !commissions.length) throw salaryWeekConflict(holder, currentWeek);
      const commissionsCents = commissions.reduce((sum, r) => sum + toCents(r.amount), 0);
      if (!salaryEligible && commissionsCents <= 0)
        throw conflict(
          'NOTHING_TO_LIQUIDATE',
          'El usuario no tiene comisiones pendientes. El sueldo solo se liquida a vendedores y cobradores activos.',
        );

      const salaryWeekStart = salaryAmount > 0 ? currentWeek : null;
      const draft = { commissions, salaryAmount, salaryWeekStart, adminId };
      const liquidation = await insertDraft(client, { ...draft, userId: user.id });
      const payment = { payment_method, transfer_reference };
      return payLiquidation(client, { ...draft, liquidation, user, payment });
    });
  } catch (err) {
    // Se conserva el mensaje del contrato anterior.
    if (err.code === 'SALARY_ALREADY_PAID')
      throw conflict('SALARY_ALREADY_PAID', ALREADY_LIQUIDATED);
    throw err;
  }
};

/** Agrega a cada liquidación sus comisiones, con una sola consulta. */
const withCommissions = async (liquidations) => {
  const commissions = await queries.findCommissions({
    liquidationIds: liquidations.map((l) => l.id),
  });
  const byLiquidation = new Map(liquidations.map((l) => [l.id, []]));
  for (const c of commissions) byLiquidation.get(c.liquidation_id).push(c);
  return liquidations.map((l) => ({ ...l, commissions: byLiquidation.get(l.id) }));
};

/** Listado. Sin status solo trae las pagadas; el Admin recibe además lo pendiente. */
const getLiquidations = async (
  { userId, status, dateFrom, dateTo, includeCommissions },
  requestingUser,
) => {
  const isAdmin = requestingUser.role === 'ADMIN';
  if (includeCommissions && !isAdmin)
    throw { status: 403, message: 'Solo el administrador puede incluir las comisiones.' };
  const dates = { dateFrom, dateTo };
  if (!isAdmin) {
    const own = { ...dates, userId: requestingUser.id, status: 'PAID' };
    return { items: await queries.findLiquidations(own) };
  }
  const [items, total] = await Promise.all([
    queries.findLiquidations({ ...dates, userId, status: status || 'PAID' }),
    queries.getPendingLiquidationsTotal(userId),
  ]);
  return {
    items: includeCommissions ? await withCommissions(items) : items,
    summary: { total_to_pay: total },
  };
};

const getLiquidation = async (id) => {
  const [liquidation] = await queries.findLiquidations({ id });
  if (!liquidation) throw { status: 404, message: 'Liquidación no encontrada.' };
  const commissions = await queries.findCommissions({ liquidationId: id });
  return { ...liquidation, commissions };
};

module.exports = {
  getCommissions,
  getSalary,
  setSalary,
  getWeeklySummary,
  liquidate,
  getLiquidations,
  getLiquidation,
  createLiquidation,
  updateLiquidation,
  payPendingLiquidation,
  cancelLiquidation,
};
