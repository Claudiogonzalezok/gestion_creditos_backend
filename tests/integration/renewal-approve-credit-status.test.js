// Integración — aprobar una pre-carga de renovación revalida el crédito.
//
// Una renovación pendiente sobre un crédito que mientras tanto dejó de estar
// ACTIVE (refinanciado, cancelado, liquidado, castigado) no se puede aprobar:
// 409, el pago sigue PENDING, la cuota no cambia y no entra plata a la caja.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createUserFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');

setupTestSuite();

/** Préstamo de una cuota con interés (1000 de capital, 1200 a devolver). */
const setupRenewableLoan = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
  const credit = await createCreditFixture({
    type: 'LOAN',
    total_amount: 1000,
    installments_count: 1,
  });
  const inst = await createInstallmentFixture({
    credit_id: credit.id,
    due_date: today(),
    original_amount: 1200,
    amount_paid: 0,
    status: 'PENDING',
  });
  const payment = await paymentsService.create(
    {
      installment_id: inst.id,
      amount_received: 200,
      payment_method: 'CASH',
      generation_type: 'RENEWAL',
    },
    { id: admin.id, role: admin.role },
  );
  return { admin, credit, inst, payment };
};

const snapshot = async (paymentId, instId) => {
  const pay = (await pool.query(`SELECT status FROM payments WHERE id = $1`, [paymentId])).rows[0];
  const inst = (
    await pool.query(
      `SELECT due_date::text, amount_due::float8, penalty_amount::float8, status
         FROM installments WHERE id = $1`,
      [instId],
    )
  ).rows[0];
  const cash = (
    await pool.query(
      `SELECT COUNT(*)::int AS n FROM payments
        WHERE id = $1 AND status = 'APPROVED' AND cash_session_id IS NOT NULL`,
      [paymentId],
    )
  ).rows[0].n;
  return { pay, inst, cash };
};

describe('aprobación de renovación — estado del crédito', () => {
  it('con el crédito ACTIVE se aprueba (control)', async () => {
    const { admin, payment } = await setupRenewableLoan();
    expect(payment.status).toBe('PENDING');

    const approved = await paymentsService.approve(payment.id, admin.id);

    expect(approved.status).toBe('APPROVED');
  });

  it.each(['REFINANCED', 'SETTLED'])(
    'con el crédito %s mientras la pre-carga estaba pendiente → 409 sin efectos',
    async (status) => {
      const { admin, credit, inst, payment } = await setupRenewableLoan();
      const before = await snapshot(payment.id, inst.id);
      await pool.query(`UPDATE credits SET status = $2 WHERE id = $1`, [credit.id, status]);

      await expect(paymentsService.approve(payment.id, admin.id)).rejects.toMatchObject({
        status: 409,
      });

      expect(await snapshot(payment.id, inst.id)).toEqual(before);
      expect(before.pay.status).toBe('PENDING');
      expect(before.cash).toBe(0);
    },
  );
});
