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

  it('después del cierre forzado la caja no acepta ingresos ni drops', async () => {
    const s = await cashSessions.open({ opening_amount: 500 }, asUser(admin));
    await businessDays.forceClose(s.business_day_id, { reason: 'cierre mensual' }, asUser(admin));

    await expect(cashSessions.addManualIncome(s.id, income, asUser(admin))).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      cashSessions.addDrop(s.id, { amount: 100, payment_method: 'CASH' }, asUser(admin)),
    ).rejects.toMatchObject({ status: 409 });
  });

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
