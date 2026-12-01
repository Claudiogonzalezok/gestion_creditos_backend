// Integración — #128: fondear la caja del día desde Caja General.
//
// POST /api/cash-sessions/:id/funding baja Caja General (OUT SESSION_FUNDING,
// en el medio elegido) y sube el disponible de la caja del día en la misma
// transacción. A diferencia de la apertura o del ingreso manual, no es capital
// nuevo: al cerrar, lo que vuelve como DROP_IN no infla el total.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const { randomUUID } = require('crypto');
const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const {
  computeAvailableCash,
  computeExpectedTransfer,
} = require('../../src/modules/cashSessions/cashSessions.calculations');
const creditsService = require('../../src/modules/credits/credits.service');
const reportsQueries = require('../../src/modules/reports/reports.queries');

preserveTable('interest_rates');
setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });
const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

let admin;
let acc;

/** Caja General con el efectivo y la transferencia indicados. */
const seedGeneral = async (cash, transfer) => {
  await cashAccountsService.registerMovement(
    acc.id,
    { movementType: 'MANUAL_INCOME', amount_cash: cash, amount_transfer: transfer },
    asUser(admin),
  );
};

const sessionAvailable = async (sessionId) => {
  const session = await cashSessionsQueries.findById(sessionId);
  const totals = await cashSessionsQueries.computeSessionTotals(sessionId);
  return { cash: computeAvailableCash(session, totals), transfer: computeExpectedTransfer(totals) };
};

const fund = (sessionId, body) =>
  request(app).post(`/api/cash-sessions/${sessionId}/funding`).set(auth(admin)).send(body);

const countFundingMovements = async () =>
  (
    await pool.query(
      `SELECT COUNT(*)::int AS n FROM cash_account_movements WHERE movement_type = 'SESSION_FUNDING'`,
    )
  ).rows[0].n;

beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
  acc = await cashAccountsQueries.findGeneralCashAccount();
});

