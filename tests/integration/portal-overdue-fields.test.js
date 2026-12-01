// Integración — el portal expone is_overdue y pending_penalty derivados con
// días de gracia (issue #146), igual que el backend (IS_OVERDUE_DERIVED).

jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { daysAgo } = require('./helpers/dates');
const { generatePortalToken } = require('../../src/utils/jwt');

setupTestSuite();

/**
 * Cliente con acceso al portal habilitado.
 * @returns {Promise<object>}
 */
const createPortalCustomer = async () => {
  const c = await createCustomerFixture();
  await pool.query(
    `UPDATE customers SET portal_enabled = TRUE, portal_is_temp_password = FALSE WHERE id = $1`,
    [c.id],
  );
  return c;
};

const auth = (customer) => ({ Authorization: `Bearer ${generatePortalToken(customer)}` });

/**
 * Gracia 3: una cuota vencida hace 5 días (vencida) y otra hace 2 (dentro de gracia).
 * @returns {Promise<{customer: object, credit: object}>}
 */
const seedCreditWithGrace = async () => {
  await pool.query(`UPDATE system_config SET value = '3' WHERE key = 'penalty_grace_days'`);
  const customer = await createPortalCustomer();
  const credit = await createCreditFixture({ customer_id: customer.id, installments_count: 2 });
  await createInstallmentFixture({
    credit_id: credit.id,
    installment_number: 1,
    due_date: daysAgo(5),
    penalty_amount: 50,
    status: 'OVERDUE',
  });
  await createInstallmentFixture({
    credit_id: credit.id,
    installment_number: 2,
    due_date: daysAgo(2),
    penalty_amount: 20,
    status: 'PENDING',
  });
  return { customer, credit };
};

describe('Portal — is_overdue y pending_penalty con gracia (#146)', () => {
  it('summary: upcoming_installments trae is_overdue según la gracia', async () => {
    const { customer } = await seedCreditWithGrace();
    const res = await request(app).get('/api/portal/me').set(auth(customer));
    expect(res.status).toBe(200);
    const byNumber = Object.fromEntries(
      res.body.data.upcoming_installments.map((i) => [i.installment_number, i.is_overdue]),
    );
    expect(byNumber).toEqual({ 1: true, 2: false });
  });

  it('detalle: is_overdue por cuota y pending_penalty igual al del listado', async () => {
    const { customer, credit } = await seedCreditWithGrace();
    const detail = await request(app).get(`/api/portal/credits/${credit.id}`).set(auth(customer));
    expect(detail.status).toBe(200);
    expect(detail.body.data.installments.map((i) => [i.installment_number, i.is_overdue])).toEqual([
      [1, true],
      [2, false],
    ]);

    const list = await request(app).get('/api/portal/credits').set(auth(customer));
    const item = list.body.data.find((c) => c.id === credit.id);
    expect(item.pending_penalty).toBe(50);
    expect(detail.body.data.pending_penalty).toBe(item.pending_penalty);
  });
});
