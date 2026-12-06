// #208 — el cobrador anula su propia pre-carga PENDING (cargó mal el monto) y
// la vuelve a cargar con el flujo normal. Reutiliza el rechazo del admin: baja
// lógica a REJECTED, con approved_by = el cobrador.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createUserFixture,
  createPendingPaymentFixture,
  reloadInstallment,
} = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');

setupTestSuite();

const cancel = (user, paymentId, body = {}) =>
  request(app)
    .patch(`/api/payments/${paymentId}/cancel`)
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` })
    .send(body);

const paymentRow = async (id) => {
  const r = await pool.query(
    `SELECT status, rejection_reason, approved_by, cash_session_id FROM payments WHERE id = $1`,
    [id],
  );
  return r.rows[0];
};

describe('#208 — el cobrador anula su pre-carga pendiente', () => {
  let collector;

  beforeEach(async () => {
    collector = await createUserFixture({ role: 'COLLECTOR' });
  });

  it('anula la propia: queda REJECTED con el motivo por defecto y la cuota no cambia', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    const before = await reloadInstallment(p.installment_id);

    const res = await cancel(collector, p.id);

    expect(res.status).toBe(200);
    expect(await paymentRow(p.id)).toEqual({
      status: 'REJECTED',
      rejection_reason: 'Anulada por el cobrador',
      approved_by: collector.id,
      cash_session_id: null,
    });
    const after = await reloadInstallment(p.installment_id);
    expect(after.status).toBe(before.status);
    expect(Number(after.amount_paid)).toBe(Number(before.amount_paid));
  });

  it('guarda el motivo que escribe el cobrador', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });

    await cancel(collector, p.id, { reason: 'Puse un cero de más' });

    expect((await paymentRow(p.id)).rejection_reason).toBe('Puse un cero de más');
  });

  it('el vendedor-cobrador también puede anular la suya', async () => {
    const mixed = await createUserFixture({ role: 'SELLER_COLLECTOR' });
    const p = await createPendingPaymentFixture({ collector_id: mixed.id });

    const res = await cancel(mixed, p.id);

    expect(res.status).toBe(200);
    expect((await paymentRow(p.id)).status).toBe('REJECTED');
  });

  it('no anula la pre-carga de otro cobrador (404) y queda PENDING', async () => {
    const other = await createUserFixture({ role: 'COLLECTOR' });
    const p = await createPendingPaymentFixture({ collector_id: other.id });

    const res = await cancel(collector, p.id);

    expect(res.status).toBe(404);
    expect((await paymentRow(p.id)).status).toBe('PENDING');
  });

  it('no anula un cobro ya resuelto (409)', async () => {
    const p = await createPendingPaymentFixture({
      collector_id: collector.id,
      status: 'APPROVED',
    });

    const res = await cancel(collector, p.id);

    expect(res.status).toBe(409);
    expect((await paymentRow(p.id)).status).toBe('APPROVED');
  });

  it('el admin no usa este endpoint (403): rechaza con reject', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const p = await createPendingPaymentFixture({ collector_id: collector.id });

    const res = await cancel(admin, p.id);

    expect(res.status).toBe(403);
    expect((await paymentRow(p.id)).status).toBe('PENDING');
  });

  it('anular una renovación no cobra la mora congelada (#170)', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    await pool.query(`UPDATE payments SET generation_type = 'RENEWAL' WHERE id = $1`, [p.id]);
    await pool.query(
      `UPDATE installments SET last_penalty_applied_at = CURRENT_DATE - 5 WHERE id = $1`,
      [p.installment_id],
    );

    await cancel(collector, p.id);

    const r = await pool.query(
      `SELECT last_penalty_applied_at = CURRENT_DATE AS reset FROM installments WHERE id = $1`,
      [p.installment_id],
    );
    expect(r.rows[0].reset).toBe(true);
  });

  it('el listado trae collector_id para distinguir la anulación de un rechazo', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    await cancel(collector, p.id);

    const res = await request(app)
      .get('/api/payments')
      .set({ Authorization: `Bearer ${generateInternalToken(collector)}` });

    const row = res.body.data.find((x) => x.id === p.id);
    expect(row).toMatchObject({ collector_id: collector.id, approved_by: collector.id });
  });

  it('motivo demasiado largo → 400', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });

    const res = await cancel(collector, p.id, { reason: 'x'.repeat(501) });

    expect(res.status).toBe(400);
  });
});
