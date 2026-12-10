// #222 — aviso al programar una visita: cuántas cuotas VENCIDAS del cliente,
// aparte de la que se gestiona, toman la fecha de la visita, de todos sus
// créditos ACTIVE. Las que todavía no vencen no se cuentan: el aviso no habla de
// ellas, aunque la regla las cubra cuando venzan antes de la visita. Las cuotas con
// pre-cargas PENDING por todo su saldo no cuentan: conservan su propia visita.
// Una pre-carga parcial sí cuenta, porque la cuota sigue debiendo.

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
  createUserFixture,
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { today, daysAgo, daysFromNow } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

const coverage = (user, installmentId, date) =>
  request(app)
    .get('/api/collection-attempts/visit-coverage')
    .query({ installment_id: installmentId, date })
    .set(auth(user));

const inst = (credit, number, due, overrides = {}) =>
  createInstallmentFixture({
    credit_id: credit.id,
    installment_number: number,
    due_date: due,
    original_amount: 1000,
    amount_paid: 0,
    status: 'OVERDUE',
    ...overrides,
  });

/**
 * Cliente con dos créditos ACTIVE:
 *   A: cuota 1 vencida, 2 vencida, 3 vence en 3 días, 4 vence en 20 días.
 *   B: cuota 1 vencida, cuota 2 vencida con pre-carga PENDING por todo el saldo,
 *      cuota 3 vencida con pre-carga PENDING parcial (sí cuenta).
 *   C (SETTLED): cuota vencida que no cuenta.
 */
const seedCustomer = async (collector) => {
  const customer = await createCustomerFixture();
  await pool.query(`UPDATE customers SET assigned_collector_id = $1 WHERE id = $2`, [
    collector.id,
    customer.id,
  ]);
  const creditA = await createCreditFixture({ customer_id: customer.id });
  const creditB = await createCreditFixture({ customer_id: customer.id });
  const creditC = await createCreditFixture({ customer_id: customer.id, status: 'SETTLED' });
  const a1 = await inst(creditA, 1, daysAgo(20));
  const a2 = await inst(creditA, 2, daysAgo(10));
  const a3 = await inst(creditA, 3, daysFromNow(3), { status: 'PENDING' });
  const a4 = await inst(creditA, 4, daysFromNow(20), { status: 'PENDING' });
  const b1 = await inst(creditB, 1, daysAgo(5));
  const b2 = await inst(creditB, 2, daysAgo(2));
  await createPendingPaymentFixture({
    installment_id: b2.id,
    collector_id: collector.id,
    amount_received: 1000,
  });
  const b3 = await inst(creditB, 3, daysAgo(1));
  await createPendingPaymentFixture({
    installment_id: b3.id,
    collector_id: collector.id,
    amount_received: 300,
  });
  await inst(creditC, 1, daysAgo(30));
  return { customer, a1, a2, a3, a4, b1, b2, b3 };
};

describe('#222 — GET /collection-attempts/visit-coverage', () => {
  it('cuenta las otras vencidas, en todos los créditos ACTIVE', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { a1 } = await seedCustomer(collector);
    const visit = daysFromNow(5);

    const res = await coverage(admin, a1.id, visit);

    expect(res.status).toBe(200);
    // a2, b1 y b3 (pre-carga parcial) vencidas. a1 es la gestionada, b2 tiene
    // pre-carga por todo el saldo y C no está ACTIVE. a3 y a4 no vencieron.
    expect(res.body.data).toEqual({
      visit_date: visit,
      overdue_installments: 3,
      credits_count: 2,
    });
  });

  it('programar una cuota no vencida cuenta las vencidas del cliente', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { a3 } = await seedCustomer(collector);

    const res = await coverage(admin, a3.id, today());

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      visit_date: today(),
      overdue_installments: 4,
      credits_count: 2,
    });
  });

  it('crédito sin vencidas: programar la última cuota no cuenta las anteriores no vencidas', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const credit = await createCreditFixture();
    const pending = { status: 'PENDING' };
    await inst(credit, 1, daysFromNow(2), pending);
    await inst(credit, 2, daysFromNow(9), pending);
    const last = await inst(credit, 3, daysFromNow(16), pending);

    const res = await coverage(admin, last.id, daysFromNow(20));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      visit_date: daysFromNow(20),
      overdue_installments: 0,
      credits_count: 0,
    });
  });

  it('credits_count cuenta solo los créditos con vencidas', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const customer = await createCustomerFixture();
    const withOverdue = await createCreditFixture({ customer_id: customer.id });
    const onlyFuture = await createCreditFixture({ customer_id: customer.id });
    const target = await inst(withOverdue, 1, daysAgo(10));
    await inst(withOverdue, 2, daysAgo(3));
    await inst(onlyFuture, 1, daysFromNow(2), { status: 'PENDING' });

    const res = await coverage(admin, target.id, daysFromNow(5));

    expect(res.body.data).toMatchObject({ overdue_installments: 1, credits_count: 1 });
  });

  it('el cobrador consulta su cartera, no la de otro', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const other = await createUserFixture({ role: 'COLLECTOR' });
    const { a1 } = await seedCustomer(collector);

    expect((await coverage(collector, a1.id, daysFromNow(5))).status).toBe(200);
    expect((await coverage(other, a1.id, daysFromNow(5))).status).toBe(403);
  });

  it('vendedor y mixto consultan cualquier cliente', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const seller = await createUserFixture({ role: 'SELLER' });
    const mixed = await createUserFixture({ role: 'SELLER_COLLECTOR' });
    const { a1 } = await seedCustomer(collector);

    expect((await coverage(seller, a1.id, daysFromNow(5))).status).toBe(200);
    expect((await coverage(mixed, a1.id, daysFromNow(5))).status).toBe(200);
  });

  it('cuota inexistente → 404', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });

    const res = await coverage(admin, require('crypto').randomUUID(), daysFromNow(5));
    expect(res.status).toBe(404);
  });

  it('cuota que no es UUID → 400, con el error en installment_id', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });

    const res = await coverage(admin, 'no-es-uuid', daysFromNow(5));
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e) => e.field)).toEqual(['installment_id']);
  });

  it('fecha mal formada → 400, con el error en date', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });

    const res = await coverage(admin, require('crypto').randomUUID(), 'mañana');
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e) => e.field)).toEqual(['date']);
  });

  it('una cuota que vence hoy cuenta: la visita del cliente también la cubre (#219)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const credit = await createCreditFixture();
    const target = await inst(credit, 1, daysAgo(7));
    await inst(credit, 2, today(), { status: 'PENDING' });
    await inst(credit, 3, daysFromNow(7), { status: 'PENDING' });

    const res = await coverage(admin, target.id, daysFromNow(3));

    expect(res.body.data).toMatchObject({ overdue_installments: 1, credits_count: 1 });
  });
});
