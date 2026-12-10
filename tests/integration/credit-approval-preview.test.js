// #216 — Antes de aprobar, el admin ve cómo quedaría el crédito: operación,
// producto, monto, cuotas, monto de cada cuota y sus fechas. La vista previa
// sale del mismo cálculo que la aprobación: lo que se lee es exactamente lo que
// se genera al aprobar (número, vencimiento y monto de cada cuota).

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { generateInternalToken } = require('../../src/utils/jwt');
const { localDate } = require('../../src/utils/date');
const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const {
  createCreditFixture,
  createCustomerFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const creditsService = require('../../src/modules/credits/credits.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');

preserveTable('interest_rates');
setupTestSuite();

const PRICE = 100000;
const FIRST_PAYMENT = '2027-03-01';
let seq = 0;

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

// interest_rates es data de referencia, no se trunca entre tests: se limpia el
// combo puntual antes de insertar para no chocar con otros tests.
const ensureLoanRate = async () => {
  await pool.query(
    `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 3`,
  );
  await pool.query(
    `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
     VALUES ('WEEKLY', 3, 0, 999999999, 0.1, TRUE)`,
  );
};

/** Pre-préstamo de 30.000 en 3 cuotas semanales, con fecha de primer pago si se pide. */
const createLoan = async (seller, firstPaymentDate = FIRST_PAYMENT) => {
  const customer = await createCustomerFixture();
  const credit = await creditsService.create(
    {
      type: 'LOAN',
      customer_id: customer.id,
      total_amount: 30000,
      installments_count: 3,
      payment_frequency: 'WEEKLY',
      ...(firstPaymentDate ? { first_payment_date: firstPaymentDate } : {}),
    },
    { id: seller.id, role: seller.role },
  );
  if (!firstPaymentDate)
    await pool.query(`UPDATE credits SET first_payment_date = NULL WHERE id = $1`, [credit.id]);
  return credit.id;
};

/**
 * Venta PENDING_APPROVAL de una unidad de PRICE con tasa propia del producto
 * para 10 cuotas mensuales.
 * @param {object} seller - usuario vendedor
 * @param {object} [extra] - down_payment, prepaid_installments, prepaid_cash, payment_condition,
 *   first_payment_date (null = crédito viejo, sin fecha de primer pago)
 * @returns {Promise<{creditId: string, variantId: string, title: string}>}
 */
const createSale = async (seller, extra = {}) => {
  seq += 1;
  const title = `Heladera test ${Date.now()} ${seq}`;
  const product = await pool.query(`INSERT INTO products (title) VALUES ($1) RETURNING id`, [
    title,
  ]);
  const productId = product.rows[0].id;
  const variant = await pool.query(
    `INSERT INTO product_variants (product_id, current_price, color) VALUES ($1, $2, 'Blanca') RETURNING id`,
    [productId, PRICE],
  );
  const unit = await pool.query(
    `INSERT INTO product_units (variant_id, unit_code, status) VALUES ($1, $2, 'RESERVED') RETURNING id`,
    [variant.rows[0].id, `PRV-${Date.now()}-${seq}`],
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
  const cash = extra.payment_condition === 'CASH';
  await pool.query(
    `UPDATE credits
        SET created_by = $2, payment_condition = $3, down_payment_method = $4,
            prepaid_installments_method = $5, prepaid_installments_cash = $6,
            prepaid_installments = $7, first_payment_date = $8
      WHERE id = $1`,
    [
      credit.id,
      seller.id,
      extra.payment_condition ?? 'FINANCED',
      extra.down_payment ? 'CASH' : null,
      cash || extra.prepaid_cash ? 'CASH' : null,
      cash ? PRICE : (extra.prepaid_cash ?? 0),
      extra.prepaid_installments ?? 0,
      extra.first_payment_date === undefined ? FIRST_PAYMENT : extra.first_payment_date,
    ],
  );
  await pool.query(
    `INSERT INTO credit_products (credit_id, product_unit_id, historical_price) VALUES ($1, $2, $3)`,
    [credit.id, unit.rows[0].id, PRICE],
  );
  return { creditId: credit.id, variantId: variant.rows[0].id, title };
};

/** Cuotas que generó la aprobación, con la misma forma que el cronograma de la vista previa. */
const generatedSchedule = async (creditId) =>
  (
    await pool.query(
      `SELECT installment_number, to_char(due_date, 'YYYY-MM-DD') AS due_date,
              amount_due::float8 AS amount, (status = 'PAID') AS prepaid
         FROM installments WHERE credit_id = $1 ORDER BY installment_number`,
      [creditId],
    )
  ).rows;

describe('#216 — vista previa del plan antes de aprobar', () => {
  let admin;
  let seller;

  const previewOf = async (creditId) => {
    const res = await request(app)
      .get(`/api/credits/${creditId}/approval-preview`)
      .set(auth(admin));
    expect(res.status).toBe(200);
    return res.body.data;
  };

  beforeEach(async () => {
    await ensureLoanRate();
    admin = await createUserFixture({ role: 'ADMIN' });
    seller = await createUserFixture({ role: 'SELLER' });
    await cashSessionsService.open({ opening_amount: 100000 }, { id: admin.id, role: admin.role });
  });

  describe('préstamo', () => {
    it('muestra la operación, el monto y las cuotas, y aprobar genera exactamente esas cuotas', async () => {
      const creditId = await createLoan(seller);

      const preview = await previewOf(creditId);
      expect(preview).toMatchObject({
        type: 'LOAN',
        total_amount: 30000,
        installments_count: 3,
        payment_frequency: 'WEEKLY',
        installment_amount: 11000,
        total_to_return: 33000,
      });
      expect(preview.schedule).toHaveLength(3);
      expect(preview.schedule[0].due_date).toBe(FIRST_PAYMENT);

      await creditsService.approve(creditId, admin.id);
      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });

    it('sin fecha de primer pago (crédito viejo) también coincide con lo que genera la aprobación', async () => {
      const creditId = await createLoan(seller, null);

      const preview = await previewOf(creditId);
      await creditsService.approve(creditId, admin.id);

      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });
  });

  describe('venta', () => {
    it('financiada con enganche: producto, enganche, financiado y las cuotas que genera la aprobación', async () => {
      const { creditId, title } = await createSale(seller, { down_payment: 20000 });

      const preview = await previewOf(creditId);
      expect(preview).toMatchObject({
        type: 'SALE',
        payment_condition: 'FINANCED',
        total_amount: PRICE,
        down_payment: 20000,
        financed_amount: 80000,
        installments_count: 10,
        products: [{ title, amount: PRICE }],
      });

      await creditsService.approve(creditId, admin.id);
      const generated = await generatedSchedule(creditId);
      expect(preview.schedule).toEqual(generated);
      expect(preview.installment_amount).toBe(generated[0].amount);
    });

    it('usa el precio con el que se cargó la venta, no el precio actual del producto', async () => {
      const { creditId, variantId } = await createSale(seller);
      await pool.query(`UPDATE product_variants SET current_price = 150000 WHERE id = $1`, [
        variantId,
      ]);

      const preview = await previewOf(creditId);
      await creditsService.approve(creditId, admin.id);

      expect(preview.products[0].amount).toBe(PRICE);
      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });

    it('con cuotas adelantadas: se cobran hoy y las demás corren sus fechas, igual que al aprobar', async () => {
      // 100.000 a 10 cuotas con tasa 0,5 → 10 × 15.000; se adelantan 2 (30.000).
      const { creditId } = await createSale(seller, {
        prepaid_installments: 2,
        prepaid_cash: 30000,
      });

      const preview = await previewOf(creditId);
      expect(preview.prepaid_installments).toBe(2);
      expect(preview.schedule.slice(0, 2)).toEqual([
        expect.objectContaining({ prepaid: true, due_date: localDate(new Date()) }),
        expect.objectContaining({ prepaid: true, due_date: localDate(new Date()) }),
      ]);

      await creditsService.approve(creditId, admin.id);
      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });

    it('con cuotas adelantadas en un crédito viejo (sin fecha de primer pago): coincide con la aprobación', async () => {
      const { creditId } = await createSale(seller, {
        prepaid_installments: 2,
        prepaid_cash: 30000,
        first_payment_date: null,
      });

      const preview = await previewOf(creditId);
      await creditsService.approve(creditId, admin.id);

      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });

    it('con cuotas adelantadas y primer pago en domingo: coincide con la aprobación', async () => {
      const { creditId } = await createSale(seller, {
        prepaid_installments: 2,
        prepaid_cash: 30000,
        first_payment_date: '2027-02-28', // domingo
      });

      const preview = await previewOf(creditId);
      await creditsService.approve(creditId, admin.id);

      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });

    it('si una unidad ya no está reservada avisa lo mismo que la aprobación (409)', async () => {
      const { creditId } = await createSale(seller);
      await pool.query(
        `UPDATE product_units SET status = 'SOLD'
          WHERE id = (SELECT product_unit_id FROM credit_products WHERE credit_id = $1)`,
        [creditId],
      );

      const res = await request(app)
        .get(`/api/credits/${creditId}/approval-preview`)
        .set(auth(admin));

      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/ya no está disponible/);
      await expect(creditsService.approve(creditId, admin.id)).rejects.toMatchObject({
        status: 409,
        message: res.body.message,
      });
    });

    it('de contado: un solo pago por el precio, hoy', async () => {
      const { creditId } = await createSale(seller, { payment_condition: 'CASH' });

      const preview = await previewOf(creditId);
      expect(preview).toMatchObject({ payment_condition: 'CASH', total_to_return: PRICE });
      expect(preview.schedule).toEqual([
        { installment_number: 1, due_date: localDate(new Date()), amount: PRICE, prepaid: true },
      ]);

      await creditsService.approve(creditId, admin.id);
      expect(preview.schedule).toEqual(await generatedSchedule(creditId));
    });
  });

  describe('acceso y estado', () => {
    it('solo el admin la ve', async () => {
      const creditId = await createLoan(seller);

      const res = await request(app)
        .get(`/api/credits/${creditId}/approval-preview`)
        .set(auth(seller));

      expect(res.status).toBe(403);
    });

    it('un crédito ya aprobado no tiene vista previa (409)', async () => {
      const creditId = await createLoan(seller);
      await creditsService.approve(creditId, admin.id);

      const res = await request(app)
        .get(`/api/credits/${creditId}/approval-preview`)
        .set(auth(admin));

      expect(res.status).toBe(409);
    });

    it('un crédito inexistente da 404', async () => {
      const res = await request(app)
        .get('/api/credits/00000000-0000-4000-8000-000000000000/approval-preview')
        .set(auth(admin));

      expect(res.status).toBe(404);
    });

    it('sin tasa configurada avisa con 409 y no inventa cuotas', async () => {
      const creditId = await createLoan(seller);
      await pool.query(
        `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 3`,
      );

      const res = await request(app)
        .get(`/api/credits/${creditId}/approval-preview`)
        .set(auth(admin));

      expect(res.status).toBe(409);
    });
  });
});
