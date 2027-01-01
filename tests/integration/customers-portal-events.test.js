// #227 — auditoría del portal: cada acción exitosa guarda quién la hizo.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createCustomerFixture, createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

const act = (user, customerId, action) =>
  request(app)
    .patch(`/api/customers/${customerId}/${action}`)
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` });

const events = async () => {
  const { rows } = await pool.query(
    `SELECT customer_id, action, performed_by, created_at
     FROM customer_portal_events ORDER BY created_at`,
  );
  return rows;
};

const createAssignedCustomer = async (collector) => {
  const customer = await createCustomerFixture();
  await pool.query('UPDATE customers SET assigned_collector_id = $1 WHERE id = $2', [
    collector.id,
    customer.id,
  ]);
  return customer;
};

describe('#227 — historial de acciones del portal', () => {
  let admin;
  let seller;
  let collector;
  let sellerCollector;

  beforeEach(async () => {
    admin = await createUserFixture({ role: 'ADMIN' });
    seller = await createUserFixture({ role: 'SELLER' });
    collector = await createUserFixture({ role: 'COLLECTOR' });
    sellerCollector = await createUserFixture({ role: 'SELLER_COLLECTOR' });
  });

  it('guarda acción, usuario y cliente de las cuatro acciones', async () => {
    const customer = await createAssignedCustomer(collector);

    await act(seller, customer.id, 'enable-portal').expect(200);
    await pool.query('UPDATE customers SET portal_locked_at = NOW() WHERE id = $1', [customer.id]);
    await act(admin, customer.id, 'unlock-portal').expect(200);
    await act(collector, customer.id, 'reset-portal-password').expect(200);
    await act(sellerCollector, customer.id, 'disable-portal').expect(200);

    const stored = await events();
    expect(stored.map((e) => [e.action, e.performed_by, e.customer_id])).toEqual([
      ['ENABLED', seller.id, customer.id],
      ['UNLOCKED', admin.id, customer.id],
      ['PASSWORD_RESET', collector.id, customer.id],
      ['DISABLED', sellerCollector.id, customer.id],
    ]);
    stored.forEach((e) => expect(e.created_at).toBeInstanceOf(Date));
  });

  it('una acción rechazada (409 o 404) no deja evento', async () => {
    const customer = await createCustomerFixture();

    await act(admin, customer.id, 'disable-portal').expect(409);
    await act(admin, customer.id, 'reset-portal-password').expect(409);
    await act(admin, customer.id, 'unlock-portal').expect(409);
    for (const action of [
      'enable-portal',
      'disable-portal',
      'reset-portal-password',
      'unlock-portal',
    ]) {
      await act(collector, customer.id, action).expect(404);
    }

    expect(await events()).toEqual([]);
  });

  it('con 30 habilitaciones simultáneas queda un solo evento, del ganador', async () => {
    const users = [admin, seller, sellerCollector];
    const customer = await createCustomerFixture();

    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) => act(users[i % 3], customer.id, 'enable-portal')),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, ...Array(29).fill(409)]);
    const winner = users[responses.findIndex((r) => r.status === 200) % 3];
    expect((await events()).map((e) => [e.action, e.performed_by])).toEqual([
      ['ENABLED', winner.id],
    ]);
  });
});
