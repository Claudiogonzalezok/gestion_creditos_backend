// #127 — el egreso del préstamo (LOAN) y el reintegro por cambio de plan se
// descuentan del esperado de caja, pero no aparecían en el listado de movimientos
// de la sesión ni en el reporte de movimientos de caja ("registrado pero no mostrado").

const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const reportsQueries = require('../../src/modules/reports/reports.queries');
const creditsService = require('../../src/modules/credits/credits.service');

preserveTable('interest_rates');
setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

// interest_rates es data de referencia: se reemplaza solo el combo del test.
const ensureRate = async () => {
  await pool.query(
    `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 2`,
  );
  await pool.query(
    `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
     VALUES ('WEEKLY', 2, 0, 999999999, 0.1, TRUE)`,
  );
};

/**
 * Abre la caja del día y aprueba un LOAN de 40.000 desembolsado desde ella.
 * @returns {Promise<{admin: object, session: object, credit: object}>}
 */
const approveLoanInSession = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  await ensureRate();
  const credit = await createCreditFixture({
    type: 'LOAN',
    status: 'PENDING_APPROVAL',
    total_amount: 40000,
    installments_count: 2,
    payment_frequency: 'WEEKLY',
    approved_at: null,
  });
  const session = await cashSessionsService.open({ opening_amount: 50000 }, asUser(admin));
  await creditsService.approve(credit.id, admin.id);
  return { admin, session, credit };
};

/**
 * Registra un reintegro en efectivo por cambio de plan imputado a la sesión.
 * @returns {Promise<string>} id del cambio de plan
 */
const insertPlanChangeRefund = async (creditId, sessionId, adminId, amount) => {
  const r = await pool.query(
    `INSERT INTO credit_plan_changes
       (credit_id, original_installments_count, original_rate, original_total, paid_so_far,
        pending_before, new_installments_count, new_rate, new_total, new_balance,
        credit_cancelled, executed_by, excess_amount, excess_disposition, refund_cash_session_id)
     VALUES ($1, 2, 0.1, 44000, 30000, 14000, 1, 0.05, 42000, -$4::numeric, TRUE, $3, $4, 'REFUND', $2)
     RETURNING id`,
    [creditId, sessionId, adminId, amount],
  );
  return r.rows[0].id;
};

describe('#127 — egresos de préstamo en el listado de movimientos de la sesión', () => {
  it('lista el desembolso del préstamo como EGRESO en efectivo, con el crédito', async () => {
    const { session, credit } = await approveLoanInSession();

    const rows = await cashSessionsQueries.findMovementsBySessionId(session.id);
    const loan = rows.find((r) => r.id === credit.id);

    expect(loan).toBeDefined();
    expect(loan.tipo).toBe('EGRESO');
    expect(loan.monto).toBe(40000);
    expect(loan.metodo_pago).toBe('EFECTIVO');
    expect(loan.credit_id).toBe(credit.id);
    // Un desembolso no es un cobro: "Ver operación" lleva al crédito (#224).
    expect(loan.payment_id).toBeNull();
    expect(loan.concepto).toMatch(/préstamo/i);
    expect(loan.fecha_hora).not.toBeNull();
  });

  it('lista el reintegro por cambio de plan y los egresos listados igualan los del esperado', async () => {
    const { admin, session, credit } = await approveLoanInSession();
    const refundId = await insertPlanChangeRefund(credit.id, session.id, admin.id, 2000);

    const rows = await cashSessionsQueries.findMovementsBySessionId(session.id);
    const refund = rows.find((r) => r.id === refundId);
    expect(refund).toMatchObject({ tipo: 'EGRESO', monto: 2000, metodo_pago: 'EFECTIVO' });
    expect(refund.credit_id).toBe(credit.id);
    expect(refund.payment_id).toBeNull();

    const totals = await cashSessionsQueries.computeSessionTotals(session.id);
    const listed = rows
      .filter((r) => r.id === credit.id || r.id === refundId)
      .reduce((acc, r) => acc + r.monto, 0);
    expect(listed).toBe(totals.outflows_loans_cash);
  });
});

describe('#127 — egresos de préstamo en el reporte de movimientos de caja', () => {
  it('incluye PRESTAMO y REINTEGRO con cliente y crédito, y los totaliza', async () => {
    const { admin, session, credit } = await approveLoanInSession();
    const refundId = await insertPlanChangeRefund(credit.id, session.id, admin.id, 2000);

    const report = await reportsQueries.getCashMovementsReport(session.id);
    const loan = report.rows.find((r) => r.id === credit.id);
    const refund = report.rows.find((r) => r.id === refundId);

    expect(loan).toMatchObject({
      type: 'PRESTAMO',
      amount: 40000,
      payment_method: 'CASH',
      credit_id: credit.id,
      credit_type: 'LOAN',
      cash_session_id: session.id,
    });
    expect(loan.customer_name).toBeTruthy();
    expect(refund).toMatchObject({ type: 'REINTEGRO', amount: 2000, payment_method: 'CASH' });
    expect(refund.credit_id).toBe(credit.id);

    expect(report.summary.total_loans).toBe(40000);
    expect(report.summary.total_refunds).toBe(2000);
  });
});
