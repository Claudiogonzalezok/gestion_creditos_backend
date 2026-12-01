// Fix D — un drop no puede superar el saldo disponible de la caja en su medio.
// Fix E — cerrar/reconciliar con un payment_method repetido en `declared`
// responde 400 (antes rompía el índice único → 500).

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

const generalBalance = async () => {
  const r = await pool.query(
    `SELECT current_balance::float8 AS b FROM cash_accounts
      WHERE type = 'GENERAL_CASH' AND is_active = TRUE ORDER BY created_at LIMIT 1`,
  );
  return r.rows[0].b;
};
const dropsOf = async (sessionId) => {
  const r = await pool.query(
    `SELECT amount::float8 AS amount, payment_method FROM cash_session_drops WHERE cash_session_id = $1`,
    [sessionId],
  );
  return r.rows;
};
const dropInCount = async () => {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM cash_account_movements WHERE movement_type = 'DROP_IN'`,
  );
  return r.rows[0].n;
};

describe('D — addDrop valida el saldo disponible de la caja', () => {
  it('drop CASH mayor al efectivo disponible → 409 INSUFFICIENT_CASH sin escribir nada', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const s = await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const before = await generalBalance();

    await expect(
      cashSessionsService.addDrop(s.id, { amount: 500, payment_method: 'CASH' }, asUser(admin)),
    ).rejects.toMatchObject({ status: 409, code: 'INSUFFICIENT_CASH' });

    expect(await dropsOf(s.id)).toEqual([]);
    expect(await dropInCount()).toBe(0);
    expect(await generalBalance()).toBe(before);
  });

  it('drop TRANSFER sin saldo en transferencia → 409 INSUFFICIENT_TRANSFER', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const s = await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));

    await expect(
      cashSessionsService.addDrop(s.id, { amount: 50, payment_method: 'TRANSFER' }, asUser(admin)),
    ).rejects.toMatchObject({ status: 409, code: 'INSUFFICIENT_TRANSFER' });
    expect(await dropsOf(s.id)).toEqual([]);
  });

  it('drop dentro del disponible se acepta y acredita la Caja General', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const s = await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const before = await generalBalance();

    const drop = await cashSessionsService.addDrop(
      s.id,
      { amount: 200, payment_method: 'CASH' },
      asUser(admin),
    );

    expect(Number(drop.amount)).toBe(200);
    expect(await dropsOf(s.id)).toEqual([{ amount: 200, payment_method: 'CASH' }]);
    expect(await dropInCount()).toBe(1);
    expect(await generalBalance()).toBe(before + 200);
  });
});

describe('E — declared con payment_method repetido', () => {
  let admin;
  const auth = () => ({ Authorization: `Bearer ${generateInternalToken(admin)}` });

  it.each(['close', 'reconcile'])(
    '%s con CASH duplicado → 400 y la caja no cambia',
    async (action) => {
      admin = await createUserFixture({ role: 'ADMIN' });
      const s = await cashSessionsService.open({ opening_amount: 100 }, asUser(admin));

      const res = await request(app)
        .post(`/api/cash-sessions/${s.id}/${action}`)
        .set(auth())
        .send({
          declared: [
            { payment_method: 'CASH', declared_amount: 50 },
            { payment_method: 'CASH', declared_amount: 50 },
          ],
        });

      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: 'declared' })]),
      );
      const r = await pool.query(`SELECT status FROM cash_sessions WHERE id = $1`, [s.id]);
      expect(r.rows[0].status).toBe('OPEN');
      const d = await pool.query(
        `SELECT COUNT(*)::int AS n FROM cash_session_closure_details WHERE cash_session_id = $1`,
        [s.id],
      );
      expect(d.rows[0].n).toBe(0);
    },
  );

  it('no romper: close con métodos distintos sigue funcionando', async () => {
    admin = await createUserFixture({ role: 'ADMIN' });
    const s = await cashSessionsService.open({ opening_amount: 100 }, asUser(admin));

    const res = await request(app)
      .post(`/api/cash-sessions/${s.id}/close`)
      .set(auth())
      .send({
        declared: [
          { payment_method: 'CASH', declared_amount: 100 },
          { payment_method: 'TRANSFER', declared_amount: 0 },
        ],
      });

    expect(res.status).toBe(200);
    const r = await pool.query(`SELECT status FROM cash_sessions WHERE id = $1`, [s.id]);
    expect(r.rows[0].status).toBe('CLOSED');
  });
});
