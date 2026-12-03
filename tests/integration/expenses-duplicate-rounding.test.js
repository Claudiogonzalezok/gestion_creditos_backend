// back #186 — El control de gastos duplicados compara el monto redondeado.
//
// expenses.amount es NUMERIC(12,2): la base guarda el monto redondeado a
// centavos. Si llega con ruido de punto flotante (11.120000000000001), el
// segundo envío idéntico tiene que chocar contra el primero igual que si el
// monto viniera limpio.

const { setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const expensesService = require('../../src/modules/expenses/expenses.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

const expenseWith = (amount) => ({
  amount,
  description: 'gasto duplicado',
  expense_date: today(),
  payment_method: 'CASH',
});

describe('back #186 — duplicado de gasto con ruido de punto flotante', () => {
  it('el segundo envío idéntico con ruido de flotante se rechaza con 409', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));

    const noisy = 10 + 112 / 100; // 11.120000000000001
    expect(String(noisy)).not.toBe('11.12');

    await expensesService.create(expenseWith(noisy), asUser(admin));
    await expect(expensesService.create(expenseWith(noisy), asUser(admin))).rejects.toMatchObject({
      status: 409,
    });
  });

  it('un monto limpio y el mismo con ruido cuentan como el mismo gasto', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));

    await expensesService.create(expenseWith(11.12), asUser(admin));
    await expect(
      expensesService.create(expenseWith(10 + 112 / 100), asUser(admin)),
    ).rejects.toMatchObject({ status: 409 });
  });
});
