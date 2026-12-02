// Integración — #182: el resumen de la caja separa cobros de ingresos manuales.
//
// `summary.collections` (Reportes > Cajas, "Cobros") son los cobros de cuotas,
// igual que el "Cobros" de Reportes > Movimientos de caja (los enganches van
// en `summary.down_payments`, #190). Los ingresos
// manuales (incluido el fondeo desde Caja General, #128) van en
// `summary.manual_incomes`.

const { setupTestSuite } = require('./helpers/db');
const {
  createUserFixture,
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const paymentsService = require('../../src/modules/payments/payments.service');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

describe('#182 — resumen de la caja: cobros e ingresos manuales por separado', () => {
  it('collections no incluye los ingresos manuales; manual_incomes los suma aparte', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const customer = await createCustomerFixture();
    const credit = await createCreditFixture({
      customer_id: customer.id,
      type: 'LOAN',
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
    await cashSessionsService.addManualIncome(
      session.id,
      { amount: 500, payment_method: 'CASH', description: 'Ingreso manual' },
      asUser(admin),
    );
    await cashSessionsService.addManualIncome(
      session.id,
      {
        amount: 300,
        payment_method: 'TRANSFER',
        description: 'Ingreso por transferencia',
        receipt_reference: 'REF-182',
      },
      asUser(admin),
    );

    await cashSessionsService.close(
      session.id,
      {
        declared: [
          { payment_method: 'CASH', declared_amount: 1300 },
          { payment_method: 'TRANSFER', declared_amount: 300 },
        ],
      },
      asUser(admin),
    );

    const [row] = await cashSessionsQueries.findAll({ businessDayId: session.business_day_id });
    expect(row.summary).toMatchObject({
      collections: 800,
      manual_incomes: 800,
      difference: 0,
    });
  });
});
