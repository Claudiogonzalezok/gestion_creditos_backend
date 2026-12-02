const pool = require('../../config/db');
const queries = require('./commissions.queries');
const cashAccountsQueries = require('../cashAccounts/cashAccounts.queries');
const cashAccountsService = require('../cashAccounts/cashAccounts.service');
const { withTransaction } = require('../../utils/transaction');
const { getWeekBounds } = require('../../utils/creditCalculator');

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

const liquidate = async (data, adminId) => {
  const { user_id, payment_method, transfer_reference } = data;

  // Verificar usuario (full_name necesario como beneficiary_name del movimiento)
  const userCheck = await pool.query(
    `SELECT id, role, status, full_name FROM users WHERE id = $1`,
    [user_id],
  );
  if (!userCheck.rows.length) throw { status: 404, message: 'Usuario no encontrado.' };
  const user = userCheck.rows[0];

  // #189: las comisiones PENDING se liquidan aunque el usuario esté inactivo o
  // haya cambiado de rol (la venta generó la comisión y el resumen semanal las
  // muestra). El sueldo, en cambio, es solo para vendedores y cobradores activos,
  // el mismo criterio que usa queries.getWeeklySummary.
  const salaryEligible = isSalaryEligible(user);

  // Pre-check rápido fuera de la transacción para fallo temprano
  const salaryRecord = salaryEligible ? await queries.findSalary(user_id) : null;
  const salaryAmount = salaryRecord ? parseFloat(salaryRecord.weekly_amount) : 0;
  const preTotal = await queries.getPendingTotal(user_id);
  if (!salaryEligible && preTotal <= 0)
    throw {
      status: 409,
      message:
        'El usuario no tiene comisiones pendientes. El sueldo solo se liquida a vendedores y cobradores activos.',
    };
  if (preTotal + salaryAmount <= 0)
    throw {
      status: 409,
      message: `El total neto es $${(preTotal + salaryAmount).toFixed(2)}. No hay monto positivo a liquidar.`,
    };

  // Fase 3: la liquidación se imputa a la Caja General (tesorería), no a la
  // caja operativa del admin. Ya no se exige caja OPEN del admin.
  const generalCash = await cashAccountsQueries.findGeneralCashAccount();
  if (!generalCash) throw { status: 500, message: 'No hay Caja General configurada.' };

  return withTransaction(async (client) => {
    const pendingRows = await queries.getPendingIds(client, user_id);
    const pendingIds = pendingRows.map((r) => r.id);

    // Total calculado dentro de la transacción para evitar race conditions
    const commissionsTotal = pendingRows.reduce((sum, r) => sum + parseFloat(r.amount), 0);
    const totalNet = commissionsTotal + salaryAmount;

    if (totalNet <= 0)
      throw {
        status: 409,
        message: `El total neto es $${totalNet.toFixed(2)}. No hay monto positivo a liquidar.`,
      };

    // Rango real de semanas que cubre esta liquidación
    const weekStart = pendingRows.length
      ? pendingRows.reduce(
          (min, r) => (r.week_start < min ? r.week_start : min),
          pendingRows[0].week_start,
        )
      : getWeekBounds().week_start;
    const weekEnd = pendingRows.length
      ? pendingRows.reduce(
          (max, r) => (r.week_end > max ? r.week_end : max),
          pendingRows[0].week_end,
        )
      : getWeekBounds().week_end;

    await queries.markCommissionsPaid(client, pendingIds);

    let liquidation;
    try {
      liquidation = await queries.createLiquidation(client, {
        userId: user_id,
        weekStart,
        weekEnd,
        commissionsTotal,
        salaryAmount,
        totalPaid: totalNet,
        paymentMethod: payment_method,
        transferReference: transfer_reference,
        paidBy: adminId,
        cashSessionId: null, // ya no se imputa a la caja del admin
      });
    } catch (err) {
      if (err.code === '23505')
        throw {
          status: 409,
          message: 'Este empleado ya fue liquidado para el período correspondiente.',
        };
      throw err;
    }

    // Imputar el egreso a Caja General. La regla universal de saldo no-negativo
    // puede rechazar (409 INSUFFICIENT_BALANCE); en ese caso TODA la tx revierte
    // y las comisiones vuelven a PENDING — la liquidación queda como no-op.
    await cashAccountsService.insertMovementWithBalance(client, {
      cashAccountId: generalCash.id,
      movementType: 'SALARY_PAYMENT',
      direction: 'OUT',
      amount: totalNet,
      // El medio declarado en la liquidación define de qué saldo sale (#93).
      ...cashAccountsService.splitByMethod(payment_method, totalNet),
      description: `Liquidación ${user.full_name} (${weekStart}..${weekEnd})`,
      beneficiaryName: user.full_name,
      referenceType: 'COMMISSION_LIQUIDATION',
      referenceId: liquidation.id,
      createdBy: adminId,
    });

    return liquidation;
  });
};

const getLiquidations = async (filters, requestingUser) => {
  if (requestingUser.role !== 'ADMIN') filters = { ...filters, userId: requestingUser.id };
  return queries.findLiquidations(filters);
};

module.exports = {
  getCommissions,
  getSalary,
  setSalary,
  getWeeklySummary,
  liquidate,
  getLiquidations,
};