describe('POST /api/cash-sessions/:id/funding — fondeo desde Caja General (#128)', () => {
  it('efectivo: baja Caja General y sube la caja del día en el mismo monto; el capital no cambia', async () => {
    await seedGeneral(5000, 1000);
    const session = await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const generalBefore = (await cashAccountsService.getBalance(acc.id)).current_balance;

    const res = await fund(session.id, { amount: 3000, payment_method: 'CASH' });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      cash_session_id: session.id,
      source: 'GENERAL_CASH',
      amount: 3000,
      amount_cash: 3000,
      amount_transfer: 0,
    });
    const bal = await cashAccountsService.getBalance(acc.id);
    expect(bal).toMatchObject({
      current_balance: 3000,
      cash_balance: 2000,
      transfer_balance: 1000,
    });
    expect(await sessionAvailable(session.id)).toEqual({ cash: 3200, transfer: 0 });
    // Capital total (Caja General + caja del día) igual que antes del fondeo.
    expect(bal.current_balance + 3200).toBe(generalBefore + 200);

    const movement = await cashAccountsQueries.findMovementByReference({
      referenceType: 'CASH_SESSION_FUNDING',
      referenceId: res.body.data.id,
      movementType: 'SESSION_FUNDING',
    });
    expect(movement).toMatchObject({
      direction: 'OUT',
      amount: 3000,
      amount_cash: 3000,
      amount_transfer: 0,
    });
  });

  it('transferencia: sale del saldo en transferencia y suma al esperado en transferencia', async () => {
    await seedGeneral(5000, 1000);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));

    const res = await fund(session.id, { amount: 800, payment_method: 'TRANSFER' });

    expect(res.status).toBe(201);
    expect(await cashAccountsService.getBalance(acc.id)).toMatchObject({
      cash_balance: 5000,
      transfer_balance: 200,
    });
    expect(await sessionAvailable(session.id)).toEqual({ cash: 0, transfer: 800 });
  });

  it.each([
    ['CASH', 1200, 'INSUFFICIENT_CASH'],
    ['TRANSFER', 600, 'INSUFFICIENT_TRANSFER'],
  ])(
    'sin saldo suficiente en %s → 409 %s y no cambia ninguna de las dos cajas',
    async (method, amount, code) => {
      await seedGeneral(1000, 500);
      const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));

      const res = await fund(session.id, { amount, payment_method: method });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(code);
      expect((await cashAccountsService.getBalance(acc.id)).current_balance).toBe(1500);
      expect(await sessionAvailable(session.id)).toEqual({ cash: 0, transfer: 0 });
      expect(await countFundingMovements()).toBe(0);
    },
  );

  it('reintento con el mismo client_request_id → devuelve el mismo fondeo y no debita dos veces', async () => {
    await seedGeneral(5000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const body = { amount: 1000, payment_method: 'CASH', client_request_id: randomUUID() };

    const first = await fund(session.id, body);
    const second = await fund(session.id, body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect((await cashAccountsService.getBalance(acc.id)).current_balance).toBe(4000);
    expect(await sessionAvailable(session.id)).toEqual({ cash: 1000, transfer: 0 });
    expect(await countFundingMovements()).toBe(1);
  });

  it('caja que no está OPEN → 409 y Caja General no cambia', async () => {
    await seedGeneral(5000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    await cashSessionsService.close(
      session.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 0 }] },
      asUser(admin),
    );

    const res = await fund(session.id, { amount: 1000, payment_method: 'CASH' });

    expect(res.status).toBe(409);
    expect((await cashAccountsService.getBalance(acc.id)).current_balance).toBe(5000);
  });

  it.each([
    [{ amount: 0, payment_method: 'CASH' }],
    [{ amount: 100, payment_method: 'CHEQUE' }],
    [{ amount: 100 }],
    [{ amount: 100, payment_method: 'CASH', client_request_id: 'no-es-uuid' }],
  ])('body inválido %p → 400', async (body) => {
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const res = await fund(session.id, body);
    expect(res.status).toBe(400);
  });

  it('aparece en los movimientos de la caja del día y en el libro de Caja General', async () => {
    await seedGeneral(5000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const res = await fund(session.id, {
      amount: 700,
      payment_method: 'CASH',
      notes: 'Para préstamos',
    });

    const sessionMovements = await cashSessionsService.getSessionMovements(session.id);
    expect(sessionMovements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: res.body.data.id,
          tipo: 'INGRESO',
          monto: 700,
          concepto: 'Fondeo desde Caja General · Para préstamos',
        }),
      ]),
    );

    const ledger = await request(app)
      .get(`/api/cash-accounts/${acc.id}/movements?movement_type=SESSION_FUNDING`)
      .set(auth(admin));
    expect(ledger.status).toBe(200);
    expect(JSON.stringify(ledger.body)).toContain('SESSION_FUNDING');
  });

  it('el ingreso manual de siempre sigue siendo capital nuevo (source MANUAL)', async () => {
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const income = await cashSessionsService.addManualIncome(
      session.id,
      { amount: 100, payment_method: 'CASH', description: 'Aporte del dueño' },
      asUser(admin),
    );
    expect(income.source).toBe('MANUAL');
    expect(await countFundingMovements()).toBe(0);
  });

  it('ida y vuelta fondeo → préstamo → cierre: Caja General termina con lo que tenía menos el préstamo', async () => {
    await pool.query(
      `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 2`,
    );
    await pool.query(
      `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
       VALUES ('WEEKLY', 2, 0, 999999999, 0.1, TRUE)`,
    );
    await seedGeneral(50000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));

    expect((await fund(session.id, { amount: 40000, payment_method: 'CASH' })).status).toBe(201);

    const loan = await createCreditFixture({
      type: 'LOAN',
      status: 'PENDING_APPROVAL',
      total_amount: 30000,
      installments_count: 2,
      payment_frequency: 'WEEKLY',
      approved_at: null,
    });
    await creditsService.approve(loan.id, admin.id);
    expect(await sessionAvailable(session.id)).toEqual({ cash: 10000, transfer: 0 });

    await cashSessionsService.close(
      session.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 10000 }] },
      asUser(admin),
    );

    // 50000 - 40000 (fondeo) + 10000 (vuelve al cierre) = 50000 - 30000 (préstamo).
    expect(await cashAccountsService.getBalance(acc.id)).toMatchObject({
      current_balance: 20000,
      cash_balance: 20000,
    });
  });

  it('reintento con el UUID de la caja en mayúsculas → sigue siendo el mismo fondeo (200)', async () => {
    await seedGeneral(5000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const body = { amount: 1000, payment_method: 'CASH', client_request_id: randomUUID() };

    const first = await fund(session.id.toUpperCase(), body);
    const second = await fund(session.id.toUpperCase(), body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(await countFundingMovements()).toBe(1);
  });

  it.each([
    [{ amount: 2000, payment_method: 'CASH' }],
    [{ amount: 1000, payment_method: 'TRANSFER' }],
  ])(
    'reintento con el mismo client_request_id pero otro monto o medio %p → 409 CLIENT_REQUEST_ID_MISMATCH',
    async (changed) => {
      await seedGeneral(5000, 5000);
      const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
      const clientRequestId = randomUUID();
      await fund(session.id, {
        amount: 1000,
        payment_method: 'CASH',
        client_request_id: clientRequestId,
      });

      const res = await fund(session.id, { ...changed, client_request_id: clientRequestId });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('CLIENT_REQUEST_ID_MISMATCH');
      expect(await countFundingMovements()).toBe(1);
    },
  );

  it('reportes: el fondeo va en su propio rubro y no se suma a ingresos manuales ni a cobranzas', async () => {
    await seedGeneral(5000, 0);
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    expect((await fund(session.id, { amount: 4000, payment_method: 'CASH' })).status).toBe(201);
    await cashSessionsService.addManualIncome(
      session.id,
      { amount: 100, payment_method: 'CASH', description: 'Aporte del dueño' },
      asUser(admin),
    );

    const report = await reportsQueries.getCashMovementsReport(session.id);
    expect(report.summary).toMatchObject({ total_fundings: 4000, total_manual_incomes: 100 });
    expect(report.rows.filter((r) => r.type === 'FONDEO')).toHaveLength(1);

    const totals = await cashSessionsQueries.computeSessionTotals(session.id);
    expect(totals).toMatchObject({
      collections_fundings_cash: 4000,
      collections_fundings_transfer: 0,
    });

    const movements = await cashSessionsService.getSessionMovements(session.id);
    expect(
      movements
        .map((m) => m.source)
        .filter(Boolean)
        .sort(),
    ).toEqual(['GENERAL_CASH', 'MANUAL']);

    await cashSessionsService.close(
      session.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 4100 }] },
      asUser(admin),
    );
    const listed = (await cashSessionsQueries.findAll({})).find((s) => s.id === session.id);
    expect(listed.summary).toMatchObject({
      collections: 0,
      manual_incomes: 100,
      fundings: 4000,
      difference: 0,
    });
    const { rows } = await pool.query(`SELECT closure_snapshot FROM cash_sessions WHERE id = $1`, [
      session.id,
    ]);
    expect(rows[0].closure_snapshot.collections).toMatchObject({
      manual_incomes: { cash: 100, transfer: 0 },
      fundings: { cash: 4000, transfer: 0 },
    });
    expect(rows[0].closure_snapshot.expected.cash).toBe(4100);
  });
});
