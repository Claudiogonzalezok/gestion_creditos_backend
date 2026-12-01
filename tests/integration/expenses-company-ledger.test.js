// Issue #50 — editar/eliminar un gasto COMPANY ajusta el saldo de la Caja
// General (cash_accounts.current_balance) con un movimiento compensatorio
// ADJUSTMENT, sin permitir saldo negativo. Los gastos DAILY (caja operativa)
// no tocan la Caja General.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const expensesService = require('../../src/modules/expenses/expenses.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

const generalAccount = async () => {
  const r = await pool.query(
    `SELECT id, current_balance::float8 AS current_balance
       FROM cash_accounts WHERE type = 'GENERAL_CASH' AND is_active = TRUE
      ORDER BY created_at LIMIT 1`,
  );
  return r.rows[0];
};

const setGeneralBalance = async (amount) => {
  const acc = await generalAccount();
  await pool.query(`UPDATE cash_accounts SET current_balance = $2 WHERE id = $1`, [acc.id, amount]);
};

const adjustmentsFor = async (expenseId) => {
  const r = await pool.query(
    `SELECT direction, amount::float8 AS amount
       FROM cash_account_movements
      WHERE movement_type = 'ADJUSTMENT' AND reference_type = 'EXPENSE' AND reference_id = $1
      ORDER BY created_at`,
    [expenseId],
  );
  return r.rows;
};

const companyExpense = (admin, amount) =>
  expensesService.create(
    {
      amount,
      description: 'proveedor',
      expense_date: today(),
      payment_method: 'CASH',
      source: 'COMPANY',
    },
    asUser(admin),
  );

describe('#50 — gastos COMPANY ajustan la Caja General', () => {
  it('editar el monto hacia arriba descuenta la diferencia del saldo', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(1000);
    const expense = await companyExpense(admin, 200);
    expect((await generalAccount()).current_balance).toBe(800);

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 350,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    expect(updated.amount).toBe(350);
    expect((await generalAccount()).current_balance).toBe(650);
    expect(await adjustmentsFor(expense.id)).toEqual([{ direction: 'OUT', amount: 150 }]);
  });

  it('editar el monto hacia abajo devuelve la diferencia al saldo', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(1000);
    const expense = await companyExpense(admin, 200);

    await expensesService.update(
      expense.id,
      {
        amount: 120,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    expect((await generalAccount()).current_balance).toBe(880);
    expect(await adjustmentsFor(expense.id)).toEqual([{ direction: 'IN', amount: 80 }]);
  });

  it('editar sin cambiar el monto no genera movimiento', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(1000);
    const expense = await companyExpense(admin, 200);

    await expensesService.update(
      expense.id,
      {
        amount: 200,
        description: 'otra descripción',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    expect((await generalAccount()).current_balance).toBe(800);
    expect(await adjustmentsFor(expense.id)).toEqual([]);
  });

  it('editar por encima del saldo disponible responde 409 y no cambia nada', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(300);
    const expense = await companyExpense(admin, 200);

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 500,
          description: 'proveedor',
          expense_date: today(),
          payment_method: 'CASH',
        },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'INSUFFICIENT_BALANCE' });

    expect((await generalAccount()).current_balance).toBe(100);
    const r = await pool.query(`SELECT amount::float8 AS amount FROM expenses WHERE id = $1`, [
      expense.id,
    ]);
    expect(r.rows[0].amount).toBe(200);
  });

  it('eliminar devuelve el monto completo al saldo', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(1000);
    const expense = await companyExpense(admin, 200);

    await expensesService.cancel(expense.id, { reason: 'error de carga' }, asUser(admin));

    expect((await generalAccount()).current_balance).toBe(1000);
    expect(await adjustmentsFor(expense.id)).toEqual([{ direction: 'IN', amount: 200 }]);
  });

  it('no romper: editar un gasto DAILY no toca la Caja General', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await setGeneralBalance(1000);
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await expensesService.create(
      {
        amount: 100,
        description: 'gasto caja',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 175,
        description: 'gasto caja',
        expense_date: today(),
        payment_method: 'CASH',
      },
      asUser(admin),
    );
    await expensesService.cancel(expense.id, { reason: 'error de carga' }, asUser(admin));

    expect(updated.amount).toBe(175);
    expect((await generalAccount()).current_balance).toBe(1000);
    expect(await adjustmentsFor(expense.id)).toEqual([]);
  });
});

