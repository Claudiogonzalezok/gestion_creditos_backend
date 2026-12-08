// #211 — El excedente de un cobro repartido a cuotas siguientes no es dinero nuevo.
// Al aprobar un cobro mayor que la cuota se guardan el cobro completo (en la
// caja) y una fila ADVANCE_DISTRIBUTION por cada cuota que recibe excedente,
// sin caja. Los reportes deben contar solo el cobro: antes sumaban también las
// filas de reparto y el excedente aparecía dos veces.

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCreditFixture,
  createInstallmentFixture,
  createPendingPaymentFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const { daysFromNow } = require('./helpers/dates');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const reportsQueries = require('../../src/modules/reports/reports.queries');

setupTestSuite();

/**
 * Crédito de 3 cuotas de 10.000 con un cobro de 25.000 aprobado sobre la
 * primera: 10.000 a la cuota 1 y el excedente (10.000 + 5.000) a las siguientes.
 * @returns {Promise<{admin: object, collector: object, jornada: string, paymentId: string}>}
 */
const seedOverpaidCollection = async () => {
  const admin = await createUserFixture({ role: 'ADMIN' });
  const collector = await createUserFixture({ role: 'COLLECTOR' });
  const session = await cashSessionsService.open(
    { opening_amount: 0 },
    { id: admin.id, role: admin.role },
  );
  const credit = await createCreditFixture({ total_amount: 30000, installments_count: 3 });
  const installments = [];
  for (let n = 1; n <= 3; n++) {
    installments.push(
      await createInstallmentFixture({
        credit_id: credit.id,
        installment_number: n,
        due_date: daysFromNow((n - 1) * 7),
        original_amount: 10000,
      }),
    );
  }
  const payment = await createPendingPaymentFixture({
    installment_id: installments[0].id,
    collector_id: collector.id,
    amount_received: 25000,
  });
  await paymentsService.approve(payment.id, admin.id);

  const j = await pool.query(
    `SELECT to_char(bd.business_date, 'YYYY-MM-DD') AS d
       FROM cash_sessions cs JOIN business_days bd ON bd.id = cs.business_day_id
      WHERE cs.id = $1`,
    [session.id],
  );
  return { admin, collector, jornada: j.rows[0].d, paymentId: payment.id };
};

describe('#211 — el excedente repartido no se suma dos veces en los reportes', () => {
  it('precondición: el reparto genera filas ADVANCE_DISTRIBUTION sin caja', async () => {
    const { paymentId } = await seedOverpaidCollection();
    const r = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_received), 0)::float8 AS total
         FROM payments
        WHERE parent_payment_id = $1 AND generation_type = 'ADVANCE_DISTRIBUTION'
          AND cash_session_id IS NULL`,
      [paymentId],
    );
    expect(r.rows[0]).toEqual({ n: 2, total: 15000 });
  });

  it('getCollectionReport: total, desglose y conteo solo del cobro', async () => {
    const { jornada } = await seedOverpaidCollection();
    const { summary, daily } = await reportsQueries.getCollectionReport(jornada, jornada);

    expect(Number(summary.grand_total)).toBe(25000);
    expect(Number(summary.total_cash)).toBe(25000);
    expect(Number(summary.installments_count)).toBe(1);
    expect(daily).toHaveLength(1);
    expect(daily[0].total).toBe(25000);
  });

  it('getCollectionReport: la fila de reparto no aparece sola en otro día', async () => {
    const { paymentId, jornada } = await seedOverpaidCollection();
    // Caso real: la jornada del cobro quedó abierta días; las filas de reparto,
    // sin caja, caían en su approved_at y aparecían en un mes donde no entró dinero.
    await pool.query(
      `UPDATE payments SET approved_at = approved_at + INTERVAL '10 days' WHERE parent_payment_id = $1`,
      [paymentId],
    );
    const later = await pool.query(`SELECT to_char($1::date + 10, 'YYYY-MM-DD') AS d`, [jornada]);
    const { summary } = await reportsQueries.getCollectionReport(later.rows[0].d, later.rows[0].d);

    expect(Number(summary.grand_total)).toBe(0);
  });

  it('getSummaryReport: "Recaudado hoy" y el conteo solo del cobro', async () => {
    const { jornada } = await seedOverpaidCollection();
    const s = await reportsQueries.getSummaryReport(3, jornada);

    expect(Number(s.today_collected)).toBe(25000);
    expect(Number(s.today_cash)).toBe(25000);
    expect(Number(s.today_payments_count)).toBe(1);
  });

  it('getCollectorsReport: las filas de reparto no son cobros del admin que aprobó', async () => {
    const { admin, collector, jornada } = await seedOverpaidCollection();
    const rows = await reportsQueries.getCollectorsReport(jornada, jornada);
    const byId = (id) => rows.find((r) => r.collector_id === id);

    expect(byId(collector.id)).toMatchObject({ total_collected: 25000, approved_count: 1 });
    expect(byId(admin.id)).toMatchObject({
      total_collected: 0,
      total_payments: 0,
      approved_count: 0,
    });
  });
  describe('revertir un cobro con excedente deja la recaudación en 0', () => {
    // reverse() crea una reversión por el total sobre la cabecera (con caja) y
    // otra por cada fila de reparto (sin caja y sin generation_type). Esas
    // últimas tampoco son dinero: si se cuentan, el reporte queda en negativo.
    const seedReversed = async () => {
      const seed = await seedOverpaidCollection();
      await paymentsService.reverse(seed.paymentId, 'Error de carga', seed.admin.id);
      return seed;
    };

    it('getCollectionReport: total y desglose en 0', async () => {
      const { jornada } = await seedReversed();
      const { summary } = await reportsQueries.getCollectionReport(jornada, jornada);

      expect(Number(summary.grand_total)).toBe(0);
      expect(Number(summary.total_cash)).toBe(0);
      expect(Number(summary.installments_count)).toBe(1);
    });

    it('getSummaryReport: "Recaudado hoy" en 0', async () => {
      const { jornada } = await seedReversed();
      const s = await reportsQueries.getSummaryReport(3, jornada);

      expect(Number(s.today_collected)).toBe(0);
      expect(Number(s.today_cash)).toBe(0);
      expect(Number(s.today_payments_count)).toBe(1);
    });

    it('getCollectorsReport: cobrador en 0 y el admin sin recaudación', async () => {
      const { admin, collector, jornada } = await seedReversed();
      const rows = await reportsQueries.getCollectorsReport(jornada, jornada);
      const byId = (id) => rows.find((r) => r.collector_id === id);

      expect(byId(collector.id)).toMatchObject({ total_collected: 25000, approved_count: 1 });
      // La reversión de la cabecera la registra el admin y resta el total.
      expect(byId(admin.id)).toMatchObject({ total_collected: -25000, total_payments: 0 });
    });
  });
});
