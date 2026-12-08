// #214 — El préstamo se entrega en efectivo, transferencia o una parte de cada
// uno. El vendedor declara el desglose al crear la pre-operación y el admin
// puede cambiarlo al aprobar. Sale de la caja del día: cada medio se valida
// contra lo que la caja tiene en ese medio, y el resumen, los movimientos y
// Reportes > Cajas toman cada parte de su medio.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { generateInternalToken } = require('../../src/utils/jwt');
const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const { createCustomerFixture, createUserFixture } = require('./helpers/fixtures');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const cashSessionsQueries = require('../../src/modules/cashSessions/cashSessions.queries');
const reportsQueries = require('../../src/modules/reports/reports.queries');
const creditsService = require('../../src/modules/credits/credits.service');

preserveTable('interest_rates');
setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });
const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

// interest_rates es data de referencia, no se trunca entre tests: se limpia el
// combo puntual antes de insertar para no chocar con otros tests.
const ensureRate = async () => {
  await pool.query(
    `DELETE FROM interest_rates WHERE payment_frequency = 'WEEKLY' AND installments_count = 2`,
  );
  await pool.query(
    `INSERT INTO interest_rates (payment_frequency, installments_count, min_amount, max_amount, rate, active)
     VALUES ('WEEKLY', 2, 0, 999999999, 0.1, TRUE)`,
  );
};

/**
 * Caja del día con efectivo de apertura y, si se pide, transferencia cargada
 * como ingreso manual. Deja la tasa WEEKLY x2 lista para aprobar.
 * @returns {Promise<{admin: object, seller: object, session: object}>}
 */
const seedSession = async ({ cash = 50000, transfer = 0 } = {}) => {
  await ensureRate();
  const admin = await createUserFixture({ role: 'ADMIN' });
  const seller = await createUserFixture({ role: 'SELLER' });
  const session = await cashSessionsService.open({ opening_amount: cash }, asUser(admin));
  if (transfer > 0)
    await cashSessionsService.addManualIncome(
      session.id,
      { amount_cash: 0, amount_transfer: transfer, description: 'Saldo en banco' },
      asUser(admin),
    );
  return { admin, seller, session };
};

/** Pre-operación de préstamo de 40.000 en 2 cuotas semanales con el desglose dado. */
const createLoan = async (seller, split = {}) => {
  const customer = await createCustomerFixture();
  return creditsService.create(
    {
      type: 'LOAN',
      customer_id: customer.id,
      total_amount: 40000,
      installments_count: 2,
      payment_frequency: 'WEEKLY',
      ...split,
    },
    asUser(seller),
  );
};

const storedSplit = async (creditId) =>
  (
    await pool.query(
      `SELECT status, disbursement_method, disbursement_cash::float8 AS cash,
              disbursement_transfer::float8 AS transfer, disbursement_transfer_reference AS reference
         FROM credits WHERE id = $1`,
      [creditId],
    )
  ).rows[0];

