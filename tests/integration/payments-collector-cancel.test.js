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
  createInstallmentFixture,
  createPendingPaymentFixture,
  reloadInstallment,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const { CTE_LATEST_NEXT_VISIT } = require('../../src/modules/collections/collections.queries');

setupTestSuite();

const cancel = (user, paymentId, body = {}) =>
  request(app)
    .patch(`/api/payments/${paymentId}/cancel`)
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` })
    .send(body);

const preload = (user, installmentId, amount) =>
  request(app)
    .post('/api/payments')
    .set({ Authorization: `Bearer ${generateInternalToken(user)}` })
    .send({
      installment_id: installmentId,
      amount_received: amount,
      payment_method: 'CASH',
      client_request_id: require('crypto').randomUUID(),
    });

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
    expect(res.body.message).toBe('Solo se pueden anular cobros pendientes.');
    expect((await paymentRow(p.id)).status).toBe('APPROVED');
  });

  it('reintentar la anulación (se perdió la respuesta) responde éxito sin cambiar nada', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    await cancel(collector, p.id, { reason: 'Puse un cero de más' });

    const retry = await cancel(collector, p.id, { reason: 'Otro motivo' });

    expect(retry.status).toBe(200);
    expect(await paymentRow(p.id)).toMatchObject({
      status: 'REJECTED',
      rejection_reason: 'Puse un cero de más',
      approved_by: collector.id,
    });
  });

  it('no toma como reintento una pre-carga que rechazó el admin (409)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    await pool.query(
      `UPDATE payments SET status = 'REJECTED', approved_by = $2, rejection_reason = 'Monto mal'
       WHERE id = $1`,
      [p.id, admin.id],
    );

    const res = await cancel(collector, p.id);

    expect(res.status).toBe(409);
    expect((await paymentRow(p.id)).approved_by).toBe(admin.id);
  });

  it('anula la pre-carga mal cargada y la vuelve a cargar en la misma cuota (201)', async () => {
    const inst = await createInstallmentFixture({
      due_date: today(),
      original_amount: 1000,
      amount_paid: 0,
      status: 'PENDING',
    });
    const first = await preload(collector, inst.id, 1000);
    expect(first.status).toBe(201);
    // Mientras está pendiente, ocupa todo el saldo: no entra otra.
    expect((await preload(collector, inst.id, 1000)).status).toBe(409);

    await cancel(collector, first.body.data.id);
    const again = await preload(collector, inst.id, 1000);

    expect(again.status).toBe(201);
    expect((await paymentRow(again.body.data.id)).status).toBe('PENDING');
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

  it('la cuota vuelve a "por gestionar" en la planilla del día', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });
    const sheet = await pool.query(
      `INSERT INTO collection_sheets
         (collector_id, sheet_date, filter_used, generated_by, status, snapshot_version,
          collector_name_snapshot, generated_by_name_snapshot)
       VALUES ($1, CURRENT_DATE, 'ALL_PENDING', $1, 'ACTIVE', 1, 'X', 'Y')
       RETURNING id`,
      [collector.id],
    );
    await pool.query(
      `INSERT INTO collection_sheet_details
         (sheet_id, installment_id, order_number, planned_amount, inclusion_criteria, management_status)
       VALUES ($1, $2, 1, 1000, 'DUE_DATE', 'VISITED')`,
      [sheet.rows[0].id, p.installment_id],
    );

    await cancel(collector, p.id);

    const r = await pool.query(
      `SELECT management_status FROM collection_sheet_details WHERE sheet_id = $1`,
      [sheet.rows[0].id],
    );
    expect(r.rows[0].management_status).toBe('PENDING');
  });

  it('la fecha de próxima visita de un parcial anulado deja de agendar la cuota', async () => {
    const p = await createPendingPaymentFixture({
      collector_id: collector.id,
      next_visit_date: '2030-01-15',
    });
    const nextVisit = async () => {
      const r = await pool.query(
        `WITH ${CTE_LATEST_NEXT_VISIT}
         SELECT next_visit_date FROM latest_next_visit WHERE installment_id = $1`,
        [p.installment_id],
      );
      return r.rows[0]?.next_visit_date ?? null;
    };
    expect(await nextVisit()).not.toBeNull();

    await cancel(collector, p.id);

    expect(await nextVisit()).toBeNull();
  });

  it('motivo demasiado largo → 400', async () => {
    const p = await createPendingPaymentFixture({ collector_id: collector.id });

    const res = await cancel(collector, p.id, { reason: 'x'.repeat(501) });

    expect(res.status).toBe(400);
  });
});
