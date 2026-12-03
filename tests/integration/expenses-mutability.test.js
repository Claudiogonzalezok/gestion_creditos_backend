// Bloque S — IMP-7: expenses.update/remove respeta el cierre de la
// cash_session (no solo cash_registers legacy).
//
// Post-Fase 2, cada expense tiene cash_session_id. Cuando esa sesión pasa a
// CLOSED, el gasto queda inmutable. Antes solo se chequeaba el legacy
// cash_registers, que podía no existir aunque la caja Fase 2 estuviera cerrada.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const expensesService = require('../../src/modules/expenses/expenses.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

describe('S — IMP-7: expenses respeta cash_sessions.status', () => {
  it('update bloqueado con 409 si la cash_session está CLOSED', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));

    const expense = await expensesService.create(
      {
        amount: 200,
        description: 'gasto X',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    // Cerrar la caja del admin.
    await cashSessionsService.close(
      session.id,
      {
        declared: [{ payment_method: 'CASH', declared_amount: 800 }],
      },
      asUser(admin),
    );

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 300,
          description: 'modificado',
          payment_method: 'CASH',
        },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('remove bloqueado con 409 si la cash_session está CLOSED', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));

    const expense = await expensesService.create(
      {
        amount: 150,
        description: 'gasto Y',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    await cashSessionsService.close(
      session.id,
      {
        declared: [{ payment_method: 'CASH', declared_amount: 850 }],
      },
      asUser(admin),
    );

    await expect(
      expensesService.cancel(expense.id, { reason: 'error de carga' }, asUser(admin)),
    ).rejects.toMatchObject({
      status: 409,
    });

    // El expense sigue existiendo
    const r = await pool.query(`SELECT id FROM expenses WHERE id = $1`, [expense.id]);
    expect(r.rows.length).toBe(1);
  });

  it('update permitido con caja OPEN', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));

    const expense = await expensesService.create(
      {
        amount: 100,
        description: 'gasto Z',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 175,
        description: 'modificado OK',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );
    expect(updated.amount).toBe(175);
  });
});

// Fix B — editar un gasto DAILY revalida el saldo de la caja por medio, contando
// el monto actual del propio gasto como disponible.
describe('B — editar gasto DAILY revalida fondos de la caja', () => {
  const expenseRow = async (id) => {
    const r = await pool.query(
      `SELECT amount::float8 AS amount, payment_method FROM expenses WHERE id = $1`,
      [id],
    );
    return r.rows[0];
  };
  const dailyExpense = (admin, amount, payment_method = 'CASH') =>
    expensesService.create(
      {
        amount,
        description: 'gasto B',
        expense_date: today(),
        payment_method,
      },
      asUser(admin),
    );

  it('editar por encima del efectivo disponible responde 409 INSUFFICIENT_CASH y no cambia nada', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const expense = await dailyExpense(admin, 50);

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 5000,
          description: 'gasto B',
          expense_date: today(),
          payment_method: 'CASH',
        },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'INSUFFICIENT_CASH' });

    expect(await expenseRow(expense.id)).toEqual({ amount: 50, payment_method: 'CASH' });
  });

  it('editar hasta el efectivo disponible (contando el propio gasto) se acepta', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const expense = await dailyExpense(admin, 50);

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 200,
        description: 'gasto B',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    expect(updated.amount).toBe(200);
    expect(await expenseRow(expense.id)).toEqual({ amount: 200, payment_method: 'CASH' });
  });

  it('pasar de CASH a TRANSFER valida el saldo en transferencia (409 INSUFFICIENT_TRANSFER)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    const expense = await dailyExpense(admin, 50);

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 50,
          description: 'gasto B',
          expense_date: today(),
          payment_method: 'TRANSFER',
        },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'INSUFFICIENT_TRANSFER' });

    expect(await expenseRow(expense.id)).toEqual({ amount: 50, payment_method: 'CASH' });
  });

  it('pasar de CASH a TRANSFER con saldo en transferencia se acepta', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 200 }, asUser(admin));
    await cashSessionsService.addManualIncome(
      session.id,
      {
        amount: 80,
        payment_method: 'TRANSFER',
        description: 'saldo transfer',
        receipt_reference: 'R1',
      },
      asUser(admin),
    );
    const expense = await dailyExpense(admin, 50);

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 80,
        description: 'gasto B',
        expense_date: today(),
        payment_method: 'TRANSFER',
      },
      asUser(admin),
    );

    expect(updated.payment_method).toBe('TRANSFER');
    expect(await expenseRow(expense.id)).toEqual({ amount: 80, payment_method: 'TRANSFER' });
  });

  it('no romper: editar sin cambiar monto ni medio en una caja sin saldo extra se acepta', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 50 }, asUser(admin));
    const expense = await dailyExpense(admin, 50);

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 50,
        description: 'otra descripción',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    expect(updated.description).toBe('otra descripción');
  });
});
