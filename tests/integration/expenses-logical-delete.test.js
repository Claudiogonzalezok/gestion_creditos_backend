// Integración — #172: los gastos se dan de baja lógica, con motivo.
//
// POST /api/expenses/:id/cancel deja la fila con status CANCELLED, quién, cuándo
// y por qué. Listados, totales y movimientos de la caja la excluyen, y en
// gastos COMPANY el ADJUSTMENT del ledger sigue apuntando a una fila que existe.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');
const { today } = require('./helpers/dates');
const expensesService = require('../../src/modules/expenses/expenses.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const {
  computeAvailableCash,
} = require('../../src/modules/cashSessions/cashSessions.calculations');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });
const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

let admin;
beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
});

const cancel = (id, body) =>
  request(app).post(`/api/expenses/${id}/cancel`).set(auth(admin)).send(body);

const dailyExpense = (amount = 100) =>
  expensesService.create(
    { amount, description: 'gasto caja', expense_date: today(), payment_method: 'CASH' },
    asUser(admin),
  );

const generalBalance = async () =>
  (
    await pool.query(
      `SELECT current_balance::float8 AS b FROM cash_accounts WHERE type = 'GENERAL_CASH' AND is_active`,
    )
  ).rows[0].b;

const expenseRow = async (id) =>
  (
    await pool.query(
      `SELECT status, cancelled_at, cancelled_by, cancellation_reason FROM expenses WHERE id = $1`,
      [id],
    )
  ).rows[0];

