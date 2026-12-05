// #201 — el detalle del crédito expone, por cuota, el monto precargado que
// espera aprobación (pagos PENDING). El front lo usa para distinguir la fila.

const { pool, setupTestSuite } = require('./helpers/db');
const { createInstallmentFixture, createUserFixture } = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const creditsQueries = require('../../src/modules/credits/credits.queries');

setupTestSuite();

/**
 * Crea una cuota de 1000 y un cobrador para registrar precargas.
 * @returns {Promise<{inst: object, user: object}>}
 */
const setup = async () => {
  const collector = await createUserFixture({ role: 'COLLECTOR' });
  const inst = await createInstallmentFixture({
    due_date: today(),
    original_amount: 1000,
    amount_paid: 0,
    status: 'PENDING',
  });
  return { inst, user: { id: collector.id, role: collector.role } };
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

  it('una precarga rechazada deja de contar', async () => {
    const { inst, user } = await setup();
    const p = await paymentsService.create(precarga(inst.id, 300), user);
    await pool.query(`UPDATE payments SET status = 'REJECTED' WHERE id = $1`, [p.id]);

    expect((await installmentOf(inst)).pending_precarga_amount).toBe(0);
  });
});
