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
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { today, daysAgo, daysFromNow } = require('./helpers/dates');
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

describe('#218 — en el detalle, la visita del cliente solo va en las cuotas vencidas', () => {
  // Crédito con las cuotas 1 y 2 vencidas y la 3 y la 4 por vencer.
  const seedCredit = async () => {
    const credit = await createCreditFixture();
    const make = (number, due, status) =>
      createInstallmentFixture({
        credit_id: credit.id,
        installment_number: number,
        due_date: due,
        original_amount: 1000,
        amount_paid: 0,
        status,
      });
    const cuotas = [
      await make(1, daysAgo(14), 'OVERDUE'),
      await make(2, daysAgo(7), 'OVERDUE'),
      await make(3, daysFromNow(7), 'PENDING'),
      await make(4, daysFromNow(14), 'PENDING'),
    ];
    return { credit, cuotas };
  };

  const visitsOf = async (creditId) =>
    (await creditsQueries.findById(creditId)).installments.map((i) => i.next_visit_date);

  it('programar la cuota 1 muestra la fecha en las vencidas, no en las futuras', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { credit, cuotas } = await seedCredit();
    const visit = daysFromNow(3);
    await scheduleVisit(cuotas[0], admin, visit);

    expect(await visitsOf(credit.id)).toEqual([visit, visit, null, null]);
  });

  it('programar la cuota 3 (no vencida) la muestra en ella y en las vencidas, no en la 4', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { credit, cuotas } = await seedCredit();
    const visit = daysFromNow(3);
    await scheduleVisit(cuotas[2], admin, visit);

    expect(await visitsOf(credit.id)).toEqual([visit, visit, visit, null]);
  });

  it('una cuota vencida con pre-carga pendiente por todo el saldo no toma la visita programada en otra cuota', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { credit, cuotas } = await seedCredit();
    await createPendingPaymentFixture({ installment_id: cuotas[0].id, amount_received: 1000 });
    const visit = daysFromNow(3);
    await scheduleVisit(cuotas[1], admin, visit);

    expect(await visitsOf(credit.id)).toEqual([null, visit, null, null]);
  });

  it('una cuota con pre-carga parcial sigue debiendo: recibe la visita que se programa en otra cuota', async () => {
    const { credit, cuotas } = await seedCredit();
    const partialVisit = daysFromNow(2);
    await createPendingPaymentFixture({
      installment_id: cuotas[0].id,
      amount_received: 300,
      next_visit_date: partialVisit,
    });

    expect(await visitsOf(credit.id)).toEqual([partialVisit, partialVisit, null, null]);

    // Una visita posterior en otra cuota también alcanza a la cuota con pre-carga parcial.
    const admin = await createUserFixture({ role: 'ADMIN' });
    const later = daysFromNow(6);
    await pool.query(
      `INSERT INTO collection_attempts
         (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes, created_at)
       VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'reprogramada', NOW() + INTERVAL '1 minute')`,
      [cuotas[1].id, admin.id, later],
    );
    expect(await visitsOf(credit.id)).toEqual([later, later, null, null]);
  });

  it('una cuota que vence hoy muestra la visita del cliente', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const credit = await createCreditFixture();
    const make = (number, due, status) =>
      createInstallmentFixture({
        credit_id: credit.id,
        installment_number: number,
        due_date: due,
        original_amount: 1000,
        amount_paid: 0,
        status,
      });
    const overdue = await make(1, daysAgo(7), 'OVERDUE');
    await make(2, today(), 'PENDING');
    const visit = daysFromNow(3);
    await scheduleVisit(overdue, admin, visit);

    expect(await visitsOf(credit.id)).toEqual([visit, visit]);
  });
});