// Fix A — el cambio de medio de pago de un gasto COMPANY mueve el saldo por
// medio de la Caja General (no solo el delta de monto con el medio nuevo).
describe('A — gastos COMPANY: cambio de medio ajusta el saldo por medio', () => {
  const { withTransaction } = require('../../src/utils/transaction');
  const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');

  // Fondea la Caja General con movimientos reales por medio (los saldos por
  // medio salen de cash_account_movements, no del cache).
  const fund = async (admin, { cash, transfer }) => {
    const acc = await generalAccount();
    await pool.query(`UPDATE cash_accounts SET current_balance = 0 WHERE id = $1`, [acc.id]);
    await withTransaction((client) =>
      cashAccountsService.insertMovementWithBalance(client, {
        cashAccountId: acc.id,
        movementType: 'ADJUSTMENT',
        direction: 'IN',
        amount: cash + transfer,
        amountCash: cash,
        amountTransfer: transfer,
        description: 'fondeo test',
        createdBy: admin.id,
      }),
    );
  };

  const balances = async () => {
    const acc = await generalAccount();
    const m = await cashAccountsService.getMethodBalances(pool, acc);
    return { current: acc.current_balance, ...m };
  };

  const movementsFor = async (expenseId) => {
    const r = await pool.query(
      `SELECT movement_type, direction, amount::float8 AS amount,
              amount_cash::float8 AS amount_cash, amount_transfer::float8 AS amount_transfer
         FROM cash_account_movements
        WHERE reference_type = 'EXPENSE' AND reference_id = $1
        ORDER BY created_at, direction`,
      [expenseId],
    );
    return r.rows;
  };

  it('100 CASH → 100 TRANSFER devuelve el efectivo y descuenta transferencia', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fund(admin, { cash: 1000, transfer: 500 });
    const expense = await companyExpense(admin, 100);

    const updated = await expensesService.update(
      expense.id,
      {
        amount: 100,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'TRANSFER',
      },
      asUser(admin),
    );

    expect(updated.payment_method).toBe('TRANSFER');
    expect(await balances()).toEqual({ current: 1400, cash_balance: 1000, transfer_balance: 400 });
    const adj = (await movementsFor(expense.id)).filter((m) => m.movement_type === 'ADJUSTMENT');
    expect(adj).toEqual(
      expect.arrayContaining([
        {
          movement_type: 'ADJUSTMENT',
          direction: 'IN',
          amount: 100,
          amount_cash: 100,
          amount_transfer: 0,
        },
        {
          movement_type: 'ADJUSTMENT',
          direction: 'OUT',
          amount: 100,
          amount_cash: 0,
          amount_transfer: 100,
        },
      ]),
    );
    expect(adj).toHaveLength(2);
  });

  it('100 CASH → 150 TRANSFER deja el efectivo intacto y 150 de transferencia OUT', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fund(admin, { cash: 1000, transfer: 500 });
    const expense = await companyExpense(admin, 100);

    await expensesService.update(
      expense.id,
      {
        amount: 150,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'TRANSFER',
      },
      asUser(admin),
    );

    expect(await balances()).toEqual({ current: 1350, cash_balance: 1000, transfer_balance: 350 });
  });

  it('eliminar tras cambiar de medio devuelve por el medio registrado', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fund(admin, { cash: 1000, transfer: 500 });
    const expense = await companyExpense(admin, 100);
    await expensesService.update(
      expense.id,
      {
        amount: 100,
        description: 'proveedor',
        expense_date: today(),
        payment_method: 'TRANSFER',
      },
      asUser(admin),
    );

    await expensesService.cancel(expense.id, { reason: 'error de carga' }, asUser(admin));

    expect(await balances()).toEqual({ current: 1500, cash_balance: 1000, transfer_balance: 500 });
  });

  it('cambio a TRANSFER sin saldo en transferencia responde 409 y no cambia nada', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fund(admin, { cash: 1000, transfer: 50 });
    const expense = await companyExpense(admin, 100);

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 100,
          description: 'proveedor',
          expense_date: today(),
          payment_method: 'TRANSFER',
        },
        asUser(admin),
      ),
    ).rejects.toMatchObject({ status: 409 });

    expect(await balances()).toEqual({ current: 950, cash_balance: 900, transfer_balance: 50 });
    const r = await pool.query(`SELECT payment_method FROM expenses WHERE id = $1`, [expense.id]);
    expect(r.rows[0].payment_method).toBe('CASH');
  });
});
