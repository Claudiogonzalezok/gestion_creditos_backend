// Integración — edición de clientes por vendedor y mixto (issue #237).
// Con SQL real: un PUT sin assigned_collector_id no desasigna al cobrador y un
// 403 no escribe nada.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createCustomerFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

const reload = async (id) =>
  (await pool.query('SELECT address, assigned_collector_id FROM customers WHERE id = $1', [id]))
    .rows[0];

describe.each(['SELLER', 'SELLER_COLLECTOR'])('PUT /customers/:id como %s (#237)', (role) => {
  let user;
  let collector;
  let customer;

  beforeEach(async () => {
    user = await createUserFixture({ role });
    collector = await createUserFixture({ role: 'COLLECTOR' });
    customer = await createCustomerFixture();
    await pool.query('UPDATE customers SET assigned_collector_id = $1 WHERE id = $2', [
      collector.id,
      customer.id,
    ]);
  });

  const put = (body) =>
    request(app).put(`/api/customers/${customer.id}`).set(auth(user)).send(body);

  it('edita los datos y conserva el cobrador asignado', async () => {
    const res = await put({ address: 'Calle Falsa 123' });

    expect(res.status).toBe(200);
    expect(res.body.data.address).toBe('Calle Falsa 123');
    expect(await reload(customer.id)).toEqual({
      address: 'Calle Falsa 123',
      assigned_collector_id: collector.id,
    });
  });

  it('no puede desasignar el cobrador y no escribe nada (403)', async () => {
    const before = await reload(customer.id);

    const res = await put({ address: 'Calle Falsa 123', assigned_collector_id: null });

    expect(res.status).toBe(403);
    expect(await reload(customer.id)).toEqual(before);
  });
});
