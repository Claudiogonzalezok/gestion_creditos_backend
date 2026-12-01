// #131 — las consultas de la caja vieja (cashRegister.queries) deben coincidir
// con los totales de la caja de la jornada (computeSessionTotals): reversiones,
// cobros mixtos, cuotas prepagas, desembolsos de préstamos y reintegros.

const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const {
  createUserFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const {
  computeAvailableCash,
  computeExpectedTransfer,
} = require('../../src/modules/cashSessions/cashSessions.calculations');
const cashRegisterQueries = require('../../src/modules/cashRegister/cashRegister.queries');
const creditsService = require('../../src/modules/credits/credits.service');

preserveTable('interest_rates');
setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

/**
 * Arma una jornada con: un LOAN desembolsado (40.000), un cobro mixto
 * (1.000 efectivo + 500 transferencia), un cobro en efectivo de 2.000 y su
 * reversión, una cuota prepaga en efectivo (3.000), un ingreso manual (700),
 * un gasto (400), una conversión efectivo→transferencia (300) y un reintegro
 * por cambio de plan (200).
 * @returns {Promise<{admin: object, session: object, date: string}>}
 */
const seedJornada = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  await pool.query(
    `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 2`,
  );
  await pool.query(
    `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
     VALUES ('WEEKLY', 2, 0, 999999999, 0.1, TRUE)`,
  );
  const loan = await createCreditFixture({
    type: 'LOAN',
    status: 'PENDING_APPROVAL',
    total_amount: 40000,
    installments_count: 2,
    payment_frequency: 'WEEKLY',
    approved_at: null,
  });
  const session = await cashSessionsService.open({ opening_amount: 50000 }, asUser(admin));
  await creditsService.approve(loan.id, admin.id);

  const inst = await createInstallmentFixture();
  const insertPayment = (cash, transfer, method, isReversal) =>
    pool.query(
      `INSERT INTO payments
         (installment_id, collector_id, amount_received, amount_cash, amount_transfer,
          payment_method, status, is_reversal, approved_by, approved_at, cash_session_id)
       VALUES ($1, $2, $3::numeric + $4::numeric, $3, $4, $5, 'APPROVED', $6, $2, NOW(), $7)`,
      [inst.id, admin.id, cash, transfer, method, isReversal, session.id],
    );
  await insertPayment(1000, 500, 'MIXED', false);
  await insertPayment(2000, 0, 'CASH', false);
  await insertPayment(2000, 0, 'CASH', true);

  const credit = await createCreditFixture({ status: 'ACTIVE' });
  await pool.query(
    `INSERT INTO credit_down_payments
       (credit_id, amount, amount_cash, amount_transfer, payment_method, payment_type,
        approved_by, register_date, cash_session_id)
     VALUES ($1, 3000, 3000, 0, 'CASH', 'PREPAID_INSTALLMENT', $2, CURRENT_DATE, $3)`,
    [credit.id, admin.id, session.id],
  );
  await pool.query(
    `INSERT INTO cash_session_manual_incomes
       (cash_session_id, amount, amount_cash, amount_transfer, payment_method, description, created_by)
     VALUES ($1, 700, 700, 0, 'CASH', 'Ingreso manual', $2)`,
    [session.id, admin.id],
  );
  await pool.query(
    `INSERT INTO expenses (amount, description, payment_method, register_date, created_by, cash_session_id)
     VALUES (400, 'Gasto', 'CASH', CURRENT_DATE, $1, $2)`,
    [admin.id, session.id],
  );
  await pool.query(
    `INSERT INTO cash_conversions
       (register_date, criteria, source_method, target_method, amount, created_by, cash_session_id)
     VALUES (CURRENT_DATE, 'DAILY', 'CASH', 'TRANSFER', 300, $1, $2)`,
    [admin.id, session.id],
  );
  await pool.query(
    `INSERT INTO credit_plan_changes
       (credit_id, original_installments_count, original_rate, original_total, paid_so_far,
        pending_before, new_installments_count, new_rate, new_total, new_balance,
        credit_cancelled, executed_by, excess_amount, excess_disposition, refund_cash_session_id)
     VALUES ($1, 2, 0.1, 44000, 30000, 14000, 1, 0.05, 42000, -200, TRUE, $2, 200, 'REFUND', $3)`,
    [loan.id, admin.id, session.id],
  );

  const bd = await pool.query(
    `SELECT bd.business_date::text AS date
       FROM cash_sessions cs JOIN business_days bd ON bd.id = cs.business_day_id
      WHERE cs.id = $1`,
    [session.id],
  );
  return { admin, session, date: bd.rows[0].date };
};

