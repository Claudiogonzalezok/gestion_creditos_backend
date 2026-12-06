// #206 — la comisión del vendedor es el 8% del total de la venta (cuotas
// generadas al aprobar + enganche), no del precio de contado del producto, y
// el listado de comisiones dice qué se vendió.

const { pool, setupTestSuite } = require('./helpers/db');
const { createCreditFixture, createUserFixture } = require('./helpers/fixtures');
const creditsService = require('../../src/modules/credits/credits.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const commissionsQueries = require('../../src/modules/commissions/commissions.queries');

setupTestSuite();

const PRICE = 100000;
let seq = 0;

/**
 * Crea una venta PENDING_APPROVAL de una unidad de PRICE, con tasa propia del
 * producto para 10 cuotas mensuales, creada por el vendedor dado.
 * @param {object} seller - usuario vendedor
 * @param {object} [extra] - columnas extra del crédito (down_payment, payment_condition…)
 * @returns {Promise<{creditId: string}>}
 */
const createSale = async (seller, extra = {}) => {
  seq += 1;
  const product = await pool.query(`INSERT INTO products (title) VALUES ($1) RETURNING id`, [
    `Bicicleta test ${Date.now()} ${seq}`,
  ]);
  const productId = product.rows[0].id;
  const variant = await pool.query(
    `INSERT INTO product_variants (product_id, current_price, color) VALUES ($1, $2, 'Roja') RETURNING id`,
    [productId, PRICE],
  );
  const unit = await pool.query(
    `INSERT INTO product_units (variant_id, unit_code, status) VALUES ($1, $2, 'RESERVED') RETURNING id`,
    [variant.rows[0].id, `COM-${Date.now()}-${seq}`],
  );
  await pool.query(
    `INSERT INTO product_rates (product_id, payment_frequency, installments_count, rate)
     VALUES ($1, 'MONTHLY', 10, 0.5)`,
    [productId],
  );
  const credit = await createCreditFixture({
    type: 'SALE',
    status: 'PENDING_APPROVAL',
    approved_at: null,
    total_amount: PRICE,
    installments_count: 10,
    payment_frequency: 'MONTHLY',
    down_payment: extra.down_payment ?? 0,
  });
  await pool.query(
    `UPDATE credits
        SET created_by = $2, payment_condition = $3,
            down_payment_method = $4,
            prepaid_installments_method = $5, prepaid_installments_cash = $6,
            prepaid_installments = $7
      WHERE id = $1`,
    [
      credit.id,
      seller.id,
      extra.payment_condition ?? 'FINANCED',
      extra.down_payment ? 'CASH' : null,
      extra.payment_condition === 'CASH' || extra.prepaid_cash ? 'CASH' : null,
      extra.payment_condition === 'CASH' ? PRICE : (extra.prepaid_cash ?? 0),
      extra.prepaid_installments ?? 0,
    ],
  );
  await pool.query(
    `INSERT INTO credit_products (credit_id, product_unit_id, historical_price) VALUES ($1, $2, $3)`,
    [credit.id, unit.rows[0].id, PRICE],
  );
  return { creditId: credit.id };
};

const commissionOf = async (creditId) => {
  const r = await pool.query(
    `SELECT amount::float8 AS amount FROM commissions WHERE credit_id = $1`,
    [creditId],
  );
  return r.rows[0]?.amount;
};

const installmentsTotal = async (creditId) => {
  const r = await pool.query(
    `SELECT COALESCE(SUM(original_amount), 0)::float8 AS total FROM installments WHERE credit_id = $1`,
    [creditId],
  );
  return r.rows[0].total;
};

describe('#206 — comisión sobre el total de la venta', () => {
  let admin;
  let seller;

  beforeEach(async () => {
    admin = await createUserFixture({ role: 'ADMIN' });
    seller = await createUserFixture({ role: 'SELLER' });
  });

  it('venta financiada sin enganche: 8% de la suma de las cuotas, no del precio', async () => {
    const { creditId } = await createSale(seller);

    await creditsService.approve(creditId, admin.id);

    const total = await installmentsTotal(creditId);
    expect(total).toBeGreaterThan(PRICE);
    expect(await commissionOf(creditId)).toBeCloseTo(total * 0.08, 2);
  });

  it('venta financiada con enganche: 8% de enganche + cuotas', async () => {
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
    const { creditId } = await createSale(seller, { down_payment: 20000 });

    await creditsService.approve(creditId, admin.id);

    const total = (await installmentsTotal(creditId)) + 20000;
    expect(await commissionOf(creditId)).toBeCloseTo(total * 0.08, 2);
  });

  it('venta con cuotas adelantadas: las adelantadas también cuentan en la base', async () => {
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
    // 100.000 a 10 cuotas con tasa 0,5 → 10 × 15.000; se adelantan 2 (30.000).
    const { creditId } = await createSale(seller, {
      prepaid_installments: 2,
      prepaid_cash: 30000,
    });

    await creditsService.approve(creditId, admin.id);

    const paid = await pool.query(
      `SELECT COUNT(*)::int AS n FROM installments WHERE credit_id = $1 AND status = 'PAID'`,
      [creditId],
    );
    expect(paid.rows[0].n).toBe(2);
    const total = await installmentsTotal(creditId);
    expect(total).toBeCloseTo(150000, 2);
    expect(await commissionOf(creditId)).toBeCloseTo(total * 0.08, 2);
  });

  it('venta de contado: sigue siendo 8% del precio', async () => {
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
    const { creditId } = await createSale(seller, { payment_condition: 'CASH' });

    await creditsService.approve(creditId, admin.id);

    expect(await commissionOf(creditId)).toBeCloseTo(PRICE * 0.08, 2);
  });

  it('el listado de comisiones trae qué se vendió', async () => {
    const { creditId } = await createSale(seller);
    await creditsService.approve(creditId, admin.id);

    const rows = await commissionsQueries.findCommissions({ userId: seller.id });

    expect(rows).toHaveLength(1);
    expect(rows[0].products).toEqual([
      expect.objectContaining({
        title: expect.stringContaining('Bicicleta test'),
        color: 'Roja',
        quantity: 1,
      }),
    ]);
  });

  it('dos variantes del mismo producto salen en orden estable (por color)', async () => {
    const { creditId } = await createSale(seller);
    const cp = await pool.query(
      `SELECT pv.product_id FROM credit_products cp
         JOIN product_units pu ON pu.id = cp.product_unit_id
         JOIN product_variants pv ON pv.id = pu.variant_id
        WHERE cp.credit_id = $1`,
      [creditId],
    );
    const variant = await pool.query(
      `INSERT INTO product_variants (product_id, current_price, color)
       VALUES ($1, $2, 'Azul') RETURNING id`,
      [cp.rows[0].product_id, PRICE],
    );
    const unit = await pool.query(
      `INSERT INTO product_units (variant_id, unit_code, status)
       VALUES ($1, $2, 'RESERVED') RETURNING id`,
      [variant.rows[0].id, `COM-AZUL-${Date.now()}`],
    );
    await pool.query(
      `INSERT INTO credit_products (credit_id, product_unit_id, historical_price) VALUES ($1, $2, $3)`,
      [creditId, unit.rows[0].id, PRICE],
    );
    await pool.query(
      `INSERT INTO commissions (user_id, credit_id, amount, sale_amount, status, week_start, week_end)
       VALUES ($1, $2, 16000, 200000, 'PENDING', CURRENT_DATE, CURRENT_DATE + 5)`,
      [seller.id, creditId],
    );

    const rows = await commissionsQueries.findCommissions({ userId: seller.id });

    expect(rows[0].products.map((p) => p.color)).toEqual(['Azul', 'Roja']);
  });

  it('el listado trae el total de la venta sobre el que se calculó la comisión', async () => {
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
    const financed = await createSale(seller, { down_payment: 20000 });
    const cash = await createSale(seller, { payment_condition: 'CASH' });
    await creditsService.approve(financed.creditId, admin.id);
    await creditsService.approve(cash.creditId, admin.id);

    const rows = await commissionsQueries.findCommissions({ userId: seller.id });
    const byCredit = Object.fromEntries(rows.map((r) => [r.credit_id, r]));

    const financedTotal = (await installmentsTotal(financed.creditId)) + 20000;
    expect(byCredit[financed.creditId].sale_amount).toBeCloseTo(financedTotal, 2);
    expect(byCredit[cash.creditId].sale_amount).toBeCloseTo(PRICE, 2);
  });
});
