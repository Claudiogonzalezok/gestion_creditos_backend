// Conciliación de la caja del día: lo que se lista tiene que explicar el esperado.
//
// computeSessionTotals calcula el esperado de la caja con una consulta y
// findMovementsBySessionId / getCashMovementsReport listan los movimientos con
// otras. Nada obliga a que coincidan (#127 fue un egreso calculado y no listado).
// Este test carga un movimiento de cada tipo en una caja y exige:
//   apertura + Σ(movimientos listados con signo) = esperado (efectivo + transferencia)

const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const {
  createCreditFixture,
  createInstallmentFixture,
  createPendingPaymentFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const expensesService = require('../../src/modules/expenses/expenses.service');
const creditsService = require('../../src/modules/credits/credits.service');
const cashRegisterService = require('../../src/modules/cashRegister/cashRegister.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const cashRegisterQueries = require('../../src/modules/cashRegister/cashRegister.queries');
const reportsQueries = require('../../src/modules/reports/reports.queries');

preserveTable('interest_rates');
setupTestSuite();

const OPENING = 100000;
const asUser = (u) => ({ id: u.id, role: u.role });

/** Reemplaza solo la tasa que usa el préstamo del test (data de referencia). */
const ensureLoanRate = async () => {
  await pool.query(
    `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 2`,
  );
  await pool.query(
    `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
     VALUES ('WEEKLY', 2, 0, 999999999, 0.1, TRUE)`,
  );
};

/**
 * Crea y aprueba un cobro sobre una cuota nueva de 50.000.
 * @param {object} [split] - { cash, transfer } para un cobro MIXED.
 */
const approvedPayment = async (admin, amount, method, split) => {
  const credit = await createCreditFixture({ total_amount: 50000, installments_count: 1 });
  const inst = await createInstallmentFixture({
    credit_id: credit.id,
    installment_number: 1,
    due_date: today(),
    original_amount: 50000,
  });
  const p = await createPendingPaymentFixture({
    installment_id: inst.id,
    amount_received: amount,
    payment_method: method,
  });
  if (split) {
    await pool.query(
      `UPDATE payments SET payment_method = 'MIXED', amount_cash = $2, amount_transfer = $3 WHERE id = $1`,
      [p.id, split.cash, split.transfer],
    );
  }
  await paymentsService.approve(p.id, admin.id);
  return p;
};

/**
 * Abre una caja y registra un movimiento de cada tipo que afecta el esperado.
 * @returns {Promise<{session: object, expected: {cash: number, transfer: number}}>}
 */
const seedSessionWithEveryMovement = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  const user = asUser(admin);
  const session = await cashSessionsService.open({ opening_amount: OPENING }, user);

  await approvedPayment(admin, 10000, 'CASH');
  await approvedPayment(admin, 4000, 'TRANSFER');
  await approvedPayment(admin, 5000, 'CASH', { cash: 3000, transfer: 2000 });
  const reversed = await approvedPayment(admin, 6000, 'CASH');
  await paymentsService.reverse(reversed.id, 'Error de carga', admin.id);

  await expensesService.create(
    { amount: 500, description: 'Combustible', expense_date: today(), payment_method: 'CASH' },
    user,
  );
  await cashSessionsService.addManualIncome(
    session.id,
    { amount_cash: 1500, amount_transfer: 700, description: 'Ingreso mixto' },
    user,
  );
  await cashSessionsService.addDrop(session.id, { amount: 3000, payment_method: 'CASH' }, user);
  const reversedDrop = await cashSessionsService.addDrop(
    session.id,
    { amount: 1000, payment_method: 'CASH' },
    user,
  );
  await cashSessionsService.reverseDrop(
    session.id,
    reversedDrop.id,
    { reason: 'corrección' },
    user,
  );

  await cashRegisterService.createConversion(
    { amount: 1200, source_method: 'CASH', criteria: 'DAILY' },
    admin.id,
  );

  await ensureLoanRate();
  const loan = await createCreditFixture({
    type: 'LOAN',
    status: 'PENDING_APPROVAL',
    total_amount: 20000,
    installments_count: 2,
    payment_frequency: 'WEEKLY',
    approved_at: null,
  });
  await creditsService.approve(loan.id, admin.id);

  const snap = await cashSessionsService.snapshot(session.id);
  return { session, expected: snap.expected, user };
};

/** Signo de cada tipo del reporte de movimientos de caja. */
const REPORT_SIGN = {
  COBRO: 1,
  ENGANCHE: 1,
  INGRESO_MANUAL: 1,
  GASTO: -1,
  DROP: -1,
  PRESTAMO: -1,
  REINTEGRO: -1,
  CONVERSION: 0,
};

describe('Conciliación de la caja del día', () => {
  it('el listado de movimientos de la sesión explica el esperado', async () => {
    const { session, expected } = await seedSessionWithEveryMovement();

    const rows = await cashRegisterQueries.findMovementsBySessionId(session.id);
    const listed = rows.reduce((acc, r) => {
      if (r.tipo === 'INGRESO') return acc + r.monto;
      if (r.tipo === 'EGRESO') return acc - r.monto;
      return acc;
    }, 0);

    expect(OPENING + listed).toBeCloseTo(expected.cash + expected.transfer, 2);
  });

  it('el listado de la sesión explica el esperado por método de pago', async () => {
    const { session, expected } = await seedSessionWithEveryMovement();

    const rows = await cashRegisterQueries.findMovementsBySessionId(session.id);
    const byMethod = (col) =>
      rows.reduce((acc, r) => {
        if (r.tipo === 'INGRESO') return acc + r[col];
        if (r.tipo === 'EGRESO') return acc - r[col];
        return acc + r[col]; // CONVERSION: el delta ya viene con signo
      }, 0);

    expect(OPENING + byMethod('monto_efectivo')).toBeCloseTo(expected.cash, 2);
    expect(byMethod('monto_transferencia')).toBeCloseTo(expected.transfer, 2);
  });

  it('el reporte de movimientos de caja explica el esperado', async () => {
    const { session, expected } = await seedSessionWithEveryMovement();

    const report = await reportsQueries.getCashMovementsReport(session.id);
    const unknown = report.rows.filter((r) => !(r.type in REPORT_SIGN)).map((r) => r.type);
    expect(unknown).toEqual([]);
    const listed = report.rows.reduce((acc, r) => acc + REPORT_SIGN[r.type] * r.amount, 0);

    expect(OPENING + listed).toBeCloseTo(expected.cash + expected.transfer, 2);
  });

  it('el reporte de movimientos de caja explica el esperado por método de pago', async () => {
    const { session, expected } = await seedSessionWithEveryMovement();

    const report = await reportsQueries.getCashMovementsReport(session.id);
    // CONVERSION trae el delta con signo por método; el resto usa el signo del tipo.
    const byMethod = (col) =>
      report.rows.reduce(
        (acc, r) => acc + (r.type === 'CONVERSION' ? r[col] : REPORT_SIGN[r.type] * r[col]),
        0,
      );

    expect(OPENING + byMethod('amount_cash')).toBeCloseTo(expected.cash, 2);
    expect(byMethod('amount_transfer')).toBeCloseTo(expected.transfer, 2);
  });

  it('el resumen de la lista de cajas separa gastos y préstamos', async () => {
    const { session, expected, user } = await seedSessionWithEveryMovement();
    await cashSessionsService.close(
      session.id,
      {
        declared: [
          { payment_method: 'CASH', declared_amount: expected.cash },
          { payment_method: 'TRANSFER', declared_amount: expected.transfer },
        ],
      },
      user,
    );

    const rows = await cashSessionsQueries.findAll({});
    const list = rows.items ?? rows.rows ?? rows;
    const row = list.find((r) => r.id === session.id);

    expect(row.summary.expenses).toBeCloseTo(500, 2);
    expect(row.summary.loans).toBeCloseTo(20000, 2);
  });
});
