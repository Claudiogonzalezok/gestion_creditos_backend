// Conciliación de comisiones (#133): el resumen de lo pendiente de liquidar
// tiene que sumar lo mismo que el listado de comisiones PENDING. Antes el
// resumen excluía a usuarios inactivos, que igual aparecen en el listado y
// se pueden liquidar.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture, createCreditFixture } = require('./helpers/fixtures');
const commissionsQueries = require('../../src/modules/commissions/commissions.queries');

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
  it('el resumen semanal suma lo mismo que el listado de pendientes', async () => {
    const active = await createUserFixture({ role: 'SELLER' });
    const inactive = await createUserFixture({ role: 'COLLECTOR' });
    await pendingCommission(active.id, 1200);
    await pendingCommission(active.id, 800);
    await pendingCommission(inactive.id, 500);
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE id = $1`, [inactive.id]);

    const summary = await commissionsQueries.getWeeklySummary();
    const summaryTotal = summary.reduce((acc, r) => acc + r.commissions_total, 0);

    const listed = await commissionsQueries.findCommissions({ status: 'PENDING' });
    const items = listed.items ?? listed.rows ?? listed;
    const listedTotal = items.reduce((acc, c) => acc + c.amount, 0);

    expect(listedTotal).toBeCloseTo(2500, 2);
    expect(summaryTotal).toBeCloseTo(listedTotal, 2);
  });

  it('la fila de solo sueldo sigue limitada a usuarios activos', async () => {
    const active = await createUserFixture({ role: 'SELLER' });
    const inactive = await createUserFixture({ role: 'SELLER' });
    await pool.query(
      `INSERT INTO salaries (user_id, weekly_amount, active) VALUES ($1, 30000, TRUE), ($2, 30000, TRUE)`,
      [active.id, inactive.id],
    );
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE id = $1`, [inactive.id]);

    const ids = (await commissionsQueries.getWeeklySummary()).map((r) => r.user_id);

    expect(ids).toContain(active.id);
    expect(ids).not.toContain(inactive.id);
  });
});
