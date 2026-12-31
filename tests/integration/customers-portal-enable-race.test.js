// #227 — habilitaciones concurrentes del portal: solo una puede ganar, y la
// contraseña temporal que devuelve es la que queda guardada.

const bcrypt = require('bcryptjs');
const { pool, setupTestSuite } = require('./helpers/db');
const { createCustomerFixture, createUserFixture } = require('./helpers/fixtures');
const customersService = require('../../src/modules/customers/customers.service');

setupTestSuite();

describe('#227 — carrera al habilitar el portal', () => {
  it('de 10 llamadas paralelas gana una sola y su contraseña es la guardada', async () => {
    const users = [];
    for (const role of ['ADMIN', 'SELLER', 'SELLER_COLLECTOR']) {
      users.push(await createUserFixture({ role }));
    }
    const customer = await createCustomerFixture();

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        customersService.enablePortal(customer.id, users[i % users.length]),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected.map((r) => r.reason.status)).toEqual(Array(9).fill(409));

    const {
      rows: [stored],
    } = await pool.query(
      'SELECT portal_enabled, portal_password_hash FROM customers WHERE id = $1',
      [customer.id],
    );
    expect(stored.portal_enabled).toBe(true);
    await expect(
      bcrypt.compare(fulfilled[0].value.tempPassword, stored.portal_password_hash),
    ).resolves.toBe(true);

    const { rows: events } = await pool.query(
      'SELECT action, performed_by FROM customer_portal_events WHERE customer_id = $1',
      [customer.id],
    );
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    expect(events).toEqual([{ action: 'ENABLED', performed_by: users[winner % users.length].id }]);
  });
});
