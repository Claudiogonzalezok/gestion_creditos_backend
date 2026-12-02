// Integración — #150: baja de la caja vieja (cash_registers / cash_movements).
//   · /api/cash-register ya no existe (el front usa cash-sessions / cash-accounts).
//   · La migración 060 no borra las tablas: las archiva en el schema `archive`
//     y antes pasa a jornada + caja los cierres legacy que la 024 no migró.
//   · Aprobar y revertir cobros no depende de cash_movements: la jornada del
//     cobro sale de su cash_session, o de payments.legacy_register_date si es
//     anterior a la Fase 2 (nunca de approved_at, que es fecha calendario).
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
const { today, daysAgo } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const paymentsService = require('../../src/modules/payments/payments.service');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');
const businessDaysService = require('../../src/modules/businessDays/businessDays.service');
const expensesService = require('../../src/modules/expenses/expenses.service');
const fs = require('fs');
const path = require('path');

/** Vuelve a correr la 060 (es re-ejecutable) sobre lo que haya en archive.*. */
const rerun060 = () =>
  pool.query(
    fs.readFileSync(
      path.join(__dirname, '../../src/config/migrations/060_archive_legacy_cash_tables.sql'),
      'utf8',
    ),
  );

setupTestSuite();

const asUser = (u) => ({ id: u.id, role: u.role });

/** true si la tabla existe en el schema indicado. */
const tableExists = async (name, schema = 'public') =>
  (await pool.query(`SELECT to_regclass($1) AS t`, [`${schema}.${name}`])).rows[0].t !== null;

/** Id de la sucursal por defecto (HQ). */
const hqBranchId = async () =>
  (await pool.query(`SELECT id FROM branches WHERE code = 'HQ'`)).rows[0].id;

/** Jornada con el estado dado para una fecha (y sucursal, por defecto HQ). */
const insertBusinessDay = async (date, status, branchId) =>
  (
    await pool.query(
      `INSERT INTO business_days (business_date, branch_id, status) VALUES ($1, $2, $3) RETURNING id`,
      [date, branchId || (await hqBranchId()), status],
    )
  ).rows[0].id;

/**
 * Cobro APROBADO anterior a la Fase 2: sin caja, aprobado en `approvedAt`, con la
 * cuota ya pagada. Con `registerDate` deja además su fila en archive.cash_movements.
 */
