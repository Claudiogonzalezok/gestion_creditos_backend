// Integración — #171: una caja de una jornada cerrada a la fuerza (o auditada)
// no acepta movimientos de dinero.
//
// Decisión: el cierre forzado pasa las cajas OPEN a PENDING_RECONCILIATION
// (solo queda la conciliación tardía), y los movimientos por id de caja
// (drops, ingresos manuales, reversa de drop, cierre) se rechazan si la
// jornada está CLOSED o AUDITED.

const { pool, setupTestSuite } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const cashSessions = require('../../src/modules/cashSessions/cashSessions.service');
const businessDays = require('../../src/modules/businessDays/businessDays.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const expensesService = require('../../src/modules/expenses/expenses.service');
const paymentsService = require('../../src/modules/payments/payments.service');
const {
  createCreditFixture,
  createInstallmentFixture,
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });
const income = { amount: 100, payment_method: 'CASH', description: 'Ingreso tardío' };

let admin;
beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
});

const sessionStatus = async (id) =>
  (
    await pool.query(
      `SELECT status, pending_reconciliation_reason FROM cash_sessions WHERE id = $1`,
      [id],
    )
  ).rows[0];

describe('#171 — cierre forzado con caja OPEN', () => {
  it('pasa la caja OPEN a PENDING_RECONCILIATION con el motivo del cierre forzado', async () => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));

    const day = await businessDays.forceClose(
      s.business_day_id,
      { reason: 'el cajero no volvió' },
      asUser(admin),
    );

    expect(day.status).toBe('CLOSED');
    expect(day.observations).toMatch(/1 OPEN/);
    const after = await sessionStatus(s.id);
    expect(after.status).toBe('PENDING_RECONCILIATION');
    expect(after.pending_reconciliation_reason).toMatch(/el cajero no volvió/);
  });

  it('después del cierre forzado la caja (ya PENDING) rechaza ingresos y drops por su estado', async () => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
    await businessDays.forceClose(s.business_day_id, { reason: 'cierre mensual' }, asUser(admin));

    await expect(cashSessions.addManualIncome(s.id, income, asUser(admin))).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      cashSessions.addDrop(s.id, { amount: 100, payment_method: 'CASH' }, asUser(admin)),
    ).rejects.toMatchObject({ status: 409 });
  });

  // La pre-validación de payments rechaza antes del lock de caja activa
  // (jornada CLOSED); el cobro sigue PENDING y no se imputa a ninguna caja.
  it('después del cierre forzado aprobar una pre-carga responde 409 y no se aprueba', async () => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
    const credit = await createCreditFixture({ total_amount: 1000, installments_count: 1 });
    const inst = await createInstallmentFixture({
      credit_id: credit.id,
      installment_number: 1,
      due_date: today(),
      original_amount: 1000,
    });
    const p = await createPendingPaymentFixture({
      installment_id: inst.id,
      amount_received: 1000,
      payment_method: 'CASH',
    });
    await businessDays.forceClose(s.business_day_id, { reason: 'cierre mensual' }, asUser(admin));

    await expect(paymentsService.approve(p.id, admin.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ya está CLOSED/),
    });
    const { rows } = await pool.query(
      `SELECT status, cash_session_id FROM payments WHERE id = $1`,
      [p.id],
    );
    expect(rows[0]).toMatchObject({ status: 'PENDING', cash_session_id: null });
  });

  it.each(['update', 'cancel'])(
    'después del cierre forzado %s de un gasto de la caja responde 409 BUSINESS_DAY_CLOSED',
    async (op) => {
      const s = await cashSessions.open({ opening_amount: 5000 }, asUser(admin));
      const expense = await expensesService.create(
        { amount: 500, description: 'gasto', expense_date: today(), payment_method: 'CASH' },
        asUser(admin),
      );
      await businessDays.forceClose(s.business_day_id, { reason: 'cierre mensual' }, asUser(admin));

      const call =
        op === 'update'
          ? expensesService.update(
              expense.id,
              { amount: 300, description: 'modificado', payment_method: 'CASH' },
              asUser(admin),
            )
          : expensesService.cancel(expense.id, { reason: 'error de carga' }, asUser(admin));
      await expect(call).rejects.toMatchObject({ status: 409, code: 'BUSINESS_DAY_CLOSED' });
      const { rows } = await pool.query(
        `SELECT amount::float8 AS amount FROM expenses WHERE id = $1`,
        [expense.id],
      );
      expect(rows[0].amount).toBe(500);
    },
  );

  it('la conciliación tardía sigue permitida y lleva lo declarado a Caja General', async () => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
    await businessDays.forceClose(s.business_day_id, { reason: 'cierre mensual' }, asUser(admin));

    await cashSessions.reconcile(
      s.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 500 }] },
      asUser(admin),
    );

    expect((await sessionStatus(s.id)).status).toBe('CLOSED');
    const drop = await cashAccountsQueries.findMovementByReference({
      referenceType: 'CASH_SESSION_CLOSURE',
      referenceId: s.id,
      movementType: 'DROP_IN',
    });
    expect(drop.amount).toBe(500);
  });
});

describe('#171 — caja OPEN que quedó en una jornada CLOSED o AUDITED (datos previos)', () => {
  const openInClosedDay = async (dayStatus) => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
    await pool.query(`UPDATE business_days SET status = $2 WHERE id = $1`, [
      s.business_day_id,
      dayStatus,
    ]);
    return s;
  };

  it.each(['CLOSED', 'AUDITED'])(
    'jornada %s → ingreso manual, drop y cierre responden 409 BUSINESS_DAY_CLOSED',
    async (dayStatus) => {
      const s = await openInClosedDay(dayStatus);

      await expect(cashSessions.addManualIncome(s.id, income, asUser(admin))).rejects.toMatchObject(
        {
          status: 409,
          code: 'BUSINESS_DAY_CLOSED',
        },
      );
      await expect(
        cashSessions.addDrop(s.id, { amount: 100, payment_method: 'CASH' }, asUser(admin)),
      ).rejects.toMatchObject({ status: 409, code: 'BUSINESS_DAY_CLOSED' });
      await expect(
        cashSessions.close(
          s.id,
          { declared: [{ payment_method: 'CASH', declared_amount: 500 }] },
          asUser(admin),
        ),
      ).rejects.toMatchObject({ status: 409, code: 'BUSINESS_DAY_CLOSED' });
    },
  );

  it.each(['CLOSED', 'AUDITED'])(
    'jornada %s → reversa de drop responde 409 BUSINESS_DAY_CLOSED',
    async (dayStatus) => {
      const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
      const drop = await cashSessions.addDrop(
        s.id,
        { amount: 100, payment_method: 'CASH' },
        asUser(admin),
      );
      await pool.query(`UPDATE business_days SET status = $2 WHERE id = $1`, [
        s.business_day_id,
        dayStatus,
      ]);

      await expect(
        cashSessions.reverseDrop(s.id, drop.id, { reason: 'error' }, asUser(admin)),
      ).rejects.toMatchObject({ status: 409, code: 'BUSINESS_DAY_CLOSED' });
    },
  );

  it('se puede marcar pendiente y conciliar (conciliación tardía)', async () => {
    const s = await openInClosedDay('AUDITED');

    await cashSessions.markPending(s.id, { reason: 'jornada auditada' }, asUser(admin));
    await cashSessions.reconcile(
      s.id,
      { declared: [{ payment_method: 'CASH', declared_amount: 500 }] },
      asUser(admin),
    );

    expect((await sessionStatus(s.id)).status).toBe('CLOSED');
  });
});
