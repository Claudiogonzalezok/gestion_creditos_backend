// #235 — historial de cambios de DNI: cada cambio real guarda el DNI anterior,
// el nuevo, quién lo hizo y cuándo; una edición sin cambio o rechazada no
// deja registro.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createCustomerFixture, createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');
const customersQueries = require('../../src/modules/customers/customers.queries');

setupTestSuite();

const put = (user, customerId, body) =>
  request(app)
    .put(`/api/customers/${customerId}`)
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` })
    .send(body);

const dniChanges = async () => {
  const { rows } = await pool.query(
    `SELECT customer_id, old_dni, new_dni, performed_by, created_at
     FROM customer_dni_changes ORDER BY created_at, id`,
  );
  return rows;
};

const storedDni = async (customerId) =>
  (await pool.query('SELECT dni FROM customers WHERE id = $1', [customerId])).rows[0].dni;

/**
 * Espera hasta que alguna sesión de Postgres quede bloqueada por `pid`.
 * @param {number} pid - Backend que retiene el lock.
 */
const waitUntilBlockedBy = async (pid, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) LIMIT 1`,
      [pid],
    );
    if (r.rows.length) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Ninguna sesión quedó bloqueada por el backend ${pid}`);
};

describe('#235 — historial de cambios de DNI', () => {
  let admin;
  let seller;
  let sellerCollector;
  let collector;

  beforeEach(async () => {
    admin = await createUserFixture({ role: 'ADMIN' });
    seller = await createUserFixture({ role: 'SELLER' });
    sellerCollector = await createUserFixture({ role: 'SELLER_COLLECTOR' });
    collector = await createUserFixture({ role: 'COLLECTOR' });
  });

  it('guarda DNI anterior, nuevo y usuario de cada rol que puede editar', async () => {
    const customer = await createCustomerFixture();

    await put(admin, customer.id, { dni: '30111222' }).expect(200);
    await put(seller, customer.id, { dni: '30111333' }).expect(200);
    await put(sellerCollector, customer.id, { dni: '30111444', full_name: 'Otro' }).expect(200);

    const stored = await dniChanges();
    expect(stored.map((c) => [c.customer_id, c.old_dni, c.new_dni, c.performed_by])).toEqual([
      [customer.id, customer.dni, '30111222', admin.id],
      [customer.id, '30111222', '30111333', seller.id],
      [customer.id, '30111333', '30111444', sellerCollector.id],
    ]);
    stored.forEach((c) => expect(c.created_at).toBeInstanceOf(Date));
    expect(await storedDni(customer.id)).toBe('30111444');
  });

  it('una edición sin cambio de DNI no deja registro', async () => {
    const customer = await createCustomerFixture();

    await put(admin, customer.id, { full_name: 'Nuevo Nombre' }).expect(200);
    await put(seller, customer.id, { dni: customer.dni, phone: '3810000000' }).expect(200);

    expect(await dniChanges()).toEqual([]);
  });

  it('un 409, un 404 o un 403 no dejan registro', async () => {
    const customer = await createCustomerFixture();
    const other = await createCustomerFixture();
    await pool.query('UPDATE customers SET assigned_collector_id = $1 WHERE id = $2', [
      collector.id,
      customer.id,
    ]);

    // DNI de otro cliente.
    await put(admin, customer.id, { dni: other.dni }).expect(409);
    // Cliente que no existe.
    await put(admin, '00000000-0000-4000-8000-000000000000', { dni: '30111555' }).expect(404);
    // El vendedor no puede desasignar el cobrador, aunque mande un DNI válido.
    await put(seller, customer.id, { dni: '30111666', assigned_collector_id: null }).expect(403);
    // El cobrador puro no edita clientes.
    await put(collector, customer.id, { dni: '30111777' }).expect(403);

    expect(await dniChanges()).toEqual([]);
    expect(await storedDni(customer.id)).toBe(customer.dni);
  });

  it('con una edición en curso, registra el DNI que esa edición dejó', async () => {
    const customer = await createCustomerFixture();

    // Otra edición del DNI, todavía sin confirmar, retiene la fila.
    const tx = await pool.connect();
    let pending;
    try {
      const txPid = (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await tx.query('BEGIN');
      await tx.query(`UPDATE customers SET dni = '30222111' WHERE id = $1`, [customer.id]);

      pending = customersQueries.update(customer.id, { dni: '30222333' }, seller.id);
      // Se confirma recién cuando Postgres reporta que la segunda edición
      // quedó esperando la fila.
      await waitUntilBlockedBy(txPid);
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }

    await pending;
    expect((await dniChanges()).map((c) => [c.old_dni, c.new_dni, c.performed_by])).toEqual([
      ['30222111', '30222333', seller.id],
    ]);
    expect(await storedDni(customer.id)).toBe('30222333');
  });

  it('si la edición en curso ya dejó el mismo DNI, no registra nada', async () => {
    const customer = await createCustomerFixture();

    const tx = await pool.connect();
    let pending;
    try {
      const txPid = (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await tx.query('BEGIN');
      await tx.query(`UPDATE customers SET dni = '30333111' WHERE id = $1`, [customer.id]);

      pending = customersQueries.update(customer.id, { dni: '30333111' }, admin.id);
      await waitUntilBlockedBy(txPid);
      await tx.query('COMMIT');
    } finally {
      tx.release();
    }

    await pending;
    expect(await dniChanges()).toEqual([]);
  });
});
