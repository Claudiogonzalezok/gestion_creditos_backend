// Conciliación de comisiones (#133): lo que se liquida tiene que sumar lo mismo
// que el listado de comisiones PENDING, incluidos los usuarios inactivos.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const commissionsService = require('../../src/modules/commissions/commissions.service');
const commissionsQueries = require('../../src/modules/commissions/commissions.queries');
const { payAvailableCommissions } = require('./helpers/liquidations');

setupTestSuite();

/** Inserta una comisión PENDING para el usuario sobre un crédito nuevo. */
const pendingCommission = async (userId, amount) => {
  const credit = await createCreditFixture({ total_amount: 10000, installments_count: 1 });
  await pool.query(
    `INSERT INTO commissions (user_id, credit_id, amount, status, week_start, week_end)
     VALUES ($1, $2, $3, 'PENDING', '2026-06-01', '2026-06-07')`,
    [userId, credit.id, amount],
  );
};

describe('Conciliación de comisiones', () => {
  it('lo liquidado suma lo mismo que el listado de pendientes', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const account = await cashAccountsQueries.findGeneralCashAccount();
    await cashAccountsService.registerMovement(
      account.id,
      { movementType: 'ADJUSTMENT', direction: 'IN', amount: 10000 },
      { id: admin.id, role: admin.role },
    );
    const active = await createUserFixture({ role: 'SELLER' });
    const inactive = await createUserFixture({ role: 'COLLECTOR' });
    await pendingCommission(active.id, 1200);
    await pendingCommission(active.id, 800);
    await pendingCommission(inactive.id, 500);
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE id = $1`, [inactive.id]);

    const listed = await commissionsQueries.findCommissions({ status: 'PENDING' });
    const listedTotal = listed.reduce((acc, c) => acc + c.amount, 0);
    const paid = [
      await payAvailableCommissions(active.id, admin.id),
      await payAvailableCommissions(inactive.id, admin.id),
    ];

    expect(listedTotal).toBeCloseTo(2500, 2);
    expect(paid.reduce((acc, l) => acc + l.total_paid, 0)).toBeCloseTo(listedTotal, 2);
    expect(await commissionsQueries.findCommissions({ status: 'PENDING' })).toEqual([]);
    const after = await cashAccountsQueries.findGeneralCashAccount();
    expect(after.current_balance).toBe(7500);
  });

  it('el sueldo solo, sin comisiones, sigue limitado a usuarios activos', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const active = await createUserFixture({ role: 'SELLER' });
    const inactive = await createUserFixture({ role: 'SELLER' });
    await pool.query(
      `INSERT INTO salaries (user_id, weekly_amount, active) VALUES ($1, 30000, TRUE), ($2, 30000, TRUE)`,
      [active.id, inactive.id],
    );
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE id = $1`, [inactive.id]);
    const salaryOnly = (user) =>
      commissionsService.createLiquidation(
        { user_id: user.id, commission_ids: [], include_salary: true },
        admin.id,
      );

    expect(await salaryOnly(active)).toMatchObject({ salary_amount: 30000, total_paid: 30000 });
    await expect(salaryOnly(inactive)).rejects.toMatchObject({
      status: 409,
      code: 'SALARY_NOT_AVAILABLE',
    });
  });
});
