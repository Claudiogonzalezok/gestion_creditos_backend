// Integración — #189: las comisiones PENDING de un usuario inactivo o que
// cambió de rol se pueden liquidar.
//
// El listado las muestra como disponibles (41e02b2, #141), así que liquidarlas
// no puede fallar: la venta generó la comisión y se paga. El sueldo sigue siendo
// solo para vendedores y cobradores activos: a un inactivo o a otro rol se le
// liquidan solo las comisiones.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const commissionsService = require('../../src/modules/commissions/commissions.service');
const commissionsQueries = require('../../src/modules/commissions/commissions.queries');
const { payAvailableCommissions } = require('./helpers/liquidations');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

/** Inserta una comisión PENDING para el usuario sobre un crédito nuevo. */
const pendingCommission = async (userId, amount) => {
  const credit = await createCreditFixture({ total_amount: 10000, installments_count: 1 });
  await pool.query(
    `INSERT INTO commissions (user_id, credit_id, amount, status, week_start, week_end)
     VALUES ($1, $2, $3, 'PENDING', '2026-06-01', '2026-06-07')`,
    [userId, credit.id, amount],
  );
};

/** Carga Caja General para que la liquidación tenga fondos. */
const fundGeneralCash = async (admin, amount = 100000) => {
  const acc = await cashAccountsQueries.findGeneralCashAccount();
  await cashAccountsService.registerMovement(
    acc.id,
    { movementType: 'ADJUSTMENT', direction: 'IN', amount },
    asUser(admin),
  );
};

/** Usuario con sueldo activo, comisiones PENDING y el estado/rol dados. */
const employee = async ({ role = 'SELLER', commissions = [], salary, status, newRole }) => {
  const u = await createUserFixture({ role });
  for (const amount of commissions) await pendingCommission(u.id, amount);
  if (salary)
    await pool.query(
      `INSERT INTO salaries (user_id, weekly_amount, active) VALUES ($1, $2, TRUE)`,
      [u.id, salary],
    );
  if (status) await pool.query(`UPDATE users SET status = $2 WHERE id = $1`, [u.id, status]);
  if (newRole) await pool.query(`UPDATE users SET role = $2 WHERE id = $1`, [u.id, newRole]);
  return u;
};

const pendingCount = async (userId) =>
  (
    await pool.query(
      `SELECT COUNT(*)::int AS n FROM commissions WHERE user_id = $1 AND status = 'PENDING'`,
      [userId],
    )
  ).rows[0].n;

/** Arma una liquidación pidiendo también el sueldo. */
const withSalary = (userId, adminId) =>
  commissionsService.createLiquidation(
    { user_id: userId, commission_ids: [], include_salary: true },
    adminId,
  );

describe('#189 — liquidar comisiones de usuarios inactivos o con otro rol', () => {
  it('un vendedor inactivo cobra sus comisiones pendientes, sin sueldo', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fundGeneralCash(admin);
    const seller = await employee({ commissions: [300, 200], salary: 30000, status: 'INACTIVE' });

    await expect(withSalary(seller.id, admin.id)).rejects.toMatchObject({
      status: 409,
      code: 'SALARY_NOT_AVAILABLE',
    });
    const liq = await payAvailableCommissions(seller.id, admin.id);

    expect(liq).toMatchObject({ commissions_total: 500, salary_amount: 0, total_paid: 500 });
    expect(await pendingCount(seller.id)).toBe(0);
  });

  it('un usuario que pasó a ADMIN cobra sus comisiones pendientes', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fundGeneralCash(admin);
    const former = await employee({ commissions: [400], newRole: 'ADMIN' });

    const liq = await payAvailableCommissions(former.id, admin.id);

    expect(liq).toMatchObject({ commissions_total: 400, total_paid: 400 });
    expect(await pendingCount(former.id)).toBe(0);
  });

  it('un inactivo sin comisiones pendientes no se liquida (el sueldo no cuenta) → 409', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fundGeneralCash(admin);
    const seller = await employee({ salary: 30000, status: 'INACTIVE' });

    await expect(payAvailableCommissions(seller.id, admin.id)).rejects.toMatchObject({
      status: 409,
      code: 'NOTHING_TO_LIQUIDATE',
    });
    await expect(withSalary(seller.id, admin.id)).rejects.toMatchObject({
      status: 409,
      code: 'SALARY_NOT_AVAILABLE',
    });
  });

  it('un usuario inexistente sigue dando 404', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await expect(
      payAvailableCommissions('00000000-0000-0000-0000-000000000000', admin.id),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('a un inactivo se le paga lo mismo que figura como disponible (sin sueldo)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await fundGeneralCash(admin);
    const seller = await employee({ commissions: [500], salary: 30000, status: 'INACTIVE' });

    const listed = await commissionsQueries.findCommissions({
      userId: seller.id,
      available: true,
    });
    expect(listed.map((c) => c.amount)).toEqual([500]);

    const liq = await payAvailableCommissions(seller.id, admin.id);
    expect(liq.total_paid).toBe(500);
  });
});
