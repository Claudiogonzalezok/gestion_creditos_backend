// #201 — el detalle del crédito expone, por cuota, el monto precargado que
// espera aprobación (pagos PENDING). El front lo usa para distinguir la fila.

const { setupTestSuite } = require('./helpers/db');
const { createInstallmentFixture, createUserFixture } = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const creditsQueries = require('../../src/modules/credits/credits.queries');

setupTestSuite();

/**
 * Crea una cuota de 1000 y un cobrador para registrar precargas.
 * @returns {Promise<{inst: object, user: object}>}
 */
const setup = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  const collector = await createUserFixture({ role: 'COLLECTOR' });
  const inst = await createInstallmentFixture({
    due_date: today(),
    original_amount: 1000,
    amount_paid: 0,
    status: 'PENDING',
  });
  return { inst, admin, user: { id: collector.id, role: collector.role } };
};

const precarga = (installmentId, amount) => ({
  installment_id: installmentId,
  amount_received: amount,
  payment_method: 'CASH',
  next_visit_date: today(),
});

const installmentOf = async (inst) => {
  const credit = await creditsQueries.findById(inst.credit_id);
  return credit.installments.find((i) => i.id === inst.id);
};

describe('#201 — pending_precarga_amount en el detalle del crédito', () => {
  it('cuota sin precargas → 0', async () => {
    const { inst } = await setup();
    expect((await installmentOf(inst)).pending_precarga_amount).toBe(0);
  });

  it('suma las precargas PENDING de la cuota', async () => {
    const { inst, user } = await setup();
    await paymentsService.create(precarga(inst.id, 300), user);
    await paymentsService.create(precarga(inst.id, 200), user);

    expect((await installmentOf(inst)).pending_precarga_amount).toBe(500);
  });

  it('una precarga rechazada por el admin deja de contar', async () => {
    const { inst, admin, user } = await setup();
    const p = await paymentsService.create(precarga(inst.id, 300), user);

    await paymentsService.reject(p.id, 'Monto mal cargado', admin.id);

    const after = await installmentOf(inst);
    expect(after.pending_precarga_amount).toBe(0);
    expect(after.amount_paid).toBe(0);
  });

  it('al aprobarla vuelve a 0 y el monto pasa a lo pagado de la cuota', async () => {
    const { inst, admin, user } = await setup();
    await cashSessionsService.open({ opening_amount: 0 }, { id: admin.id, role: admin.role });
    const p = await paymentsService.create(precarga(inst.id, 300), user);
    expect((await installmentOf(inst)).pending_precarga_amount).toBe(300);

    await paymentsService.approve(p.id, admin.id);

    const after = await installmentOf(inst);
    expect(after.pending_precarga_amount).toBe(0);
    expect(after.amount_paid).toBe(300);
  });
});
