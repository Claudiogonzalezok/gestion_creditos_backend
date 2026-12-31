// Integración — #228: el circuito de un paso y lo que lo sostenía ya no existen.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

describe('rutas quitadas', () => {
  it.each([
    ['post', '/api/commissions/liquidate'],
    ['get', '/api/commissions/weekly-summary'],
  ])('%s %s responde 404 al Admin', async (method, url) => {
    const admin = await createUserFixture({ role: 'ADMIN' });

    const client = request(app);

    const res = await client[method](url)
      .set({ Authorization: `Bearer ${generateInternalToken(admin)}` })
      .send({ user_id: admin.id, payment_method: 'CASH' });

    expect(res.status).toBe(404);
  });
});

describe('migración 066', () => {
  it('no quedan el trigger ni la función de la semana del sueldo', async () => {
    const triggers = await pool.query(
      `SELECT 1 FROM pg_trigger WHERE tgname = 'trg_comm_liq_legacy_salary_week'`,
    );
    const functions = await pool.query(
      `SELECT 1 FROM pg_proc WHERE proname = 'fill_legacy_salary_week_start'`,
    );

    expect([triggers.rows, functions.rows]).toEqual([[], []]);
  });

  it('un pago con sueldo y sin semana, como el del código anterior, se rechaza', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const seller = await createUserFixture({ role: 'SELLER' });

    await expect(
      pool.query(
        `INSERT INTO commission_liquidations
           (user_id, week_start, week_end, commissions_total, salary_amount,
            total_paid, payment_method, paid_by, paid_at)
         VALUES ($1, '2020-01-06', '2020-01-11', 0, 1000, 1000, 'CASH', $2, NOW())`,
        [seller.id, admin.id],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'commission_liquidations_salary_week_check',
    });
  });
});