describe('#172 — baja lógica de gastos', () => {
  it('gasto de caja del día: queda CANCELLED con motivo y sale de totales, movimientos y listado', async () => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense(300);

    const res = await cancel(expense.id, { reason: 'cargado dos veces' });

    expect(res.status).toBe(200);
    const row = await expenseRow(expense.id);
    expect(row).toMatchObject({
      status: 'CANCELLED',
      cancelled_by: admin.id,
      cancellation_reason: 'cargado dos veces',
    });
    expect(row.cancelled_at).not.toBeNull();

    const totals = await cashSessionsQueries.computeSessionTotals(session.id);
    expect(totals.outflows_expenses_cash).toBe(0);
    expect(computeAvailableCash(session, totals)).toBe(1000);

    const movements = await cashSessionsService.getSessionMovements(session.id);
    expect(movements.map((m) => m.id)).not.toContain(expense.id);

    const list = await request(app).get('/api/expenses').set(auth(admin));
    expect(JSON.stringify(list.body)).not.toContain(expense.id);
  });

  it('gasto COMPANY: devuelve el monto a Caja General y el ajuste apunta a un gasto que existe', async () => {
    await pool.query(
      `UPDATE cash_accounts SET current_balance = 1000 WHERE type = 'GENERAL_CASH' AND is_active`,
    );
    const expense = await expensesService.create(
      {
        amount: 200,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'CASH',
        source: 'COMPANY',
      },
      asUser(admin),
    );

    expect((await cancel(expense.id, { reason: 'el proveedor no cobró' })).status).toBe(200);

    expect(await generalBalance()).toBe(1000);
    const adj = await pool.query(
      `SELECT e.status FROM cash_account_movements m
         JOIN expenses e ON e.id = m.reference_id
        WHERE m.movement_type = 'ADJUSTMENT' AND m.reference_type = 'EXPENSE' AND m.reference_id = $1`,
      [expense.id],
    );
    expect(adj.rows).toEqual([{ status: 'CANCELLED' }]);
  });

  it.each([[{}], [{ reason: '  ' }], [{ reason: 'ab' }]])(
    'sin motivo válido %p → 400 y no cambia nada',
    async (body) => {
      await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
      const expense = await dailyExpense();

      expect((await cancel(expense.id, body)).status).toBe(400);
      expect((await expenseRow(expense.id)).status).toBe('ACTIVE');
    },
  );

  it('un gasto ya anulado no se anula ni se edita de nuevo → 409 EXPENSE_CANCELLED', async () => {
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();
    await cancel(expense.id, { reason: 'error de carga' });

    const again = await cancel(expense.id, { reason: 'otra vez' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('EXPENSE_CANCELLED');

    await expect(
      expensesService.update(
        expense.id,
        { amount: 50, description: 'x', expense_date: today(), payment_method: 'CASH' },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'EXPENSE_CANCELLED' });
  });

  it('DELETE /api/expenses/:id ya no existe: la fila no se borra', async () => {
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();

    const res = await request(app).delete(`/api/expenses/${expense.id}`).set(auth(admin));

    expect(res.status).toBe(404);
    expect((await expenseRow(expense.id)).status).toBe('ACTIVE');
  });
});

describe('#179 — anulación respeta el estado de la caja y su jornada', () => {
  const setSession = (id, status) =>
    pool.query(
      `UPDATE cash_sessions SET status = $2, pending_reconciliation_at = NOW(),
              pending_reconciliation_reason = 'test' WHERE id = $1`,
      [id, status],
    );

  it('caja PENDING_RECONCILIATION (arqueo ya declarado) → 409 CASH_SESSION_NOT_OPEN', async () => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();
    await setSession(session.id, 'PENDING_RECONCILIATION');

    const res = await cancel(expense.id, { reason: 'error de carga' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CASH_SESSION_NOT_OPEN');
    expect((await expenseRow(expense.id)).status).toBe('ACTIVE');
  });

  it.each(['CLOSED', 'AUDITED'])('jornada %s → 409 BUSINESS_DAY_CLOSED', async (dayStatus) => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();
    await setSession(session.id, 'PENDING_RECONCILIATION');
    await pool.query(`UPDATE business_days SET status = $2 WHERE id = $1`, [
      session.business_day_id,
      dayStatus,
    ]);

    const res = await cancel(expense.id, { reason: 'error de carga' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BUSINESS_DAY_CLOSED');
    expect((await expenseRow(expense.id)).status).toBe('ACTIVE');
  });

  it('carrera con el cierre: espera el lock de la caja y revalida su estado', async () => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();

    // Simula un cierre en curso: bloquea la caja y la deja PENDING_RECONCILIATION.
    const closer = await pool.connect();
    let pending;
    try {
      await closer.query('BEGIN');
      await closer.query(`SELECT id FROM cash_sessions WHERE id = $1 FOR UPDATE`, [session.id]);
      pending = cancel(expense.id, { reason: 'error de carga' }).then((r) => r);
      await new Promise((r) => setTimeout(r, 300));
      await closer.query(
        `UPDATE cash_sessions SET status = 'PENDING_RECONCILIATION', pending_reconciliation_at = NOW(), pending_reconciliation_reason = 'test' WHERE id = $1`,
        [session.id],
      );
      await closer.query('COMMIT');
    } finally {
      closer.release();
    }

    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CASH_SESSION_NOT_OPEN');
    expect((await expenseRow(expense.id)).status).toBe('ACTIVE');
  });
});

describe('#193 — edición respeta el arqueo declarado, igual que la anulación', () => {
  const edit = (id) =>
    expensesService.update(
      id,
      { amount: 250, description: 'editado', expense_date: today(), payment_method: 'CASH' },
      asUser(admin),
    );
  const amountOf = async (id) =>
    (await pool.query(`SELECT amount::float8 AS a FROM expenses WHERE id = $1`, [id])).rows[0].a;

  it('caja PENDING_RECONCILIATION (arqueo ya declarado) → 409 CASH_SESSION_NOT_OPEN', async () => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();
    await pool.query(
      `UPDATE cash_sessions SET status = 'PENDING_RECONCILIATION', pending_reconciliation_at = NOW(),
              pending_reconciliation_reason = 'test' WHERE id = $1`,
      [session.id],
    );

    await expect(edit(expense.id)).rejects.toMatchObject({
      status: 409,
      code: 'CASH_SESSION_NOT_OPEN',
    });
    expect(await amountOf(expense.id)).toBe(100);
  });

  it('carrera con el cierre: espera el lock de la caja y revalida su estado', async () => {
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();

    // Simula un cierre en curso: bloquea la caja y la deja PENDING_RECONCILIATION.
    const closer = await pool.connect();
    let pending;
    try {
      await closer.query('BEGIN');
      await closer.query(`SELECT id FROM cash_sessions WHERE id = $1 FOR UPDATE`, [session.id]);
      pending = edit(expense.id).then(
        (r) => ({ ok: r }),
        (e) => ({ err: e }),
      );
      await new Promise((r) => setTimeout(r, 300));
      await closer.query(
        `UPDATE cash_sessions SET status = 'PENDING_RECONCILIATION', pending_reconciliation_at = NOW(), pending_reconciliation_reason = 'test' WHERE id = $1`,
        [session.id],
      );
      await closer.query('COMMIT');
    } finally {
      closer.release();
    }

    const res = await pending;
    expect(res.err).toMatchObject({ status: 409, code: 'CASH_SESSION_NOT_OPEN' });
    expect(await amountOf(expense.id)).toBe(100);
  });

  it('con la caja OPEN la edición sigue funcionando', async () => {
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await dailyExpense();

    await expect(edit(expense.id)).resolves.toBeDefined();
    expect(await amountOf(expense.id)).toBe(250);
  });
});
