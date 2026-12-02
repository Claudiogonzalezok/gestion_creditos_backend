// Integración — #190: el resumen de la caja separa los enganches de los cobros.
//
// `summary.collections` (Reportes > Cajas, "Cobros") son solo los cobros de
// cuotas, igual que `total_collections` de Reportes > Movimientos de caja. Los
// enganches (y las cuotas adelantadas históricas, PREPAID_INSTALLMENT) van en
// `summary.down_payments`, igual que `total_down_payments`.

const { setupTestSuite, pool } = require('./helpers/db');
const {
  createUserFixture,
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const paymentsService = require('../../src/modules/payments/payments.service');
const reportsQueries = require('../../src/modules/reports/reports.queries');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

describe('#190 — resumen de la caja: cobros y enganches por separado', () => {
  it('collections no incluye los enganches; down_payments los suma aparte, como Movimientos', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const customer = await createCustomerFixture();
    const credit = await createCreditFixture({
      customer_id: customer.id,
      type: 'SALE',
      total_amount: 1000,
    });
    const inst = await createInstallmentFixture({
      credit_id: credit.id,
      due_date: today(),
      original_amount: 1000,
      amount_paid: 0,
      status: 'PENDING',
    });

    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const payment = await paymentsService.create(
      {
        installment_id: inst.id,
        amount_received: 800,
        payment_method: 'CASH',
        next_visit_date: today(),
      },
      asUser(collector),
    );
    await paymentsService.approve(payment.id, admin.id);
    // Enganche de 200 imputado a la caja (lo que hace credits.service.approve).
    await pool.query(
      `INSERT INTO credit_down_payments
         (credit_id, amount, payment_method, approved_by, payment_type, register_date,
          cash_session_id, amount_cash, amount_transfer)
       VALUES ($1, 200, 'CASH', $2, 'DOWN_PAYMENT', $3, $4, 200, 0)`,
      [credit.id, admin.id, today(), session.id],
    );

    await cashSessionsService.close(
      session.id,
      {
        declared: [
          { payment_method: 'CASH', declared_amount: 1000 },
          { payment_method: 'TRANSFER', declared_amount: 0 },
        ],
      },
      asUser(admin),
    );

    const [row] = await cashSessionsQueries.findAll({ businessDayId: session.business_day_id });
    expect(row.summary).toMatchObject({
      collections: 800,
      down_payments: 200,
      manual_incomes: 0,
      difference: 0,
    });

    // Mismos números que Reportes > Movimientos de caja.
    const report = await reportsQueries.getCashMovementsReport(session.id);
    expect(row.summary.collections).toBe(report.summary.total_collections);
    expect(row.summary.down_payments).toBe(report.summary.total_down_payments);
  });
});
