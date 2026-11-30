// Integración — revertir una renovación está bloqueado (#169, provisorio).
//
// La reversión trata todo cobro como aplicado a amount_paid, pero la renovación
// nunca suma a amount_paid: solo corre el vencimiento, resetea la mora y anula
// visitas. Revertirla borraba plata de un pago anterior real y no deshacía la
// renovación. Hasta definir cómo deshacerla, se rechaza con 409 y no cambia nada.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createUserFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { today, daysFromNow } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');

setupTestSuite();

/**
 * Préstamo de una cuota (1000 de capital, 1200 a devolver) con un pago parcial
 * aprobado de 300 y una renovación aprobada de 200 (el interés).
 */
const setupRenewedLoan = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  const asAdmin = { id: admin.id, role: admin.role };
  await cashSessionsService.open({ opening_amount: 0 }, asAdmin);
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

  const partial = await paymentsService.create(
    {
      installment_id: inst.id,
      amount_received: 300,
      payment_method: 'CASH',
      next_visit_date: daysFromNow(7),
    },
    asAdmin,
  );
  await paymentsService.approve(partial.id, admin.id);

  const renewal = await paymentsService.create(
    {
      installment_id: inst.id,
      amount_received: 200,
      payment_method: 'CASH',
      generation_type: 'RENEWAL',
    },
    asAdmin,
  );
  await paymentsService.approve(renewal.id, admin.id);

  return { admin, inst, partial, renewal };
};

const state = async (instId) => {
  const inst = (
    await pool.query(
      `SELECT due_date::text, amount_due::float8, amount_paid::float8, penalty_amount::float8, status
         FROM installments WHERE id = $1`,
      [instId],
    )
  ).rows[0];
  const payments = (
    await pool.query(
      `SELECT status, generation_type, is_reversal FROM payments
        WHERE installment_id = $1 ORDER BY created_at`,
      [instId],
    )
  ).rows;
  const movements = (
    await pool.query(
      `SELECT COUNT(*)::int AS n FROM payments
        WHERE installment_id = $1 AND status = 'APPROVED' AND cash_session_id IS NOT NULL`,
      [instId],
    )
  ).rows[0].n;
  return { inst, payments, movements };
};

describe('#169 — reversión de renovaciones bloqueada', () => {
  it('revertir una renovación aprobada → 409 RENEWAL_REVERSAL_BLOCKED y no cambia nada', async () => {
    const { admin, inst, renewal } = await setupRenewedLoan();
    const before = await state(inst.id);
    expect(before.inst.amount_paid).toBe(300);

    await expect(
      paymentsService.reverse(renewal.id, 'error de carga', admin.id),
    ).rejects.toMatchObject({
      status: 409,
      code: 'RENEWAL_REVERSAL_BLOCKED',
    });

    expect(await state(inst.id)).toEqual(before);
  });

  it('un cobro común del mismo crédito se sigue pudiendo revertir', async () => {
    const { admin, inst, partial } = await setupRenewedLoan();

    await paymentsService.reverse(partial.id, 'error de carga', admin.id);

    const after = await state(inst.id);
    expect(after.inst.amount_paid).toBe(0);
    expect(after.payments.some((p) => p.is_reversal)).toBe(true);
  });
});
