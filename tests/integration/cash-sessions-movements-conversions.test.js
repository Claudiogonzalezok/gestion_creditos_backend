// Integración — #150: equivalentes V4 de endpoints legacy de cashRegister.
//   GET  /api/cash-sessions/:id/movements  (antes /api/cash-register/sessions/:id/movements)
//   POST /api/cash-sessions/conversions    (antes /api/cash-register/conversions)

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createPendingPaymentFixture } = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');

setupTestSuite();

let admin;

const auth = () => ({ Authorization: `Bearer ${generateInternalToken(admin)}` });

/** Abre la caja de la jornada con el efectivo inicial indicado. */
const openSession = (cash = 0) =>
  cashSessionsService.open({ opening_amount: cash }, { id: admin.id, role: admin.role });

beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
});

describe('GET /api/cash-sessions/:id/movements', () => {
  it('devuelve cobro y gasto de la caja con el shape de la vista de jornada', async () => {
    const session = await openSession(1000);

    const payment = await createPendingPaymentFixture({ amount_received: 250 });
    await pool.query(
      `UPDATE payments SET status = 'APPROVED', approved_by = $1,
              approved_at = NOW(), cash_session_id = $2
       WHERE id = $3`,
      [admin.id, session.id, payment.id],
    );

    const cat = await pool.query(
      `INSERT INTO expense_categories (name, active) VALUES ($1, TRUE) RETURNING id`,
      [`qa-${Date.now()}-${Math.random()}`],
    );
    const exp = await request(app).post('/api/expenses').set(auth()).send({
      amount: 100,
      description: 'gasto qa',
      expense_date: today(),
      payment_method: 'CASH',
      category_id: cat.rows[0].id,
    });
    expect(exp.status).toBe(201);

    const res = await request(app).get(`/api/cash-sessions/${session.id}/movements`).set(auth());

    expect(res.status).toBe(200);
    const rows = res.body.data;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'id',
          'concepto',
          'fecha_hora',
          'responsable',
          'tipo',
          'monto',
          'metodo_pago',
          'credit_id',
          'monto_efectivo',
          'monto_transferencia',
          // Origen del ingreso manual (MANUAL / GENERAL_CASH, #128); null en el resto.
          'source',
        ].sort(),
      );
    }
    const ingreso = rows.find((r) => r.tipo === 'INGRESO');
    expect(ingreso).toMatchObject({
      id: payment.id,
      monto: 250,
      metodo_pago: 'EFECTIVO',
      monto_efectivo: 250,
      monto_transferencia: 0,
      responsable: admin.full_name,
    });
    expect(ingreso.credit_id).toEqual(expect.any(String));
    const egreso = rows.find((r) => r.tipo === 'EGRESO');
    expect(egreso).toMatchObject({
      concepto: 'gasto qa',
      monto: 100,
      metodo_pago: 'EFECTIVO',
      credit_id: null,
      monto_efectivo: 100,
      monto_transferencia: 0,
    });

    // El endpoint legacy delega en la misma consulta.
    const legacy = await request(app)
      .get(`/api/cash-register/sessions/${session.id}/movements`)
      .set(auth());
    expect(legacy.status).toBe(200);
    expect(legacy.body.data).toEqual(rows);
  });

  it('id inválido → 400', async () => {
    const res = await request(app).get('/api/cash-sessions/no-uuid/movements').set(auth());
    expect(res.status).toBe(400);
  });
});

describe('POST /api/cash-sessions/conversions', () => {
  const convert = (body) =>
    request(app).post('/api/cash-sessions/conversions').set(auth()).send(body);

  it('DAILY: imputa la conversión a la caja activa de la jornada', async () => {
    const session = await openSession(500);
    const res = await convert({
      criteria: 'DAILY',
      source_method: 'CASH',
      amount: 200,
      notes: 'qa',
      register_date: '2000-01-01', // #119: se ignora
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      criteria: 'DAILY',
      source_method: 'CASH',
      target_method: 'TRANSFER',
      amount: 200,
      cash_session_id: session.id,
    });
    expect(res.body.data.register_date).not.toBe('2000-01-01');

    const totals = await pool.query(
      `SELECT COUNT(*)::int AS n FROM cash_conversions WHERE cash_session_id = $1`,
      [session.id],
    );
    expect(totals.rows[0].n).toBe(1);
  });

  it('DAILY: monto mayor al efectivo disponible → 409 INSUFFICIENT_CASH', async () => {
    await openSession(100);
    const res = await convert({
      criteria: 'DAILY',
      source_method: 'CASH',
      amount: 500,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_CASH');
  });

  it('COMPANY: convierte sobre Caja General sin caja operativa', async () => {
    const acc = await cashAccountsQueries.findGeneralCashAccount();
    await cashAccountsService.registerMovement(
      acc.id,
      { movementType: 'MANUAL_INCOME', amount_cash: 1000, amount_transfer: 0 },
      { id: admin.id, role: admin.role },
    );
    const res = await convert({
      criteria: 'COMPANY',
      source_method: 'CASH',
      amount: 400,
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      criteria: 'COMPANY',
      target_method: 'TRANSFER',
      amount: 400,
      cash_session_id: null,
    });
    const bal = await cashAccountsService.getBalance(acc.id);
    expect(bal).toMatchObject({ cash_balance: 600, transfer_balance: 400 });
  });

  it('COMPANY: monto mayor al saldo de Caja General → 409 INSUFFICIENT_BALANCE', async () => {
    const acc = await cashAccountsQueries.findGeneralCashAccount();
    const res = await convert({
      criteria: 'COMPANY',
      source_method: 'CASH',
      amount: acc.current_balance + 1000,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_BALANCE');
  });

  it('body inválido → 400', async () => {
    const res = await convert({ criteria: 'X', source_method: 'CASH', amount: 1 });
    expect(res.status).toBe(400);
  });
});
