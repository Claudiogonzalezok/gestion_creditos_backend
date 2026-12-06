// #204 — la "Próxima visita" del detalle del crédito es la visita del CLIENTE:
// la más reciente entre todas las cuotas de sus créditos ACTIVE, igual que la
// planilla. Se muestra en las cuotas con saldo; una cuota pagada no tiene
// próxima visita.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const { daysAgo, daysFromNow } = require('./helpers/dates');
const creditsQueries = require('../../src/modules/credits/credits.queries');

setupTestSuite();

const scheduleVisit = (inst, user, date) =>
  pool.query(
    `INSERT INTO collection_attempts
       (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes)
     VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'visita del cliente')`,
    [inst.id, user.id, date],
  );

describe('#204 — próxima visita del cliente en el detalle del crédito', () => {
  it('una visita pactada en otro crédito del cliente aparece en las cuotas con saldo', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const customer = await createCustomerFixture();
    const creditA = await createCreditFixture({ customer_id: customer.id });
    const creditB = await createCreditFixture({ customer_id: customer.id });
    const paid = await createInstallmentFixture({
      credit_id: creditA.id,
      installment_number: 1,
      due_date: daysAgo(30),
      original_amount: 1000,
      amount_paid: 1000,
      status: 'PAID',
    });
    const pending = await createInstallmentFixture({
      credit_id: creditA.id,
      installment_number: 2,
      due_date: daysAgo(5),
      original_amount: 1000,
      amount_paid: 0,
      status: 'OVERDUE',
    });
    const other = await createInstallmentFixture({
      credit_id: creditB.id,
      installment_number: 1,
      due_date: daysAgo(5),
      original_amount: 1000,
      amount_paid: 0,
      status: 'OVERDUE',
    });
    const visit = daysFromNow(4);
    await scheduleVisit(other, collector, visit);

    const detail = await creditsQueries.findById(creditA.id);
    const byId = Object.fromEntries(detail.installments.map((i) => [i.id, i]));

    expect(byId[pending.id].next_visit_date).toBe(visit);
    expect(byId[pending.id].next_visit_scheduled_by_name).toBe(collector.full_name);
    expect(byId[paid.id].next_visit_date).toBeNull();
    expect(byId[paid.id].next_visit_scheduled_by_name).toBeNull();
  });

  it('sin visitas del cliente la cuota no tiene próxima visita', async () => {
    const credit = await createCreditFixture();
    const inst = await createInstallmentFixture({
      credit_id: credit.id,
      due_date: daysAgo(5),
      original_amount: 1000,
      amount_paid: 0,
      status: 'OVERDUE',
    });

    const detail = await creditsQueries.findById(credit.id);

    expect(detail.installments.find((i) => i.id === inst.id).next_visit_date).toBeNull();
  });
});
