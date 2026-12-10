// #220 — no se puede programar una visita (SCHEDULED_VISIT) sobre una cuota
// cuya pre-carga de cobro PENDING cubre todo su saldo. Con una pre-carga
// parcial la cuota sigue debiendo y la visita se puede programar o cambiar.
// Cuando la pre-carga se aprueba o se rechaza, la cuota vuelve a admitirla.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCreditFixture,
  createInstallmentFixture,
  createUserFixture,
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { daysAgo, daysFromNow } = require('./helpers/dates');
const service = require('../../src/modules/collectionAttempts/collectionAttempts.service');

setupTestSuite();

const overdueInstallment = async () => {
  const credit = await createCreditFixture();
  return createInstallmentFixture({
    credit_id: credit.id,
    due_date: daysAgo(5),
    original_amount: 1000,
    amount_paid: 0,
    status: 'OVERDUE',
  });
};

const schedule = (inst, user) =>
  service.create(
    {
      installment_id: inst.id,
      attempt_type: 'SCHEDULED_VISIT',
      next_visit_date: daysFromNow(3),
      notes: 'El cliente avisó que paga el jueves',
    },
    { id: user.id, role: user.role },
  );

const countVisits = async (inst) => {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM collection_attempts
     WHERE installment_id = $1 AND attempt_type = 'SCHEDULED_VISIT'`,
    [inst.id],
  );
  return r.rows[0].n;
};

describe('#220 — visita sobre una cuota con pre-carga pendiente', () => {
  it('el admin no puede programarla mientras una pre-carga PENDING cubre todo el saldo', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const inst = await overdueInstallment();
    await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 1000 });

    await expect(schedule(inst, admin)).rejects.toMatchObject({ status: 409 });
    expect(await countVisits(inst)).toBe(0);
  });

  it('el vendedor tampoco puede', async () => {
    const seller = await createUserFixture({ role: 'SELLER' });
    const inst = await overdueInstallment();
    await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 1000 });

    await expect(schedule(inst, seller)).rejects.toMatchObject({ status: 409 });
  });

  it('dos pre-cargas parciales que juntas cubren el saldo también bloquean', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const inst = await overdueInstallment();
    await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 600 });
    await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 400 });

    await expect(schedule(inst, admin)).rejects.toMatchObject({ status: 409 });
  });

  it('con una pre-carga parcial se puede programar (la cuota sigue debiendo)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const inst = await overdueInstallment();
    await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 300 });

    await schedule(inst, admin);
    expect(await countVisits(inst)).toBe(1);
  });

  it('con la pre-carga rechazada se puede programar', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const inst = await overdueInstallment();
    await createPendingPaymentFixture({
      installment_id: inst.id,
      amount_received: 1000,
      status: 'REJECTED',
    });

    await schedule(inst, admin);
    expect(await countVisits(inst)).toBe(1);
  });

  it('la pre-carga pendiente de otra cuota no bloquea', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const inst = await overdueInstallment();
    const other = await createInstallmentFixture({
      credit_id: inst.credit_id,
      installment_number: 2,
      due_date: daysFromNow(10),
      original_amount: 1000,
      amount_paid: 0,
      status: 'PENDING',
    });
    await createPendingPaymentFixture({ installment_id: other.id, amount_received: 1000 });

    await schedule(inst, admin);
    expect(await countVisits(inst)).toBe(1);
  });
});