describe('#214 — préstamo en efectivo, transferencia o mixto', () => {
  describe('alta de la pre-operación', () => {
    it('sin desglose queda todo en efectivo, como hasta ahora', async () => {
      const { seller } = await seedSession();
      const credit = await createLoan(seller);

      expect(await storedSplit(credit.id)).toMatchObject({
        disbursement_method: 'CASH',
        cash: 40000,
        transfer: 0,
      });
    });

    it('guarda el desglose mixto y el comprobante que declara el vendedor', async () => {
      const { seller } = await seedSession();
      const credit = await createLoan(seller, {
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
        disbursement_transfer_reference: 'OP-777',
      });

      expect(credit).toMatchObject({
        disbursement_method: 'MIXED',
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
        disbursement_transfer_reference: 'OP-777',
      });
      expect(await storedSplit(credit.id)).toMatchObject({
        disbursement_method: 'MIXED',
        cash: 15000,
        transfer: 25000,
        reference: 'OP-777',
      });
    });

    it('con método TRANSFER y sin montos, todo va por transferencia', async () => {
      const { seller } = await seedSession();
      const credit = await createLoan(seller, { disbursement_method: 'TRANSFER' });

      expect(await storedSplit(credit.id)).toMatchObject({
        disbursement_method: 'TRANSFER',
        cash: 0,
        transfer: 40000,
      });
    });

    it('rechaza (400) un desglose que no suma el monto del préstamo', async () => {
      const { seller } = await seedSession();
      await expect(
        createLoan(seller, { disbursement_cash: 10000, disbursement_transfer: 10000 }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('aprobación', () => {
    it('usa el desglose declarado y la caja lo descuenta de cada medio', async () => {
      const { admin, seller, session } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller, {
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
      });

      await creditsService.approve(credit.id, admin.id);

      expect(await storedSplit(credit.id)).toMatchObject({
        status: 'ACTIVE',
        cash: 15000,
        transfer: 25000,
      });
      const totals = await cashSessionsQueries.computeSessionTotals(session.id);
      expect(totals.outflows_loans_cash).toBe(15000);
      expect(totals.outflows_loans_transfer).toBe(25000);
    });

    it('el admin puede cambiar el desglose al aprobar', async () => {
      const { admin, seller, session } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller);

      await creditsService.approve(credit.id, admin.id, undefined, {
        disbursement_cash: 10000,
        disbursement_transfer: 30000,
        disbursement_transfer_reference: 'OP-900',
      });

      expect(await storedSplit(credit.id)).toMatchObject({
        disbursement_method: 'MIXED',
        cash: 10000,
        transfer: 30000,
        reference: 'OP-900',
      });
      const totals = await cashSessionsQueries.computeSessionTotals(session.id);
      expect(totals.outflows_loans_cash).toBe(10000);
      expect(totals.outflows_loans_transfer).toBe(30000);
    });

    it('rechaza (409 INSUFFICIENT_TRANSFER) si la caja no tiene esa transferencia y no muta nada', async () => {
      const { admin, seller } = await seedSession({ cash: 50000, transfer: 5000 });
      const credit = await createLoan(seller, { disbursement_method: 'TRANSFER' });

      await expect(creditsService.approve(credit.id, admin.id)).rejects.toMatchObject({
        status: 409,
        code: 'INSUFFICIENT_TRANSFER',
      });
      expect((await storedSplit(credit.id)).status).toBe('PENDING_APPROVAL');
    });

    it('rechaza (409 INSUFFICIENT_CASH) si falta efectivo para la parte en efectivo', async () => {
      const { admin, seller } = await seedSession({ cash: 10000, transfer: 40000 });
      const credit = await createLoan(seller, {
        disbursement_cash: 20000,
        disbursement_transfer: 20000,
      });

      await expect(creditsService.approve(credit.id, admin.id)).rejects.toMatchObject({
        status: 409,
        code: 'INSUFFICIENT_CASH',
      });
    });

    it('rechaza (409) un cambio del admin que no suma el monto y no muta nada', async () => {
      const { admin, seller } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller);

      await expect(
        creditsService.approve(credit.id, admin.id, undefined, {
          disbursement_cash: 10000,
          disbursement_transfer: 10000,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await storedSplit(credit.id)).toMatchObject({
        status: 'PENDING_APPROVAL',
        cash: 40000,
        transfer: 0,
      });
    });
  });

  describe('caja y reportes', () => {
    it('el cierre espera el efectivo y la transferencia que quedaron después del préstamo', async () => {
      const { admin, seller, session } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller, {
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
      });
      await creditsService.approve(credit.id, admin.id);

      // Esperado: 50.000 - 15.000 = 35.000 en efectivo; 30.000 - 25.000 = 5.000 en transferencia.
      await cashSessionsService.close(
        session.id,
        {
          declared: [
            { payment_method: 'CASH', declared_amount: 35000 },
            { payment_method: 'TRANSFER', declared_amount: 5000 },
          ],
        },
        asUser(admin),
      );
      const details = await pool.query(
        `SELECT payment_method, expected_amount::float8 AS expected, difference_status
           FROM cash_session_closure_details WHERE cash_session_id = $1 ORDER BY payment_method`,
        [session.id],
      );
      expect(details.rows).toEqual([
        { payment_method: 'CASH', expected: 35000, difference_status: 'EXACT' },
        { payment_method: 'TRANSFER', expected: 5000, difference_status: 'EXACT' },
      ]);
    });

    it('los movimientos de la caja muestran cada parte en su medio', async () => {
      const { admin, seller, session } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller, {
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
      });
      await creditsService.approve(credit.id, admin.id);

      const movements = await cashSessionsQueries.findMovementsBySessionId(session.id);
      const loan = movements.find((m) => m.credit_id === credit.id);
      expect(loan).toMatchObject({
        monto: 40000,
        monto_efectivo: 15000,
        monto_transferencia: 25000,
        // Mismo rótulo que un cobro mixto.
        metodo_pago: 'MIXED',
      });
    });

    it('Reportes > Cajas muestra cada parte en su medio', async () => {
      const { admin, seller, session } = await seedSession({ cash: 50000, transfer: 30000 });
      const credit = await createLoan(seller, { disbursement_method: 'TRANSFER' });
      await creditsService.approve(credit.id, admin.id, undefined, {
        disbursement_cash: 10000,
        disbursement_transfer: 30000,
      });

      const { summary, rows } = await reportsQueries.getCashMovementsReport(session.id);
      const loan = rows.find((r) => r.type === 'PRESTAMO');
      expect(loan).toMatchObject({
        amount: 40000,
        amount_cash: 10000,
        amount_transfer: 30000,
        payment_method: 'MIXED',
      });
      expect(summary.total_loans).toBe(40000);
    });
  });
  // Por HTTP pasan el validador y el controller, que los casos de arriba
  // (directo al service) no recorren.
  describe('por HTTP', () => {
    it('PATCH /approve sin body aprueba el préstamo, todo en efectivo', async () => {
      const { admin, seller } = await seedSession();
      const credit = await createLoan(seller);

      const res = await request(app).patch(`/api/credits/${credit.id}/approve`).set(auth(admin));

      expect(res.status).toBe(200);
      expect(await storedSplit(credit.id)).toMatchObject({
        status: 'ACTIVE',
        cash: 40000,
        transfer: 0,
      });
    });

    it('POST /credits guarda el desglose que declara el vendedor', async () => {
      const { seller } = await seedSession();
      const customer = await createCustomerFixture();

      const res = await request(app).post('/api/credits').set(auth(seller)).send({
        type: 'LOAN',
        customer_id: customer.id,
        total_amount: 40000,
        installments_count: 2,
        payment_frequency: 'WEEKLY',
        disbursement_cash: 15000,
        disbursement_transfer: 25000,
        disbursement_transfer_reference: 'OP-777',
      });

      expect(res.status).toBe(201);
      expect(await storedSplit(res.body.data.id)).toMatchObject({
        disbursement_method: 'MIXED',
        cash: 15000,
        transfer: 25000,
        reference: 'OP-777',
      });
    });

    it('PATCH /approve con solo el comprobante lo corrige y mantiene el desglose', async () => {
      const { admin, seller } = await seedSession({ cash: 50000, transfer: 40000 });
      const credit = await createLoan(seller, {
        disbursement_method: 'TRANSFER',
        disbursement_transfer_reference: 'OP-1',
      });

      const res = await request(app)
        .patch(`/api/credits/${credit.id}/approve`)
        .set(auth(admin))
        .send({ disbursement_transfer_reference: 'OP-2' });

      expect(res.status).toBe(200);
      expect(await storedSplit(credit.id)).toMatchObject({
        status: 'ACTIVE',
        disbursement_method: 'TRANSFER',
        cash: 0,
        transfer: 40000,
        reference: 'OP-2',
      });
    });
  });
});
