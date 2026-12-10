// #222 — aviso al programar una visita: cuántas cuotas del cliente, aparte de la
// que se gestiona, quedarían cubiertas por una visita en esa fecha (vencidas y
// las que vencen hasta la visita), de todos sus créditos ACTIVE. Las cuotas con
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
  it('cuenta las otras vencidas y las que vencen hasta la visita, en todos los créditos ACTIVE', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { a1 } = await seedCustomer(collector);
    const visit = daysFromNow(5);

    const res = await coverage(admin, a1.id, visit);

    expect(res.status).toBe(200);
    // a2, b1 y b3 (pre-carga parcial) vencidas. a1 es la gestionada, b2 tiene
    // pre-carga por todo el saldo y C no está ACTIVE. a3 vence antes de la
    // visita; a4, después.
    expect(res.body.data).toEqual({
      visit_date: visit,
      overdue_installments: 3,
      upcoming_installments: 1,
      credits_count: 2,
    });
  });

  it('una visita para hoy no suma cuotas futuras', async () => {
    const collector = await createUserFixture({ role: 'COLLECTOR' });
    const admin = await createUserFixture({ role: 'ADMIN' });
    const { a3 } = await seedCustomer(collector);

    const res = await coverage(admin, a3.id, today());

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      overdue_installments: 4,
      upcoming_installments: 0,
      credits_count: 2,
    });
  });

  it('sin otras cuotas cubiertas devuelve ceros', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const credit = await createCreditFixture();
    const only = await inst(credit, 1, daysFromNow(10), { status: 'PENDING' });

    const res = await coverage(admin, only.id, daysFromNow(3));

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      overdue_installments: 0,
      upcoming_installments: 0,
      credits_count: 0,
    });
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

  it('cuota inexistente → 404; parámetros inválidos → 400', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });

    const missing = await coverage(admin, require('crypto').randomUUID(), daysFromNow(5));
    expect(missing.status).toBe(404);

    const bad = await coverage(admin, 'no-es-uuid', 'mañana');
    expect(bad.status).toBe(400);
  });
});
