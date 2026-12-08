// #203 — Dos pre-cargas sobre la misma cuota se aprueban en cualquier orden.
// Si la cuota de la pre-carga ya quedó pagada por una aprobación anterior, el
// cobro se reimputa a la primera cuota con saldo del crédito y se reparte desde
// ahí. Solo falla (409) si el crédito ya no tiene saldo.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCreditFixture,
  createInstallmentFixture,
  createPendingPaymentFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const { daysFromNow, today } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const collectionsService = require('../../src/modules/collections/collections.service');

setupTestSuite();

/**
 * Crédito de N cuotas de 10.000 con caja abierta y dos pre-cargas sobre la
 * cuota 1. openSession=false reutiliza la caja de la jornada ya abierta.
 * @returns {Promise<object>} admin, cuotas y pre-cargas creadas.
 */
const seed = async ({
  installmentsCount = 3,
  amounts = [5000, 12000],
  openSession = true,
} = {}) => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  const collector = await createUserFixture({ role: 'COLLECTOR' });
  if (openSession)
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
  const credit = await createCreditFixture({
    total_amount: 10000 * installmentsCount,
    installments_count: installmentsCount,
  });
  const installments = [];
  for (let n = 1; n <= installmentsCount; n++) {
    installments.push(
      await createInstallmentFixture({
        credit_id: credit.id,
        installment_number: n,
        due_date: daysFromNow((n - 1) * 7),
        original_amount: 10000,
      }),
    );
  }
  const payments = [];
  for (const amount of amounts) {
    payments.push(
      await createPendingPaymentFixture({
        installment_id: installments[0].id,
        collector_id: collector.id,
        amount_received: amount,
      }),
    );
  }
  return { admin, collector, credit, installments, payments };
};

const paidByInstallment = async (creditId) => {
  const r = await pool.query(
    `SELECT installment_number, amount_paid::float8 AS paid, status
       FROM installments WHERE credit_id = $1 ORDER BY installment_number`,
    [creditId],
  );
  return r.rows;
};

const getPayment = async (id) =>
  (
    await pool.query(
      `SELECT p.installment_id, p.status, p.notes, i.installment_number
         FROM payments p JOIN installments i ON i.id = p.installment_id
        WHERE p.id = $1`,
      [id],
    )
  ).rows[0];

describe('#203 — aprobar pre-cargas fuera de orden', () => {
  it('aprobando primero la grande, la chica se reimputa a la cuota siguiente', async () => {
    const { admin, credit, installments, payments } = await seed();
    const [small, big] = payments;

    await paymentsService.approve(big.id, admin.id);
    await paymentsService.approve(small.id, admin.id);

    const p = await getPayment(small.id);
    expect(p.status).toBe('APPROVED');
    expect(p.installment_id).toBe(installments[1].id);
    expect(p.notes).toContain('La cuota 1 ya estaba pagada; se imputó a la cuota 2');

    const rows = await paidByInstallment(credit.id);
    expect(rows.map((r) => r.paid)).toEqual([10000, 7000, 0]);
  });

  it('el saldo del crédito queda igual en los dos órdenes', async () => {
    const a = await seed();
    await paymentsService.approve(a.payments[1].id, a.admin.id);
    await paymentsService.approve(a.payments[0].id, a.admin.id);

    const b = await seed({ openSession: false });
    await paymentsService.approve(b.payments[0].id, b.admin.id);
    await paymentsService.approve(b.payments[1].id, b.admin.id);

    const paidA = (await paidByInstallment(a.credit.id)).map((r) => r.paid);
    const paidB = (await paidByInstallment(b.credit.id)).map((r) => r.paid);
    expect(paidA).toEqual([10000, 7000, 0]);
    expect(paidB).toEqual(paidA);
  });

  it('la planilla del día marca la cuota que visitó el cobrador, no la reimputada', async () => {
    const { admin, collector, credit, installments, payments } = await seed();
    const [small, big] = payments;
    await pool.query('UPDATE customers SET assigned_collector_id = $1 WHERE id = $2', [
      collector.id,
      credit.customer_id,
    ]);
    const { sheet } = await collectionsService.generate(
      { collector_id: collector.id, date: today(), filter: 'ALL_PENDING' },
      admin.id,
    );
    // Las dos cuotas en la planilla (las pre-cargas PENDING pueden dejarlas
    // afuera del generate): así se ve que el hook solo toca la visitada.
    for (const [i, inst] of installments.slice(0, 2).entries()) {
      await pool.query(
        `INSERT INTO collection_sheet_details
           (sheet_id, installment_id, order_number, planned_amount, inclusion_criteria, management_status)
         VALUES ($1, $2, $3, 10000, 'DUE_DATE', 'PENDING')
         ON CONFLICT DO NOTHING`,
        [sheet.id, inst.id, 90 + i],
      );
    }

    await paymentsService.approve(big.id, admin.id);
    await pool.query(
      `UPDATE collection_sheet_details SET management_status = 'PENDING'
        WHERE sheet_id = $1`,
      [sheet.id],
    );
    await paymentsService.approve(small.id, admin.id);

    const r = await pool.query(
      `SELECT installment_id, management_status FROM collection_sheet_details WHERE sheet_id = $1`,
      [sheet.id],
    );
    const status = Object.fromEntries(r.rows.map((x) => [x.installment_id, x.management_status]));
    expect(status[installments[0].id]).toBe('PAID');
    expect(status[installments[1].id]).toBe('PENDING');
  });

  it('la reversión del cobro reimputado restaura la cuota a la que fue', async () => {
    const { admin, credit, payments } = await seed();
    const [small, big] = payments;
    await paymentsService.approve(big.id, admin.id);
    await paymentsService.approve(small.id, admin.id);

    await paymentsService.reverse(small.id, 'carga duplicada', admin.id);

    const rows = await paidByInstallment(credit.id);
    expect(rows.map((r) => r.paid)).toEqual([10000, 2000, 0]);
  });

  it('si el crédito ya no tiene saldo, approve sigue devolviendo 409', async () => {
    const { admin, payments } = await seed({ installmentsCount: 1, amounts: [5000, 10000] });
    const [small, full] = payments;
    await paymentsService.approve(full.id, admin.id);

    await expect(paymentsService.approve(small.id, admin.id)).rejects.toMatchObject({
      status: 409,
      message: 'La cuota ya está pagada y el crédito no tiene cuotas con saldo.',
    });
    expect((await getPayment(small.id)).status).toBe('PENDING');
  });
});
