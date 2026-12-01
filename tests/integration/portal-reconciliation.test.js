// Conciliación del portal: el resumen de cuenta del cliente tiene que sumar lo
// mismo que su lista de créditos (total pagado, deuda y punitorios), con cuotas
// pagadas, parciales, vencidas y anuladas por cambio de plan (#125).

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { daysAgo, daysFromNow } = require('./helpers/dates');
const portalQueries = require('../../src/modules/portal/portal.queries');

setupTestSuite();

/** Cliente con un crédito activo y otro liquidado, con cuotas en todos los estados. */
const seedCustomer = async () => {
  const customer = await createCustomerFixture();
  const active = await createCreditFixture({
    customer_id: customer.id,
    total_amount: 40000,
    installments_count: 4,
  });
  await createInstallmentFixture({
    credit_id: active.id,
    installment_number: 1,
    due_date: daysAgo(20),
    original_amount: 10000,
    amount_paid: 10000,
    status: 'PAID',
  });
  await createInstallmentFixture({
    credit_id: active.id,
    installment_number: 2,
    due_date: daysAgo(10),
    original_amount: 10000,
    penalty_amount: 500,
    amount_paid: 3000,
    status: 'PARTIAL',
  });
  await createInstallmentFixture({
    credit_id: active.id,
    installment_number: 3,
    due_date: daysFromNow(5),
    original_amount: 10000,
  });
  await createInstallmentFixture({
    credit_id: active.id,
    installment_number: 4,
    due_date: daysFromNow(12),
    original_amount: 10000,
    amount_paid: 1500,
    status: 'PLAN_CHANGE_CANCELLED',
  });

  const settled = await createCreditFixture({
    customer_id: customer.id,
    total_amount: 8000,
    installments_count: 1,
  });
  await createInstallmentFixture({
    credit_id: settled.id,
    installment_number: 1,
    due_date: daysAgo(40),
    original_amount: 8000,
    amount_paid: 8000,
    status: 'PAID',
  });
  await pool.query(`UPDATE credits SET status = 'SETTLED' WHERE id = $1`, [settled.id]);
  return customer;
};

describe('Conciliación del portal', () => {
  it('el resumen de cuenta suma lo mismo que la lista de créditos', async () => {
    const customer = await seedCustomer();

    const { totals } = await portalQueries.getAccountSummary(customer.id, 0);
    const credits = await portalQueries.findCredits(customer.id, 0);
    const sum = (col) => credits.reduce((acc, c) => acc + Number(c[col]), 0);

    expect(Number(totals.total_paid_amount)).toBeCloseTo(sum('amount_paid'), 2);
    expect(Number(totals.total_owed)).toBeCloseTo(sum('remaining_amount'), 2);
    expect(Number(totals.pending_penalty_amount)).toBeCloseTo(sum('pending_penalty'), 2);
    expect(Number(totals.total_paid_amount)).toBeCloseTo(10000 + 3000 + 1500 + 8000, 2);
  });

  it('el total a devolver excluye las cuotas anuladas por cambio de plan', async () => {
    const customer = await seedCustomer();

    const credits = await portalQueries.findCredits(customer.id, 0);
    const active = credits.find((c) => c.status === 'ACTIVE');

    expect(active.total_to_return).toBeCloseTo(30500, 2);
  });
});
