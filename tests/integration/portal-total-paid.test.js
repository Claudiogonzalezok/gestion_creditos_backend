// #125 — portal.getAccountSummary: "Total pagado"
// total_paid_amount debe sumar todo lo que el cliente pagó en las cuotas de sus
// créditos visibles, incluidos los pagos a cuenta de cuotas PARTIAL u OVERDUE.

const { setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { daysAgo, daysFromNow } = require('./helpers/dates');
const portalQueries = require('../../src/modules/portal/portal.queries');

setupTestSuite();

/**
 * Devuelve total pagado y deuda del resumen del portal como números.
 * @param {string} customerId
 */
const totalsOf = async (customerId) => {
  const { totals } = await portalQueries.getAccountSummary(customerId, 0);
  return {
    paid: parseFloat(totals.total_paid_amount),
    owed: parseFloat(totals.total_owed),
    paidCount: parseInt(totals.paid_count, 10),
  };
};

/**
 * Crea un crédito ACTIVE de 3 cuotas de 390.000 para el cliente, con las cuotas indicadas.
 * @param {string} customerId
 * @param {Array<{amount_paid:number,status:string,due:string}>} rows
 */
const seedCredit = async (customerId, rows, creditStatus = 'ACTIVE') => {
  const credit = await createCreditFixture({
    customer_id: customerId,
    total_amount: 1170000,
    installments_count: rows.length,
    status: creditStatus,
  });
  for (const [idx, r] of rows.entries()) {
    await createInstallmentFixture({
      credit_id: credit.id,
      installment_number: idx + 1,
      due_date: r.due,
      original_amount: 390000,
      amount_paid: r.amount_paid,
      status: r.status,
    });
  }
  return credit;
};

describe('#125 — total_paid_amount del portal', () => {
  it('suma el pago a cuenta de una cuota PARTIAL y cierra con la deuda', async () => {
    const customer = await createCustomerFixture();
    await seedCredit(customer.id, [
      { amount_paid: 390000, status: 'PAID', due: daysAgo(7) },
      { amount_paid: 90000, status: 'PARTIAL', due: daysFromNow(3) },
      { amount_paid: 0, status: 'PENDING', due: daysFromNow(10) },
    ]);

    const t = await totalsOf(customer.id);
    expect(t.paid).toBeCloseTo(480000, 2);
    expect(t.owed).toBeCloseTo(690000, 2);
    expect(t.paid + t.owed).toBeCloseTo(1170000, 2);
    expect(t.paidCount).toBe(1);
  });

  it('suma el pago parcial de una cuota vencida (OVERDUE)', async () => {
    const customer = await createCustomerFixture();
    await seedCredit(customer.id, [
      { amount_paid: 390000, status: 'PAID', due: daysAgo(14) },
      { amount_paid: 50000, status: 'OVERDUE', due: daysAgo(7) },
      { amount_paid: 0, status: 'PENDING', due: daysFromNow(7) },
    ]);

    expect((await totalsOf(customer.id)).paid).toBeCloseTo(440000, 2);
  });

  it('no suma créditos que el portal no considera (REFINANCED)', async () => {
    const customer = await createCustomerFixture();
    await seedCredit(customer.id, [{ amount_paid: 390000, status: 'PAID', due: daysAgo(7) }]);
    await seedCredit(
      customer.id,
      [{ amount_paid: 100000, status: 'REFINANCED', due: daysAgo(3) }],
      'REFINANCED',
    );

    expect((await totalsOf(customer.id)).paid).toBeCloseTo(390000, 2);
  });

  it('cuenta lo pagado en una cuota anulada por cambio de plan (no se traslada a otra cuota)', async () => {
    const customer = await createCustomerFixture();
    await seedCredit(customer.id, [
      { amount_paid: 390000, status: 'PAID', due: daysAgo(14) },
      { amount_paid: 30000, status: 'PLAN_CHANGE_CANCELLED', due: daysAgo(7) },
      { amount_paid: 0, status: 'PENDING', due: daysFromNow(7) },
    ]);

    expect((await totalsOf(customer.id)).paid).toBeCloseTo(420000, 2);
  });

  it('sin cuotas da cero', async () => {
    const customer = await createCustomerFixture();
    expect((await totalsOf(customer.id)).paid).toBe(0);
  });
});
