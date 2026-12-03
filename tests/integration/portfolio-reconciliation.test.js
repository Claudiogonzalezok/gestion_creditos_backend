// Conciliación de cartera (#134): "próximos vencimientos" tiene que contar
// lo que todavía se debe de cada cuota por vencer, incluidas las pagadas en
// parte (PARTIAL), igual que el portal y la vista del vendedor.

const { setupTestSuite } = require('./helpers/db');
const { createCreditFixture, createInstallmentFixture } = require('./helpers/fixtures');
const { today, daysFromNow } = require('./helpers/dates');
const reportsQueries = require('../../src/modules/reports/reports.queries');

setupTestSuite();

/** Crédito activo con una cuota PENDING y otra PARTIAL que vencen en la semana. */
const seedUpcoming = async () => {
  const credit = await createCreditFixture({ total_amount: 20000, installments_count: 2 });
  await createInstallmentFixture({
    credit_id: credit.id,
    installment_number: 1,
    due_date: daysFromNow(2),
    original_amount: 10000,
  });
  await createInstallmentFixture({
    credit_id: credit.id,
    installment_number: 2,
    due_date: daysFromNow(4),
    original_amount: 10000,
    amount_paid: 4000,
    status: 'PARTIAL',
  });
};

describe('Conciliación de próximos vencimientos', () => {
  it('incluye el saldo de las cuotas pagadas en parte', async () => {
    await seedUpcoming();

    const report = await reportsQueries.getUpcomingReport(7);

    expect(report.summary.installments_count).toBe(2);
    expect(report.summary.expected_amount).toBeCloseTo(16000, 2);
    const byDay = report.by_day.reduce((acc, d) => acc + d.expected_amount, 0);
    const byCustomer = report.by_customer.reduce((acc, c) => acc + c.expected_amount, 0);
    expect(byDay).toBeCloseTo(report.summary.expected_amount, 2);
    expect(byCustomer).toBeCloseTo(report.summary.expected_amount, 2);
  });

  it('el resumen del día coincide con el reporte de próximos 7 días', async () => {
    await seedUpcoming();

    const summary = await reportsQueries.getSummaryReport(0, today());
    const report = await reportsQueries.getUpcomingReport(7);

    expect(summary.upcoming_7d_count).toBe(report.summary.installments_count);
    expect(summary.upcoming_7d_amount).toBeCloseTo(report.summary.expected_amount, 2);
  });
});
