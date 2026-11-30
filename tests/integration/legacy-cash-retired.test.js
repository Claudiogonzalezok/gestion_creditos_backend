// Integración — #150: baja de la caja vieja (cash_registers / cash_movements).
//   · /api/cash-register ya no existe (el front usa cash-sessions / cash-accounts).
//   · Aprobar y revertir cobros no depende de cash_movements: la jornada del
//     cobro sale de su cash_session (o de approved_at si no tiene caja).
//   · Un gasto DAILY sin caja (anterior a la Fase 2) queda inmutable si la
//     jornada de su fecha está cerrada, sin consultar cash_registers.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createInstallmentFixture,
  createCreditFixture,
  createPendingPaymentFixture,
  createUserFixture,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const businessDaysService = require('../../src/modules/businessDays/businessDays.service');
const expensesService = require('../../src/modules/expenses/expenses.service');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

/** true si la tabla existe en el schema public. */
const tableExists = async (name) =>
  (await pool.query(`SELECT to_regclass($1) AS t`, [`public.${name}`])).rows[0].t !== null;

describe('#150 — baja de la caja vieja', () => {
  it('las rutas /api/cash-register ya no existen', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const auth = { Authorization: `Bearer ${generateInternalToken(admin)}` };

    for (const url of [
      '/api/cash-register',
      '/api/cash-register/dashboard',
      '/api/cash-register/pre-close',
    ]) {
      const r = await request(app).get(url).set(auth);
      expect(r.status).toBe(404);
    }
    const close = await request(app)
      .post('/api/cash-register/close')
      .set(auth)
      .send({ declared_cash: 0 });
    expect(close.status).toBe(404);
  });

  it('la migración 060 borra las tablas legacy y la columna que apuntaba a cash_registers', async () => {
    expect(await tableExists('cash_registers')).toBe(false);
    expect(await tableExists('cash_movements')).toBe(false);
    const col = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'commission_liquidations' AND column_name = 'cash_register_id'`,
    );
    expect(col.rows).toHaveLength(0);
  });

  it('aprobar y revertir un cobro funciona sin las tablas legacy', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    const credit = await createCreditFixture({ total_amount: 1000, installments_count: 1 });
    const inst = await createInstallmentFixture({
      credit_id: credit.id,
      due_date: today(),
      original_amount: 1000,
    });
    const p = await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 1000 });

    await paymentsService.approve(p.id, admin.id);

    await paymentsService.reverse(p.id, 'Error de carga', admin.id);
    const rev = await pool.query(
      `SELECT COUNT(*)::int AS n FROM payments WHERE reversed_by_payment_id = $1`,
      [p.id],
    );
    expect(rev.rows[0].n).toBe(1);
  });

  it('un gasto DAILY sin caja queda inmutable si la jornada de su fecha está cerrada', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await expensesService.create(
      { amount: 100, description: 'gasto viejo', expense_date: today(), payment_method: 'CASH' },
      asUser(admin),
    );
    await cashSessionsService.close(
      session.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 900 }] },
      asUser(admin),
    );
    await businessDaysService.close(session.business_day_id, {}, asUser(admin));
    // Simula un gasto anterior a la Fase 2: sin caja asociada.
    await pool.query(`UPDATE expenses SET cash_session_id = NULL WHERE id = $1`, [expense.id]);

    await expect(
      expensesService.update(
        expense.id,
        { amount: 150, description: 'editado', payment_method: 'CASH' },
        asUser(admin),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: 'No se puede modificar un gasto que ya fue incluido en un cierre de caja.',
    });
  });
});
