// #136 — credits.credit_balance (saldo a favor por cambio de plan) debe ser
// visible en el detalle admin del crédito y en el detalle del portal.
// Solo visibilidad: la aplicación del saldo a cuotas queda pendiente.

const { pool, setupTestSuite } = require('./helpers/db');
const { createCreditFixture } = require('./helpers/fixtures');
const creditsQueries = require('../../src/modules/credits/credits.queries');
const portalQueries = require('../../src/modules/portal/portal.queries');
const portalService = require('../../src/modules/portal/portal.service');

setupTestSuite();

/**
 * Crea un crédito ACTIVE con saldo a favor.
 * @param {number} balance - Saldo a favor a fijar.
 */
const seedCreditWithBalance = async (balance) => {
  const credit = await createCreditFixture({ type: 'LOAN', status: 'ACTIVE' });
  await pool.query(`UPDATE credits SET credit_balance = $2 WHERE id = $1`, [credit.id, balance]);
  return credit;
};

describe('#136 — visibilidad de credit_balance', () => {
  it('el detalle admin expone credit_balance numérico', async () => {
    const credit = await seedCreditWithBalance(10000);
    const detail = await creditsQueries.findById(credit.id);
    expect(detail.credit_balance).toBe(10000);
  });

  it('el detalle del portal expone credit_balance numérico', async () => {
    const credit = await seedCreditWithBalance(2500.5);
    const detail = await portalQueries.findCreditById(credit.id, credit.customer_id);
    expect(detail.credit_balance).toBe(2500.5);
  });

  it('la respuesta del servicio del portal incluye credit_balance', async () => {
    const credit = await seedCreditWithBalance(10000);
    const detail = await portalService.getCreditById(credit.id, credit.customer_id);
    expect(detail.credit_balance).toBe(10000);
  });

  it('sin saldo a favor devuelve 0 en ambos detalles', async () => {
    const credit = await seedCreditWithBalance(0);
    expect((await creditsQueries.findById(credit.id)).credit_balance).toBe(0);
    const portal = await portalQueries.findCreditById(credit.id, credit.customer_id);
    expect(portal.credit_balance).toBe(0);
  });
});
