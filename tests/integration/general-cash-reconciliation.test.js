// Conciliación de Caja General (#132): el reporte de movimientos tiene que
// explicar el saldo total y el saldo por método. Las conversiones COMPANY no
// generan movimiento (docs/cash-model-v4.md §1.6) pero mueven el saldo por
// método, así que el reporte las tiene que listar.

const { setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const cashRegisterService = require('../../src/modules/cashRegister/cashRegister.service');
const reportsQueries = require('../../src/modules/reports/reports.queries');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

/**
 * Carga ingresos mixtos, un egreso en efectivo y una conversión COMPANY.
 * @returns {Promise<{balance: object}>} saldo de Caja General después de cargar.
 */
const seedGeneralCash = async () => {
  const acc = await cashAccountsQueries.findGeneralCashAccount();
  const admin = await createUserFixture({ role: 'ADMIN' });
  const user = asUser(admin);
  await cashAccountsService.registerMovement(
    acc.id,
    { movementType: 'MANUAL_INCOME', amount_cash: 10000, amount_transfer: 4000 },
    user,
  );
  await cashAccountsService.registerMovement(
    acc.id,
    { movementType: 'EXPENSE', amount_cash: 1500, amount_transfer: 0, description: 'Papelería' },
    user,
  );
  await cashRegisterService.createConversion(
    { amount: 2500, source_method: 'CASH', criteria: 'COMPANY' },
    admin.id,
  );
  return { balance: await cashAccountsService.getBalance(acc.id) };
};

const signed = (r, col) => (r.direction === 'IN' ? r[col] : -r[col]);

describe('Conciliación de Caja General', () => {
  it('el reporte explica el saldo total', async () => {
    const { balance } = await seedGeneralCash();

    const report = await reportsQueries.getGeneralCashMovementsReport(today(), today());
    const listed = report.rows.reduce((acc, r) => acc + signed(r, 'amount'), 0);

    expect(listed).toBeCloseTo(balance.current_balance, 2);
  });

  it('el reporte explica el saldo por método, conversiones incluidas', async () => {
    const { balance } = await seedGeneralCash();

    const report = await reportsQueries.getGeneralCashMovementsReport(today(), today());
    const conversions = report.conversions ?? [];
    const cash =
      report.rows.reduce((acc, r) => acc + signed(r, 'amount_cash'), 0) +
      conversions.reduce((acc, c) => acc + c.amount_cash, 0);
    const transfer =
      report.rows.reduce((acc, r) => acc + signed(r, 'amount_transfer'), 0) +
      conversions.reduce((acc, c) => acc + c.amount_transfer, 0);

    expect(cash).toBeCloseTo(balance.cash_balance, 2);
    expect(transfer).toBeCloseTo(balance.transfer_balance, 2);
  });
});