/**
 * Esperado de la sesión sin la apertura (lo que se movió en la jornada).
 * @returns {Promise<{cash: number, transfer: number}>}
 */
const sessionExpected = async (session) => {
  const fresh = await cashSessionsQueries.findById(session.id);
  const totals = await cashSessionsQueries.computeSessionTotals(session.id);
  return {
    cash: computeAvailableCash(fresh, totals) - fresh.opening_amount,
    transfer: computeExpectedTransfer(totals),
  };
};

describe('#131 — caja vieja alineada con la caja de la jornada', () => {
  it('getDashboard: net_balance y saldos por medio igualan el esperado de la sesión', async () => {
    const { session, date } = await seedJornada();
    const expected = await sessionExpected(session);

    const d = await cashRegisterQueries.getDashboard(date);

    // Movido: 1500 + 2000 - 2000 + 3000 + 700 - 400 - 40000 - 200 = -35400
    expect(expected.cash + expected.transfer).toBe(-35400);
    expect(d.net_balance).toBe(expected.cash + expected.transfer);
    expect(d.cash_amount).toBe(expected.cash);
    expect(d.transfer_amount).toBe(expected.transfer);
    expect(d.total_collected).toBe(5200);
    expect(d.total_outflows).toBe(40600);
    expect(d.approved_count).toBe(2); // la reversión no es un cobro
    expect(d.down_payments_total).toBe(3000);
    expect(d.down_payments_count).toBe(1);
    expect(d.expenses_total).toBe(400);
  });

  it('getDailyTotals y getPreClose usan los mismos totales', async () => {
    const { session, date } = await seedJornada();
    const expected = await sessionExpected(session);

    const t = await cashRegisterQueries.getDailyTotals(date);
    expect(t.cash_amount).toBe(expected.cash);
    expect(t.transfer_amount).toBe(expected.transfer);
    expect(t.gross_cash + t.gross_transfer).toBe(5200);
    expect(t.total_outflows).toBe(40600);

    const p = await cashRegisterQueries.getPreClose(date);
    expect(p.efectivo_esperado).toBe(expected.cash);
    expect(p.transferencia_esperada).toBe(expected.transfer);
    expect(p.cobros_efectivo).toBe(1000);
    expect(p.cobros_transferencia).toBe(500);
    expect(p.enganches_efectivo).toBe(3000);
    expect(p.total_bruto).toBe(5200);
    expect(p.total_egresos).toBe(40600);
  });

  it('findById: el desglose incluye ingresos manuales, conversiones y reversiones en negativo', async () => {
    const { admin, date } = await seedJornada();
    const reg = await pool.query(
      `INSERT INTO cash_registers
         (register_date, cash_amount, transfer_amount, total_collected, total_outflows,
          declared_cash, difference, difference_status, closed_by)
       VALUES ($1, 0, 0, 0, 0, 0, 0, 'EXACT', $2) RETURNING id`,
      [date, admin.id],
    );

    const r = await cashRegisterQueries.findById(reg.rows[0].id);
    const amounts = r.breakdown.payments.map((p) => p.amount_received).sort((a, b) => a - b);
    expect(amounts).toEqual([-2000, 1500, 2000]);
    expect(r.breakdown.manual_incomes).toHaveLength(1);
    expect(r.breakdown.conversions).toHaveLength(1);
    expect(r.breakdown.down_payments.map((x) => x.payment_type)).toEqual(['PREPAID_INSTALLMENT']);
    expect(r.breakdown.expenses).toHaveLength(1);
    expect(r.breakdown.liquidations).toEqual([]);
  });
});