const legacyApprovedPayment = async ({ admin, approvedAt, registerDate, generationType }) => {
  const credit = await createCreditFixture({ total_amount: 1000, installments_count: 1 });
  const inst = await createInstallmentFixture({
    credit_id: credit.id,
    due_date: today(),
    original_amount: 1000,
  });
  const p = await createPendingPaymentFixture({ installment_id: inst.id, amount_received: 1000 });
  await pool.query(
    `UPDATE payments SET status = 'APPROVED', approved_at = $2, approved_by = $3,
            generation_type = COALESCE($4, generation_type)
      WHERE id = $1`,
    [p.id, approvedAt, admin.id, generationType || null],
  );
  await pool.query(`UPDATE installments SET amount_paid = 1000, status = 'PAID' WHERE id = $1`, [
    inst.id,
  ]);
  if (registerDate)
    await pool.query(
      `INSERT INTO archive.cash_movements
         (payment_id, amount, movement_type, payment_method, register_date, created_by)
       VALUES ($1, 1000, 'PAYMENT', 'CASH', $2, $3)`,
      [p.id, registerDate, admin.id],
    );
  return p;
};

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

  it('la migración 060 archiva las tablas legacy en el schema archive (no las borra)', async () => {
    expect(await tableExists('cash_registers')).toBe(false);
    expect(await tableExists('cash_movements')).toBe(false);
    expect(await tableExists('cash_registers', 'archive')).toBe(true);
    expect(await tableExists('cash_movements', 'archive')).toBe(true);
    // La columna se conserva: el vínculo de liquidaciones viejas con su cierre no se pierde.
    const col = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'commission_liquidations' AND column_name = 'cash_register_id'`,
    );
    expect(col.rows).toHaveLength(1);
  });

  it('la 060 pasa a jornada AUDITED + caja sintética un cierre legacy que la 024 no migró', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const date = daysAgo(5);
    const reg = await pool.query(
      `INSERT INTO archive.cash_registers
         (register_date, total_collected, cash_amount, declared_cash, difference,
          difference_status, closed_by)
       VALUES ($1, 1000, 1000, 990, -10, 'SHORTAGE', $2) RETURNING id`,
      [date, admin.id],
    );
    const p = await legacyApprovedPayment({
      admin,
      approvedAt: `${date} 15:00`,
      registerDate: date,
    });

    await rerun060();
    await rerun060(); // re-ejecutable: no duplica

    const day = await pool.query(
      `SELECT id, status FROM business_days WHERE business_date = $1 AND branch_id = $2`,
      [date, await hqBranchId()],
    );
    expect(day.rows).toHaveLength(1);
    expect(day.rows[0].status).toBe('AUDITED');
    const sessions = await pool.query(
      `SELECT id, status, closure_total_difference::float8 AS diff FROM cash_sessions
        WHERE closure_snapshot->>'migrated_from_cash_register_id' = $1`,
      [reg.rows[0].id],
    );
    expect(sessions.rows).toEqual([expect.objectContaining({ status: 'CLOSED', diff: -10 })]);
    const pay = await pool.query(`SELECT cash_session_id FROM payments WHERE id = $1`, [p.id]);
    expect(pay.rows[0].cash_session_id).toBe(sessions.rows[0].id);
  });

  it('si la jornada del cierre legacy ya tiene caja, el cierre queda solo en archive', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 0 }, asUser(admin));
    await pool.query(
      `INSERT INTO archive.cash_registers (register_date, closed_by) VALUES ($1, $2)`,
      [today(), admin.id],
    );

    await expect(rerun060()).resolves.toBeDefined();

    const sessions = await pool.query(`SELECT id FROM cash_sessions WHERE business_day_id = $1`, [
      session.business_day_id,
    ]);
    expect(sessions.rows.map((r) => r.id)).toEqual([session.id]);
  });

  it('revertir un cobro sin caja usa la fecha de jornada de cash_movements, no approved_at', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 5000 }, asUser(admin));
    // Jornada D cerrada; el cobro se aprobó a las 00:30 de D+1 con la jornada D abierta.
    await insertBusinessDay(daysAgo(3), 'CLOSED');
    const p = await legacyApprovedPayment({
      admin,
      approvedAt: `${daysAgo(2)} 00:30`,
      registerDate: daysAgo(3),
    });
    await rerun060();

    await expect(paymentsService.reverse(p.id, 'Error de carga', admin.id)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/ya está CLOSED/),
    });
  });

  it('revertir un cobro sin caja ni movimiento legacy → 409 (no se puede saber su jornada)', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 5000 }, asUser(admin));
    const p = await legacyApprovedPayment({ admin, approvedAt: `${daysAgo(2)} 10:00` });

    await expect(paymentsService.reverse(p.id, 'Error de carga', admin.id)).rejects.toMatchObject({
      status: 409,
      code: 'PAYMENT_JORNADA_UNKNOWN',
    });
  });

  it('un cobro APPROVAL_PREPAYMENT no se puede revertir → 409', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const session = await cashSessionsService.open({ opening_amount: 5000 }, asUser(admin));
    const p = await legacyApprovedPayment({
      admin,
      approvedAt: `${today()} 10:00`,
      generationType: 'APPROVAL_PREPAYMENT',
    });
    await pool.query(`UPDATE payments SET cash_session_id = $2 WHERE id = $1`, [p.id, session.id]);

    await expect(paymentsService.reverse(p.id, 'Error de carga', admin.id)).rejects.toMatchObject({
      status: 409,
      code: 'PREPAYMENT_REVERSAL_BLOCKED',
    });
    const inst = await pool.query(
      `SELECT i.amount_paid::float8 AS paid FROM installments i
         JOIN payments p ON p.installment_id = i.id WHERE p.id = $1`,
      [p.id],
    );
    expect(inst.rows[0].paid).toBe(1000);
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

  it('la jornada cerrada de OTRA sucursal no vuelve inmutable un gasto DAILY sin caja', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await expensesService.create(
      { amount: 100, description: 'gasto viejo', expense_date: today(), payment_method: 'CASH' },
      asUser(admin),
    );
    // Simula un gasto anterior a la Fase 2, de un día pasado y sin caja.
    await pool.query(
      `UPDATE expenses SET cash_session_id = NULL, expense_date = $2, register_date = $2 WHERE id = $1`,
      [expense.id, daysAgo(4)],
    );
    const other = await pool.query(
      `INSERT INTO branches (code, name) VALUES ('SUC2', 'Sucursal 2') RETURNING id`,
    );
    await insertBusinessDay(daysAgo(4), 'CLOSED', other.rows[0].id);

    await expect(
      expensesService.update(
        expense.id,
        {
          amount: 150,
          description: 'editado',
          expense_date: daysAgo(4),
          payment_method: 'CASH',
        },
        asUser(admin),
      ),
    ).resolves.toBeDefined();
  });

  // ── Revisión de la 060 (Dante, 2026-12-02) ──────────────────────────────────

  it('la 060 no migra un cierre legacy de hoy: la caja de hoy se puede abrir igual', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await pool.query(
      `INSERT INTO archive.cash_registers (register_date, closed_by) VALUES ($1, $2)`,
      [today(), admin.id],
    );

    await rerun060();

    const day = await pool.query(`SELECT status FROM business_days WHERE business_date = $1`, [
      today(),
    ]);
    expect(day.rows).toEqual([]);
    await expect(
      cashSessionsService.open({ opening_amount: 0 }, asUser(admin)),
    ).resolves.toMatchObject({ status: 'OPEN' });
  });

  it('un gasto DAILY sin caja de un cierre legacy salteado por la 060 sigue inmutable', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await expensesService.create(
      { amount: 100, description: 'gasto viejo', expense_date: today(), payment_method: 'CASH' },
      asUser(admin),
    );
    // Gasto anterior a la Fase 2 de un día con cierre legacy, cuya jornada quedó
    // colgada en READY_TO_CLOSE: la 060 saltea el cierre (la fecha ya tiene jornada).
    const date = daysAgo(3);
    await pool.query(
      `UPDATE expenses SET cash_session_id = NULL, expense_date = $2, register_date = $2 WHERE id = $1`,
      [expense.id, date],
    );
    await insertBusinessDay(date, 'READY_TO_CLOSE');
    await pool.query(
      `INSERT INTO archive.cash_registers (register_date, closed_by) VALUES ($1, $2)`,
      [date, admin.id],
    );

    await rerun060();

    await expect(
      expensesService.update(
        expense.id,
        { amount: 150, description: 'editado', expense_date: date, payment_method: 'CASH' },
        asUser(admin),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: 'No se puede modificar un gasto que ya fue incluido en un cierre de caja.',
    });
    await expect(
      expensesService.cancel(expense.id, { reason: 'anular' }, asUser(admin)),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('la 060 no vincula a la caja sintética los sub-pagos por distribución ni sus reversas', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    const date = daysAgo(6);
    await pool.query(
      `INSERT INTO archive.cash_registers (register_date, closed_by) VALUES ($1, $2)`,
      [date, admin.id],
    );
    const parent = await legacyApprovedPayment({
      admin,
      approvedAt: `${date} 15:00`,
      registerDate: date,
    });
    // Sub-pago: sin movimiento legacy, aprobado el mismo día. Su plata ya está
    // dentro del amount_received del padre.
    const child = await legacyApprovedPayment({ admin, approvedAt: `${date} 15:00` });
    await pool.query(`UPDATE payments SET parent_payment_id = $2 WHERE id = $1`, [
      child.id,
      parent.id,
    ]);
    // Reversa del sub-pago (reverse() la crea sin caja, espejo del original).
    const childReversal = await legacyApprovedPayment({ admin, approvedAt: `${date} 18:00` });
    await pool.query(
      `UPDATE payments SET is_reversal = TRUE, reversed_by_payment_id = $2 WHERE id = $1`,
      [childReversal.id, child.id],
    );

    await rerun060();

    const rows = await pool.query(
      `SELECT id, cash_session_id FROM payments WHERE id = ANY($1::uuid[])`,
      [[parent.id, child.id, childReversal.id]],
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [r.id, r.cash_session_id]));
    expect(byId[parent.id]).not.toBeNull();
    expect(byId[child.id]).toBeNull();
    expect(byId[childReversal.id]).toBeNull();
  });

  it('un gasto DAILY sin caja se bloquea por la jornada de su register_date, no por expense_date', async () => {
    const admin = await createUserFixture({ role: 'ADMIN' });
    await cashSessionsService.open({ opening_amount: 1000 }, asUser(admin));
    const expense = await expensesService.create(
      { amount: 100, description: 'gasto viejo', expense_date: today(), payment_method: 'CASH' },
      asUser(admin),
    );
    // Entró en la jornada D-4 (cerrada), pero el usuario le puso fecha D-1 (abierta).
    await pool.query(
      `UPDATE expenses SET cash_session_id = NULL, register_date = $2, expense_date = $3 WHERE id = $1`,
      [expense.id, daysAgo(4), daysAgo(1)],
    );
    await insertBusinessDay(daysAgo(4), 'CLOSED');

    await expect(
      expensesService.update(
        expense.id,
        { amount: 150, description: 'editado', expense_date: daysAgo(1), payment_method: 'CASH' },
        asUser(admin),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: 'No se puede modificar un gasto que ya fue incluido en un cierre de caja.',
    });
  });
});
