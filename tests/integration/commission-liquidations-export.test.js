// Integración — #228: filtros por fecha de pago y comisiones para exportar en
// GET /commissions/liquidations.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

const BASE = '/api/commissions/liquidations';
let admin;
let seller;
let week;

beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
  seller = await createUserFixture({ role: 'SELLER' });
  week = 0;
});

const list = (query, user = admin) =>
  request(app)
    .get(`${BASE}${query}`)
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` });

const liquidation = async ({ userId = seller.id, paidAt = null, status = 'PAID' } = {}) => {
  const monday = new Date(Date.UTC(2026, 0, 5 + 7 * week++)).toISOString().slice(0, 10);
  const paid = status === 'PAID';
  const r = await pool.query(
    `INSERT INTO commission_liquidations
       (user_id, week_start, week_end, commissions_total, total_paid, status,
        payment_method, paid_by, paid_at)
     VALUES ($1, $2, $2, 100, 100, $3, $4, $5, $6) RETURNING id`,
    [userId, monday, status, paid ? 'CASH' : null, paid ? admin.id : null, paidAt],
  );
  return r.rows[0].id;
};

const commission = async (liquidationId, userId = seller.id) => {
  const credit = await createCreditFixture({ total_amount: 10000 });
  const r = await pool.query(
    `INSERT INTO commissions
       (user_id, credit_id, amount, status, week_start, week_end, liquidation_id)
     VALUES ($1, $2, 50, 'PAID', '2026-06-01', '2026-06-06', $3) RETURNING id`,
    [userId, credit.id, liquidationId],
  );
  return r.rows[0].id;
};

const idsOf = (res) => {
  expect(res.status).toBe(200);
  return res.body.data.map((l) => l.id).sort();
};

describe('date_from / date_to', () => {
  let ids;

  beforeEach(async () => {
    const paid = (paidAt) => liquidation({ paidAt });
    ids = {
      before: await paid('2026-06-09T23:59:59.999-03:00'),
      start: await paid('2026-06-10T00:00:00-03:00'),
      // 23:59 local del 11 es 12 en UTC.
      end: await paid('2026-06-11T23:59:59-03:00'),
      after: await paid('2026-06-12T00:00:00-03:00'),
    };
  });

  const sorted = (...keys) => keys.map((k) => ids[k]).sort();

  it('filtra por el día de Argentina, con los extremos incluidos', async () => {
    expect(idsOf(await list('?date_from=2026-06-10&date_to=2026-06-11'))).toEqual(
      sorted('start', 'end'),
    );
    expect(idsOf(await list('?date_from=2026-06-11'))).toEqual(sorted('end', 'after'));
    expect(idsOf(await list('?date_to=2026-06-10'))).toEqual(sorted('before', 'start'));
    expect(idsOf(await list('?date_from=2026-06-10&date_to=2026-06-10'))).toEqual(sorted('start'));
  });

  it('las que no tienen fecha de pago no coinciden y total_to_pay no cambia', async () => {
    await liquidation({ status: 'PENDING' });
    const res = await list('?status=PENDING&date_from=2000-01-01');
    expect(idsOf(res)).toEqual([]);
    expect(res.body.summary).toEqual({ total_to_pay: 100 });
  });

  it('los demás roles filtran solo entre las propias', async () => {
    const other = await createUserFixture({ role: 'SELLER' });
    await liquidation({ userId: other.id, paidAt: '2026-06-10T10:00:00-03:00' });
    const res = await list(`?date_from=2026-06-10&date_to=2026-06-10&user_id=${other.id}`, seller);
    expect(idsOf(res)).toEqual(sorted('start'));
  });

  it.each([
    'date_from=2026-02-30',
    'date_to=2026-13-01',
    'date_from=2026-6-1',
    'date_from=0000-01-01',
    'date_from=2026-06-10T00:00:00Z',
    'date_from=',
    'date_to=ayer',
    'date_from=2026-06-10&date_from=2026-06-11',
    'date_to=2026-06-10&date_to=2026-06-11',
    'date_from[]=2026-06-10&date_from=x',
    'date_from=2026-06-11&date_to=2026-06-10',
    'date_from=2026-06-11&date_to=2026-06-10&date_to=2026-06-12',
  ])('400 con %s', async (query) => {
    const res = await list(`?${query}`);
    expect(res.status).toBe(400);
  });
});

describe('include_commissions', () => {
  const PAID_AT = '2026-06-10T10:00:00-03:00';

  it('agrega las comisiones con la misma forma que el detalle', async () => {
    const id = await liquidation({ paidAt: PAID_AT });
    const first = await commission(id);
    const second = await commission(id);
    const unlinked = await liquidation({ paidAt: PAID_AT });
    await commission(null);

    const res = await list(`?user_id=${seller.id}&include_commissions=true`);

    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.map((l) => [l.id, l]));
    expect(byId[unlinked]).toMatchObject({ commissions: [], commissions_total: 100 });
    expect(byId[id].commissions.map((c) => c.id).sort()).toEqual([first, second].sort());
    const detail = await list(`/${id}`);
    expect(byId[id]).toEqual(detail.body.data);
    expect(res.body.summary).toEqual({ total_to_pay: 0 });
  });

  it('sin el parámetro o en false la respuesta no cambia', async () => {
    const id = await liquidation({ paidAt: PAID_AT });
    await commission(id);
    const plain = await list(`?user_id=${seller.id}`);
    const off = await list(`?user_id=${seller.id}&include_commissions=false`);
    expect(off.body).toEqual(plain.body);
    expect(plain.body.data[0]).not.toHaveProperty('commissions');
  });

  it('hace la misma cantidad de consultas con una o muchas liquidaciones', async () => {
    const add = async () => commission(await liquidation({ paidAt: PAID_AT }));
    const count = async () => {
      const spy = jest.spyOn(pool, 'query');
      const res = await list(`?user_id=${seller.id}&include_commissions=true`);
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      expect(res.status).toBe(200);
      return { calls, items: res.body.data.length };
    };
    await add();
    const one = await count();
    for (let i = 0; i < 8; i++) await add();
    const many = await count();
    expect(many).toEqual({ calls: one.calls, items: 9 });
  });

  it('solo el Admin y con user_id', async () => {
    const forbidden = await list(`?include_commissions=true&user_id=${seller.id}`, seller);
    expect(forbidden.status).toBe(403);
    expect((await list('?include_commissions=true', seller)).status).toBe(403);
    expect((await list('?include_commissions=true')).status).toBe(400);
    expect((await list('?include_commissions=false', seller)).status).toBe(200);
  });

  it.each(['1', 'TRUE', 'yes', '', 'true&include_commissions=true'])(
    '400 con include_commissions=%s',
    async (value) => {
      const res = await list(`?user_id=${seller.id}&include_commissions=${value}`);
      expect(res.status).toBe(400);
    },
  );
});
