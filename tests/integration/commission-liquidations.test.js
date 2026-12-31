// Integración — #228: liquidaciones de comisiones (armar, editar, pagar, anular).
//
// Todo pasa por la API HTTP. En cada caso de pago se verifica el saldo y la
// cantidad de egresos de Caja General, que es lo que no puede quedar mal.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createUserFixture,
  createCreditFixture,
  createInstallmentFixture,
} = require('./helpers/fixtures');
const { today } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const cashAccountsService = require('../../src/modules/cashAccounts/cashAccounts.service');
const cashAccountsQueries = require('../../src/modules/cashAccounts/cashAccounts.queries');
const { getSalaryWeekStart } = require('../../src/modules/commissions/salaryWeek');
const testQueries = require('../../src/modules/test/test.queries');
const seedLiquidations = require('../../src/seeds/07_liquidations_ui.seed');
const { withTransaction } = require('../../src/utils/transaction');

setupTestSuite();

const ddmmyyyy = (ymd) => ymd.split('-').reverse().join('/');

/** Suma días a una fecha 'YYYY-MM-DD'. */
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const BASE = '/api/commissions';
const NO_ID = '00000000-0000-0000-0000-000000000000';
const FUNDS = 100000;

let admin;

beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
});

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });
const get = (url, user = admin) => request(app).get(`${BASE}${url}`).set(auth(user));
const post = (url, body, user = admin) =>
  request(app).post(`${BASE}${url}`).set(auth(user)).send(body);
const put = (url, body, user = admin) =>
  request(app).put(`${BASE}${url}`).set(auth(user)).send(body);
const patch = (url, body, user = admin) =>
  request(app).patch(`${BASE}${url}`).set(auth(user)).send(body);

const create = (user, commissionIds, extra = {}) =>
  post('/liquidations', {
    user_id: user.id,
    commission_ids: commissionIds,
    include_salary: false,
    ...extra,
  });
const pay = (id, expected, extra = {}) =>
  post(`/liquidations/${id}/pay`, { payment_method: 'CASH', expected_total: expected, ...extra });

/** Comisión PENDING sobre un crédito nuevo; devuelve su id. */
const commission = async (userId, amount, weekStart = '2026-06-01') => {
  const credit = await createCreditFixture({ total_amount: 10000 });
  const r = await pool.query(
    `INSERT INTO commissions (user_id, credit_id, amount, status, week_start, week_end)
     VALUES ($1, $2, $3, 'PENDING', $4, $5) RETURNING id`,
    [userId, credit.id, amount, weekStart, addDays(weekStart, 5)],
  );
  return r.rows[0].id;
};

const salary = (userId, amount) =>
  pool.query(`INSERT INTO salaries (user_id, weekly_amount, active) VALUES ($1, $2, TRUE)`, [
    userId,
    amount,
  ]);

const seller = async ({ weekly, role = 'SELLER' } = {}) => {
  const u = await createUserFixture({ role });
  if (weekly) await salary(u.id, weekly);
  return u;
};

const fund = async (amount = FUNDS) => {
  const acc = await cashAccountsQueries.findGeneralCashAccount();
  await cashAccountsService.registerMovement(
    acc.id,
    { movementType: 'ADJUSTMENT', direction: 'IN', amount },
    { id: admin.id, role: admin.role },
  );
};

/** Saldo de Caja General y egresos por liquidaciones. */
const cash = async () => {
  const acc = await cashAccountsQueries.findGeneralCashAccount();
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float8 AS total
       FROM cash_account_movements WHERE movement_type = 'SALARY_PAYMENT'`,
  );
  return { balance: acc.current_balance, movements: r.rows[0].n, paid: r.rows[0].total };
};
const untouched = { balance: FUNDS, movements: 0, paid: 0 };
const spent = (amount, movements = 1) => ({
  balance: FUNDS - amount,
  movements,
  paid: amount,
});

const commissionRows = async (ids) =>
  (
    await pool.query(
      `SELECT id, status, liquidation_id FROM commissions WHERE id = ANY($1::uuid[])`,
      [ids],
    )
  ).rows;
const liquidationRows = async () =>
  (await pool.query(`SELECT * FROM commission_liquidations ORDER BY created_at, id`)).rows;

/** Arma una liquidación PENDING y devuelve su cuerpo. */
const draft = async (user, ids, extra) => {
  const res = await create(user, ids, extra);
  expect(res.status).toBe(201);
  return res.body.data;
};

/** Devuelve las respuestas de requests simultáneos, ordenadas por status. */
const race = async (...requests) =>
  (await Promise.allSettled(requests)).map((r) => r.value).sort((a, b) => a.status - b.status);

describe('armar (POST /liquidations)', () => {
  it('crea una PENDING con las comisiones elegidas, sin tocar la caja', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 300, '2026-06-01');
    const b = await commission(user.id, 200, '2026-06-08');
    const c = await commission(user.id, 50);

    const liq = await draft(user, [a, b], { include_salary: true });

    expect(liq).toMatchObject({
      status: 'PENDING',
      commissions_total: 500,
      salary_amount: 1000,
      total_paid: 1500,
      week_start: '2026-06-01',
      week_end: '2026-06-13',
      salary_week_start: getSalaryWeekStart(),
      created_by: admin.id,
      paid_by: null,
      paid_at: null,
      payment_method: null,
    });
    const rows = await commissionRows([a, b, c]);
    expect(
      rows
        .filter((r) => r.liquidation_id === liq.id)
        .map((r) => r.id)
        .sort(),
    ).toEqual([a, b].sort());
    expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
    expect(await cash()).toEqual(untouched);
  });

  it('con payment crea y paga en la misma operación', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);

    const res = await create(user, [a], {
      payment: { payment_method: 'CASH', transfer_reference: 'REF-1', expected_total: 300 },
    });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'PAID',
      total_paid: 300,
      payment_method: 'CASH',
      transfer_reference: 'REF-1',
      paid_by: admin.id,
    });
    expect(await commissionRows([a])).toEqual([
      { id: a, status: 'PAID', liquidation_id: res.body.data.id },
    ]);
    expect(await cash()).toEqual(spent(300));
  });

  it('si el pago al momento falla no queda nada', async () => {
    const user = await seller();
    const a = await commission(user.id, 300);

    const res = await create(user, [a], {
      payment: { payment_method: 'CASH', expected_total: 300 },
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_BALANCE');
    expect(await liquidationRows()).toEqual([]);
    expect(await commissionRows([a])).toEqual([{ id: a, status: 'PENDING', liquidation_id: null }]);
    expect(await cash()).toEqual({ balance: 0, movements: 0, paid: 0 });
  });

  it('comisión ajena, inexistente, pagada o ya tomada → 409 COMMISSION_NOT_AVAILABLE', async () => {
    const user = await seller();
    const other = await seller();
    const foreign = await commission(other.id, 100);
    const paid = await commission(user.id, 100);
    await pool.query(`UPDATE commissions SET status = 'PAID' WHERE id = $1`, [paid]);
    const taken = await commission(user.id, 100);
    await draft(user, [taken]);

    for (const id of [foreign, paid, taken, NO_ID]) {
      const res = await create(user, [id]);
      expect([res.status, res.body.code]).toEqual([409, 'COMMISSION_NOT_AVAILABLE']);
    }
    expect(await liquidationRows()).toHaveLength(1);
  });

  it('sin monto positivo → 409 NOTHING_TO_LIQUIDATE', async () => {
    const user = await seller();
    const negative = await commission(user.id, -100);

    for (const ids of [[], [negative]]) {
      const res = await create(user, ids);
      expect([res.status, res.body.code]).toEqual([409, 'NOTHING_TO_LIQUIDATE']);
    }
    expect(await liquidationRows()).toEqual([]);
  });

  it('sueldo sin sueldo activo o sin rol de venta/cobranza → 409 SALARY_NOT_AVAILABLE', async () => {
    const without = await seller();
    const inactive = await seller({ weekly: 1000 });
    await pool.query(`UPDATE users SET status = 'INACTIVE' WHERE id = $1`, [inactive.id]);

    for (const user of [without, inactive]) {
      const id = await commission(user.id, 100);
      const res = await create(user, [id], { include_salary: true });
      expect([res.status, res.body.code]).toEqual([409, 'SALARY_NOT_AVAILABLE']);
      // #189: las comisiones se liquidan igual.
      expect((await create(user, [id])).status).toBe(201);
    }
  });

  it('usuario inexistente → 404 y datos inválidos → 400', async () => {
    const user = await seller();
    const a = await commission(user.id, 100);
    expect((await create({ id: NO_ID }, [a])).status).toBe(404);
    expect((await create(user, [a, a])).status).toBe(400);
    expect((await create(user, ['x'])).status).toBe(400);
    expect((await post('/liquidations', { user_id: user.id, include_salary: false })).status).toBe(
      400,
    );
    expect((await create(user, [a], { payment: { payment_method: 'CASH' } })).status).toBe(400);
    expect(await liquidationRows()).toEqual([]);
  });
});

describe('editar (PUT /liquidations/:id)', () => {
  it('reemplaza la lista, libera las que salen y recalcula semanas y totales', async () => {
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 300, '2026-06-01');
    const b = await commission(user.id, 200, '2026-06-08');
    const liq = await draft(user, [a], { include_salary: true });

    const res = await put(`/liquidations/${liq.id}`, {
      commission_ids: [b],
      include_salary: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'PENDING',
      commissions_total: 200,
      salary_amount: 0,
      total_paid: 200,
      week_start: '2026-06-08',
      week_end: '2026-06-13',
    });
    const rows = await commissionRows([a, b]);
    expect(rows.find((r) => r.id === a).liquidation_id).toBeNull();
    expect(rows.find((r) => r.id === b).liquidation_id).toBe(liq.id);
  });

  it('un error deja la liquidación como estaba; inexistente → 404', async () => {
    const user = await seller();
    const other = await seller();
    const a = await commission(user.id, 300);
    const foreign = await commission(other.id, 100);
    const liq = await draft(user, [a]);

    const bad = await put(`/liquidations/${liq.id}`, {
      commission_ids: [foreign],
      include_salary: false,
    });
    expect([bad.status, bad.body.code]).toEqual([409, 'COMMISSION_NOT_AVAILABLE']);
    const empty = await put(`/liquidations/${liq.id}`, {
      commission_ids: [],
      include_salary: false,
    });
    expect([empty.status, empty.body.code]).toEqual([409, 'NOTHING_TO_LIQUIDATE']);
    expect((await commissionRows([a]))[0].liquidation_id).toBe(liq.id);
    expect(
      (await put(`/liquidations/${NO_ID}`, { commission_ids: [], include_salary: false })).status,
    ).toBe(404);
  });
});

describe('pagar (POST /liquidations/:id/pay)', () => {
  it('paga: comisiones y liquidación PAID y un egreso en Caja General', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 300.1);
    const b = await commission(user.id, 0.2);
    const liq = await draft(user, [a, b], { include_salary: true });

    const res = await pay(liq.id, 1300.3, { transfer_reference: 'REF-2' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'PAID',
      total_paid: 1300.3,
      salary_amount: 1000,
      paid_by: admin.id,
      transfer_reference: 'REF-2',
    });
    expect(res.body.data.salary_week_start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${res.body.data.salary_week_start}T00:00:00Z`).getUTCDay()).toBe(1);
    expect((await commissionRows([a, b])).every((r) => r.status === 'PAID')).toBe(true);
    expect(await cash()).toEqual(spent(1300.3));

    const mov = await pool.query(
      `SELECT reference_type, reference_id, direction FROM cash_account_movements
        WHERE movement_type = 'SALARY_PAYMENT'`,
    );
    expect(mov.rows).toEqual([
      { reference_type: 'COMMISSION_LIQUIDATION', reference_id: liq.id, direction: 'OUT' },
    ]);
  });

  it('el sueldo se relee al pagar: si cambió → 409 TOTAL_CHANGED con el total actual', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const liq = await draft(user, [], { include_salary: true });
    await pool.query(`UPDATE salaries SET weekly_amount = 1200 WHERE user_id = $1`, [user.id]);

    const stale = await pay(liq.id, 1000);
    expect([stale.status, stale.body.code]).toEqual([409, 'TOTAL_CHANGED']);
    expect(stale.body.data).toEqual({ total: 1200 });
    expect(stale.body.message).toBe(
      'El total cambió: ahora es $1.200,00. Revisalo antes de pagar.',
    );
    expect((await liquidationRows())[0].status).toBe('PENDING');
    expect(await cash()).toEqual(untouched);

    const ok = await pay(liq.id, 1200);
    expect(ok.body.data).toMatchObject({ salary_amount: 1200, total_paid: 1200 });
    expect(await cash()).toEqual(spent(1200));
  });

  it('include_salary al pagar agrega o quita el sueldo', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a], { include_salary: true });

    const res = await pay(liq.id, 300, { include_salary: false });

    expect(res.body.data).toMatchObject({
      salary_amount: 0,
      total_paid: 300,
      salary_week_start: null,
    });
    expect(await cash()).toEqual(spent(300));
  });

  it('solo sueldo: las semanas quedan en la del pago', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const liq = await draft(user, [], { include_salary: true });
    await pool.query(
      `UPDATE commission_liquidations SET week_start = '2020-01-06', week_end = '2020-01-11'
        WHERE id = $1`,
      [liq.id],
    );

    const res = await pay(liq.id, 1000);

    expect(res.body.data.week_start).toBe(res.body.data.salary_week_start);
    expect(res.body.data.week_end).toBe(addDays(res.body.data.week_start, 5));
  });

  it('saldo insuficiente: 409 y sigue PENDING', async () => {
    await fund(100);
    const user = await seller();
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a]);

    const res = await pay(liq.id, 300);

    expect([res.status, res.body.code]).toEqual([409, 'INSUFFICIENT_BALANCE']);
    expect((await liquidationRows())[0].status).toBe('PENDING');
    expect((await commissionRows([a]))[0]).toMatchObject({
      status: 'PENDING',
      liquidation_id: liq.id,
    });
    expect(await cash()).toEqual({ balance: 100, movements: 0, paid: 0 });
  });

  it('una comisión que dejó de estar PENDING frena el pago', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a]);
    await pool.query(`UPDATE commissions SET status = 'REVERSED' WHERE id = $1`, [a]);

    const res = await pay(liq.id, 300);

    expect([res.status, res.body.code]).toEqual([409, 'COMMISSION_NOT_AVAILABLE']);
    expect(await cash()).toEqual(untouched);
  });

  it('pagar, editar o anular algo no PENDING → 409 LIQUIDATION_NOT_PENDING; inexistente → 404', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a]);
    await pay(liq.id, 300);

    const results = [
      await pay(liq.id, 300),
      await put(`/liquidations/${liq.id}`, { commission_ids: [a], include_salary: false }),
      await patch(`/liquidations/${liq.id}/cancel`, { reason: 'x' }),
    ];
    for (const res of results) {
      expect([res.status, res.body.code]).toEqual([409, 'LIQUIDATION_NOT_PENDING']);
    }
    expect((await pay(NO_ID, 300)).status).toBe(404);
    expect((await patch(`/liquidations/${NO_ID}/cancel`, { reason: 'x' })).status).toBe(404);
    expect(await cash()).toEqual(spent(300));
  });
});

describe('anular (PATCH /liquidations/:id/cancel)', () => {
  it('es una baja lógica que libera las comisiones; el motivo es obligatorio', async () => {
    const user = await seller();
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a]);

    for (const body of [{}, { reason: '  ' }, { reason: 'x'.repeat(501) }]) {
      expect((await patch(`/liquidations/${liq.id}/cancel`, body)).status).toBe(400);
    }
    const res = await patch(`/liquidations/${liq.id}/cancel`, { reason: 'Error de carga' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelled_by: admin.id,
      cancel_reason: 'Error de carga',
    });
    expect(res.body.data.cancelled_at).toBeTruthy();
    expect(await commissionRows([a])).toEqual([{ id: a, status: 'PENDING', liquidation_id: null }]);
    expect((await create(user, [a])).status).toBe(201);
  });
});

describe('un sueldo por empleado y semana de pago', () => {
  it('rechaza el segundo sueldo aunque las comisiones sean de otra semana', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 100, '2026-06-01');
    const b = await commission(user.id, 200, '2026-06-08');
    const first = await draft(user, [a], { include_salary: true });
    expect((await pay(first.id, 1100)).status).toBe(200);

    const res = await create(user, [b], { include_salary: true });

    expect([res.status, res.body.code]).toEqual([409, 'SALARY_ALREADY_PAID']);
    expect(res.body.message).toContain(ddmmyyyy(getSalaryWeekStart()));
    expect(await cash()).toEqual(spent(1100));
    const second = await draft(user, [b]);
    expect((await pay(second.id, 200)).status).toBe(200);
    expect(await cash()).toEqual(spent(1300, 2));
  });

  it('el sueldo pagado en otra semana no bloquea', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const first = await draft(user, [], { include_salary: true });
    await pay(first.id, 1000);
    await pool.query(
      `UPDATE commission_liquidations SET salary_week_start = salary_week_start - 7 WHERE id = $1`,
      [first.id],
    );
    const second = await draft(user, [], { include_salary: true });

    expect((await pay(second.id, 1000)).status).toBe(200);
    expect(await cash()).toEqual(spent(2000, 2));
  });
});

describe('simultáneos', () => {
  it('doble pago de la misma liquidación: se paga una vez', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a], { include_salary: true });

    const [ok, rejected] = await race(pay(liq.id, 1300), pay(liq.id, 1300));

    expect([ok.status, rejected.status]).toEqual([200, 409]);
    expect(rejected.body.code).toBe('LIQUIDATION_NOT_PENDING');
    expect(await cash()).toEqual(spent(1300));
  });

  it('dos sueldos pagando al momento: sale uno solo', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const body = {
      include_salary: true,
      payment: { payment_method: 'CASH', expected_total: 1000 },
    };

    const [ok, rejected] = await race(create(user, [], body), create(user, [], body));

    expect([ok.status, rejected.status]).toEqual([201, 409]);
    expect(rejected.body.code).toBe('SALARY_ALREADY_PAID');
    expect(await liquidationRows()).toHaveLength(1);
    expect(await cash()).toEqual(spent(1000));
  });

  it('dos borradores de la misma semana a la vez: queda uno', async () => {
    const user = await seller({ weekly: 1000 });
    const body = { include_salary: true };

    const [ok, rejected] = await race(create(user, [], body), create(user, [], body));

    expect([ok.status, rejected.status]).toEqual([201, 409]);
    expect(rejected.body.code).toBe('SALARY_WEEK_TAKEN');
    expect(await liquidationRows()).toHaveLength(1);
  });

  it('pago al momento contra un borrador de la misma semana: queda uno', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const paying = {
      include_salary: true,
      payment: { payment_method: 'CASH', expected_total: 1000 },
    };

    const [ok, rejected] = await race(
      create(user, [], paying),
      create(user, [], { include_salary: true }),
    );

    expect([ok.status, rejected.status]).toEqual([201, 409]);
    expect(['SALARY_WEEK_TAKEN', 'SALARY_ALREADY_PAID']).toContain(rejected.body.code);
    expect(await liquidationRows()).toHaveLength(1);
    expect(await cash()).toEqual(ok.body.data.status === 'PAID' ? spent(1000) : untouched);
  });

  it('la misma comisión en dos armados con pago: entra en una sola', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);
    const body = { payment: { payment_method: 'CASH', expected_total: 300 } };

    const [ok, rejected] = await race(create(user, [a], body), create(user, [a], body));

    expect([ok.status, rejected.status]).toEqual([201, 409]);
    expect(rejected.body.code).toBe('COMMISSION_NOT_AVAILABLE');
    expect(await liquidationRows()).toHaveLength(1);
    expect(await cash()).toEqual(spent(300));
  });

  it('editar contra pagar: el egreso coincide con lo que quedó guardado', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);
    const b = await commission(user.id, 200);
    const liq = await draft(user, [a]);

    await race(
      put(`/liquidations/${liq.id}`, { commission_ids: [a, b], include_salary: false }),
      pay(liq.id, 300),
    );

    const [row] = await liquidationRows();
    const rows = await commissionRows([a, b]);
    if (row.status === 'PAID') {
      expect(await cash()).toEqual(spent(300));
      expect(rows.find((r) => r.id === b)).toMatchObject({
        status: 'PENDING',
        liquidation_id: null,
      });
    } else {
      expect(Number(row.total_paid)).toBe(500);
      expect(rows.every((r) => r.status === 'PENDING')).toBe(true);
      expect(await cash()).toEqual(untouched);
    }
  });

  it('anular contra pagar: gana uno solo', async () => {
    await fund();
    const user = await seller();
    const a = await commission(user.id, 300);
    const liq = await draft(user, [a]);

    const [ok, rejected] = await race(
      patch(`/liquidations/${liq.id}/cancel`, { reason: 'x' }),
      pay(liq.id, 300),
    );

    expect([ok.status, rejected.status]).toEqual([200, 409]);
    expect(rejected.body.code).toBe('LIQUIDATION_NOT_PENDING');
    const paid = ok.body.data.status === 'PAID';
    expect(await cash()).toEqual(paid ? spent(300) : untouched);
    expect((await commissionRows([a]))[0]).toMatchObject(
      paid
        ? { status: 'PAID', liquidation_id: liq.id }
        : { status: 'PENDING', liquidation_id: null },
    );
  });
});

describe('consultas', () => {
  it('GET /commissions trae liquidation_id, cuotas pagadas/totales y filtra available', async () => {
    const user = await seller();
    const taken = await commission(user.id, 100);
    const free = await commission(user.id, 200);
    const done = await commission(user.id, 50);
    await pool.query(`UPDATE commissions SET status = 'PAID' WHERE id = $1`, [done]);
    const liq = await draft(user, [taken]);
    const { rows } = await pool.query(`SELECT credit_id FROM commissions WHERE id = $1`, [free]);
    const statuses = ['PAID', 'PENDING', 'PLAN_CHANGE_CANCELLED', 'WRITTEN_OFF'];
    for (const [i, status] of statuses.entries()) {
      await createInstallmentFixture({
        credit_id: rows[0].credit_id,
        installment_number: i + 1,
        status,
      });
    }

    const all = (await get(`?user_id=${user.id}`)).body.data;
    const byId = Object.fromEntries(all.map((c) => [c.id, c]));
    expect(byId[taken].liquidation_id).toBe(liq.id);
    expect(byId[free]).toMatchObject({
      liquidation_id: null,
      installments_paid: 1,
      installments_total: 2,
    });

    const available = (await get(`?user_id=${user.id}&available=true`)).body.data;
    expect(available.map((c) => c.id)).toEqual([free]);
    const paged = await get(`?available=true&limit=1`);
    expect(paged.body.pagination.total).toBe(1);
    expect((await get('?available=quizas')).status).toBe(400);
  });

  it('GET /liquidations: sin status solo PAID; summary y filtros para el Admin', async () => {
    await fund();
    const one = await seller();
    const two = await seller();
    const paid = await draft(one, [await commission(one.id, 100)]);
    await pay(paid.id, 100);
    const pending = await draft(one, [
      await commission(one.id, 200),
      await commission(one.id, 0.1),
    ]);
    const cancelled = await draft(one, [await commission(one.id, 50)]);
    await patch(`/liquidations/${cancelled.id}/cancel`, { reason: 'x' });
    await draft(two, [await commission(two.id, 0.2)]);

    const res = await get('/liquidations');
    expect(res.body.data.map((l) => l.id)).toEqual([paid.id]);
    expect(res.body.summary).toEqual({ total_to_pay: 200.3 });
    expect(res.body.data[0]).toMatchObject({
      status: 'PAID',
      commissions_count: 1,
      user_role: 'SELLER',
      created_by: admin.id,
      salary_week_start: null,
      cancelled_by: null,
      cancelled_at: null,
      cancel_reason: null,
      paid_by_name: 'Test User',
      user_name: 'Test User',
    });

    const pendings = await get(`/liquidations?status=PENDING&user_id=${one.id}`);
    expect(pendings.body.data.map((l) => l.id)).toEqual([pending.id]);
    expect(pendings.body.data[0]).toMatchObject({ commissions_count: 2, paid_by_name: null });
    expect(pendings.body.summary).toEqual({ total_to_pay: 200.1 });
    expect((await get('/liquidations?status=CANCELLED')).body.data.map((l) => l.id)).toEqual([
      cancelled.id,
    ]);
    expect((await get('/liquidations?status=OTRO')).status).toBe(400);
  });

  it('un no Admin ve solo las suyas pagadas, mande lo que mande, y sin summary', async () => {
    await fund();
    const one = await seller();
    const two = await seller();
    const mine = await draft(one, [await commission(one.id, 100)]);
    await pay(mine.id, 100);
    await draft(one, [await commission(one.id, 200)]);
    const theirs = await draft(two, [await commission(two.id, 300)]);
    await pay(theirs.id, 300);

    const res = await get(`/liquidations?status=PENDING&user_id=${two.id}`, one);

    expect(res.body.data.map((l) => l.id)).toEqual([mine.id]);
    expect(res.body).not.toHaveProperty('summary');
  });

  it('GET /liquidations/:id devuelve el detalle con sus comisiones', async () => {
    const user = await seller();
    const a = await commission(user.id, 100);
    const liq = await draft(user, [a]);

    const res = await get(`/liquidations/${liq.id}`);
    const listed = (await get(`?user_id=${user.id}`)).body.data;

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: liq.id, status: 'PENDING', commissions_count: 1 });
    expect(res.body.data.commissions).toEqual(listed);
    expect((await get(`/liquidations/${NO_ID}`)).status).toBe(404);
    expect((await get('/liquidations/x')).status).toBe(400);
  });

  it('las operaciones nuevas son solo de Admin', async () => {
    const user = await seller();
    const a = await commission(user.id, 100);
    const liq = await draft(user, [a]);

    for (const role of ['SELLER', 'COLLECTOR', 'SELLER_COLLECTOR']) {
      const actor = await createUserFixture({ role });
      const results = await Promise.all([
        post(
          '/liquidations',
          { user_id: user.id, commission_ids: [a], include_salary: false },
          actor,
        ),
        put(`/liquidations/${liq.id}`, { commission_ids: [], include_salary: false }, actor),
        post(`/liquidations/${liq.id}/pay`, { payment_method: 'CASH', expected_total: 100 }, actor),
        patch(`/liquidations/${liq.id}/cancel`, { reason: 'x' }, actor),
        get(`/liquidations/${liq.id}`, actor),
      ]);
      expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    }
  });
});

describe('transición: /liquidate y weekly-summary', () => {
  const liquidate = (user) => post('/liquidate', { user_id: user.id, payment_method: 'CASH' });
  const summaryOf = async (user) =>
    (await get('/weekly-summary')).body.data.employees.find((e) => e.user_id === user.id);

  it('guarda liquidation_id y no toma comisiones de una pendiente', async () => {
    await fund();
    const user = await seller();
    const taken = await commission(user.id, 100);
    const free = await commission(user.id, 200);
    await draft(user, [taken]);
    expect(await summaryOf(user)).toMatchObject({ commissions_total: 200, total_net: 200 });

    const res = await liquidate(user);

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'PAID', total_paid: 200 });
    const rows = await commissionRows([taken, free]);
    expect(rows.find((r) => r.id === free)).toMatchObject({
      status: 'PAID',
      liquidation_id: res.body.data.id,
    });
    expect(rows.find((r) => r.id === taken).status).toBe('PENDING');
    expect(await cash()).toEqual(spent(200));
    expect(await summaryOf(user)).toBeUndefined();
  });

  it('no repite el sueldo de la semana: paga solo comisiones o responde 409', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    await commission(user.id, 100);
    expect((await liquidate(user)).body.data.total_paid).toBe(1100);
    expect(await summaryOf(user)).toBeUndefined();

    await commission(user.id, 50);
    expect(await summaryOf(user)).toMatchObject({ salary_amount: 0, total_net: 50 });
    const again = await liquidate(user);
    expect(again.body.data).toMatchObject({ salary_amount: 0, total_paid: 50 });

    const nothing = await liquidate(user);
    expect([nothing.status, nothing.body.message]).toEqual([
      409,
      'Este empleado ya fue liquidado para el período correspondiente.',
    ]);
    expect(await cash()).toEqual(spent(1150, 2));
  });

  it('dos /liquidate a la vez pagan una sola vez', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    await commission(user.id, 100);

    const [ok, rejected] = await race(liquidate(user), liquidate(user));

    expect([ok.status, rejected.status]).toEqual([201, 409]);
    expect(await cash()).toEqual(spent(1100));
  });

  it('la semana del sueldo es la de pago', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const res = await liquidate(user);
    const { salary_week_start: monday } = res.body.data;
    expect(today() >= monday && today() <= addDays(monday, 6)).toBe(true);
  });
});

describe('herramientas que dependen del esquema', () => {
  it('el reset E2E suelta las comisiones antes de borrar las liquidaciones', async () => {
    const user = await seller();
    const a = await commission(user.id, 100);
    await draft(user, [a]);

    await withTransaction((client) => testQueries.deleteCommissionLiquidations(client, user.id));

    expect(await liquidationRows()).toEqual([]);
    expect((await commissionRows([a]))[0].liquidation_id).toBeNull();
  });

  it('el seed 07 se puede correr dos veces', async () => {
    const vendor = await seller();
    await createUserFixture({ role: 'COLLECTOR' });
    for (let i = 0; i < 8; i++) {
      const credit = await createCreditFixture({ type: 'SALE' });
      await pool.query(`UPDATE credits SET created_by = $1 WHERE id = $2`, [vendor.id, credit.id]);
    }

    await seedLiquidations();
    const first = (await liquidationRows()).length;
    await seedLiquidations();

    expect(first).toBeGreaterThan(0);
    expect(await liquidationRows()).toHaveLength(first);
  });
});

describe('sueldo pagado por el código anterior (despliegue o rollback)', () => {
  it('cuenta como sueldo de la semana', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    await pool.query(
      `INSERT INTO commission_liquidations
         (user_id, week_start, week_end, commissions_total, salary_amount,
          total_paid, payment_method, paid_by, paid_at)
       VALUES ($1, '2020-01-06', '2020-01-11', 0, 1000, 1000, 'CASH', $2, NOW())`,
      [user.id, admin.id],
    );
    await commission(user.id, 100);

    const [row] = await liquidationRows();
    const { rows } = await pool.query(
      'SELECT salary_week_start FROM commission_liquidations WHERE id = $1',
      [row.id],
    );
    expect(rows[0].salary_week_start).toBe(getSalaryWeekStart());
    const res = await post('/liquidate', { user_id: user.id, payment_method: 'CASH' });
    expect(res.body.data).toMatchObject({ salary_amount: 0, total_paid: 100 });
    expect(await cash()).toEqual(spent(100));
  });
});

describe('entradas con tipo inválido', () => {
  it('responden 400 sin cambiar filas ni saldo', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 100);
    const b = await commission(user.id, 200);
    const liq = await draft(user, [a]);
    const snapshot = async () => ({
      liquidations: await liquidationRows(),
      commissions: await commissionRows([a, b]),
      cash: await cash(),
    });
    const before = await snapshot();

    const newBody = { user_id: user.id, commission_ids: [b], include_salary: false };
    const payment = { payment_method: 'CASH', expected_total: 200 };
    const payBody = { payment_method: 'CASH', expected_total: 100 };
    const oneStep = { user_id: user.id, payment_method: 'CASH' };
    const editBody = { commission_ids: [b], include_salary: false };
    const send = {
      create: (patch_) => post('/liquidations', { ...newBody, ...patch_ }),
      createPaying: (patch_) =>
        post('/liquidations', { ...newBody, payment: { ...payment, ...patch_ } }),
      edit: (patch_) => put(`/liquidations/${liq.id}`, { ...editBody, ...patch_ }),
      pay: (patch_) => post(`/liquidations/${liq.id}/pay`, { ...payBody, ...patch_ }),
      liquidate: (patch_) => post('/liquidate', { ...oneStep, ...patch_ }),
      cancel: (patch_) => patch(`/liquidations/${liq.id}/cancel`, { reason: 'x', ...patch_ }),
    };

    const monday = getSalaryWeekStart();
    const cases = [
      ['create', { commission_ids: [[b]] }],
      ['create', { commission_ids: [[]] }],
      ['edit', { commission_ids: [[b]] }],
      ['edit', { commission_ids: [[]] }],
      ['create', { user_id: [] }],
      ['create', { user_id: [user.id] }],
      ['liquidate', { user_id: [] }],
      ['liquidate', { user_id: [user.id] }],
      ...['pay', 'createPaying', 'liquidate'].flatMap((target) => [
        [target, { payment_method: ['CASH'] }],
        [target, { payment_method: [] }],
        [target, { transfer_reference: ['x'] }],
        [target, { transfer_reference: [] }],
        [target, { transfer_reference: 5 }],
      ]),
      ...['create', 'edit', 'pay'].flatMap((target) =>
        [[], [false], [true], 'false', 'true', 0, 1, null].map((value) => [
          target,
          { include_salary: value },
        ]),
      ),
      ...['create', 'edit', 'pay'].flatMap((target) =>
        [
          [monday],
          [],
          {},
          5,
          null,
          '',
          '2026-02-30',
          '0000-01-03',
          '0001-01-01',
          '1900-01-01',
          addDays(monday, 1),
          addDays(monday, 7),
          'ayer',
        ].map((value) => [target, { include_salary: true, salary_week_start: value }]),
      ),
      ['create', { salary_week_start: monday }],
      ['edit', { salary_week_start: monday }],
      ['pay', { salary_week_start: monday }],
      ['pay', { include_salary: false, salary_week_start: monday }],
      ['cancel', { reason: ['x'] }],
      ['cancel', { reason: [] }],
      ['cancel', { reason: 5 }],
      ...[
        ['pay', 100],
        ['createPaying', 200],
      ].flatMap(([target, total]) =>
        [[total], [], String(total)].map((value) => [target, { expected_total: value }]),
      ),
    ];
    const queries = [
      ...['user_id', 'status', 'week_start', 'available'].map((name) => ['', name]),
      ...['user_id', 'status'].map((name) => ['/liquidations', name]),
    ];
    const values = {
      user_id: user.id,
      status: 'PENDING',
      week_start: '2026-06-01',
      available: 'true',
    };

    const accepted = [];
    for (const [target, patch_] of cases) {
      const { status } = await send[target](patch_);
      if (status !== 400) accepted.push(`${target} ${JSON.stringify(patch_)} -> ${status}`);
    }
    for (const [path, name] of queries) {
      const url = `${path}?${name}=${values[name]}&${name}=${values[name]}`;
      const { status } = await get(url);
      if (status !== 400) accepted.push(`GET ${path}?${name} repetido -> ${status}`);
    }

    expect(accepted).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });
});

describe('vendedor activo que pasó a ADMIN con sueldo cargado', () => {
  it('no cobra sueldo: 409 al pedirlo y /liquidate paga solo comisiones', async () => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const a = await commission(user.id, 100);
    await pool.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [user.id]);

    const res = await create(user, [a], { include_salary: true });
    expect([res.status, res.body.code]).toEqual([409, 'SALARY_NOT_AVAILABLE']);

    const paid = await post('/liquidate', { user_id: user.id, payment_method: 'CASH' });
    expect(paid.body.data).toMatchObject({ salary_amount: 0, total_paid: 100 });
    expect(await cash()).toEqual(spent(100));
  });
});

describe('el Admin elige la semana del sueldo', () => {
  const current = () => getSalaryWeekStart();
  const late = () => addDays(current(), -7);
  const salaried = () => seller({ weekly: 1000 });
  const withSalary = (user, extra = {}, ids = []) =>
    create(user, ids, { include_salary: true, ...extra });
  const edit = (id, extra = {}, ids = []) =>
    put(`/liquidations/${id}`, { commission_ids: ids, include_salary: true, ...extra });
  const weeks = async () =>
    (
      await pool.query(
        'SELECT salary_week_start AS week, status FROM commission_liquidations ORDER BY created_at',
      )
    ).rows;

  it('por defecto es la actual; se guarda y se devuelve en respuestas, listado y detalle', async () => {
    const user = await salaried();

    const res = await withSalary(user);

    expect(res.status).toBe(201);
    expect(res.body.data.salary_week_start).toBe(current());
    const list = await get('/liquidations?status=PENDING');
    expect(list.body.data[0].salary_week_start).toBe(current());
    const detail = await get(`/liquidations/${res.body.data.id}`);
    expect(detail.body.data.salary_week_start).toBe(current());
  });

  it('dos borradores con la misma semana: el segundo 409 SALARY_WEEK_TAKEN', async () => {
    const user = await salaried();
    await withSalary(user, { salary_week_start: late() });

    const res = await withSalary(user, { salary_week_start: late() });

    expect([res.status, res.body.code]).toEqual([409, 'SALARY_WEEK_TAKEN']);
    expect(res.body.message).toContain(ddmmyyyy(late()));
    expect(await liquidationRows()).toHaveLength(1);
    // Sin sueldo no reserva semana.
    const a = await commission(user.id, 100);
    expect((await create(user, [a])).body.data.salary_week_start).toBeNull();
  });

  it('semana atrasada y actual pagadas el mismo día, una de solo sueldo', async () => {
    await fund();
    const user = await salaried();
    const a = await commission(user.id, 100);
    const old = await withSalary(user, { salary_week_start: late() });
    const now = await withSalary(user, {}, [a]);

    const first = await pay(old.body.data.id, 1000);
    const second = await pay(now.body.data.id, 1100);

    // Pagar un borrador atrasado no le mueve la semana.
    expect([first.status, first.body.data.salary_week_start]).toEqual([200, late()]);
    expect([second.status, second.body.data.salary_week_start]).toEqual([200, current()]);
    expect(await cash()).toEqual(spent(2100, 2));
  });

  it('cancelar libera la semana y la anulada la conserva como historial', async () => {
    const user = await salaried();
    const first = await withSalary(user);
    await patch(`/liquidations/${first.body.data.id}/cancel`, { reason: 'x' });

    const second = await withSalary(user);

    expect(second.status).toBe(201);
    expect(await weeks()).toEqual([
      { week: current(), status: 'CANCELLED' },
      { week: current(), status: 'PENDING' },
    ]);
  });

  it('editar conserva la semana, la cambia o la rechaza si está tomada', async () => {
    const user = await salaried();
    const one = (await withSalary(user, { salary_week_start: late() })).body.data;

    expect((await edit(one.id)).body.data.salary_week_start).toBe(late());
    const earlier = addDays(current(), -14);
    expect((await edit(one.id, { salary_week_start: earlier })).body.data.salary_week_start).toBe(
      earlier,
    );
    const two = (await withSalary(user)).body.data;
    const taken = await edit(one.id, { salary_week_start: current() });
    expect([taken.status, taken.body.code]).toEqual([409, 'SALARY_WEEK_TAKEN']);
    expect((await weeks()).map((w) => w.week)).toEqual([earlier, current()]);

    // Quitar el sueldo libera la semana.
    const a = await commission(user.id, 100);
    const removed = await put(`/liquidations/${two.id}`, {
      commission_ids: [a],
      include_salary: false,
    });
    expect(removed.body.data.salary_week_start).toBeNull();
    expect((await edit(one.id, { salary_week_start: current() })).status).toBe(200);
  });

  it('editar a una semana pagada → 409 SALARY_ALREADY_PAID', async () => {
    await fund();
    const user = await salaried();
    const paid = (await withSalary(user)).body.data;
    await pay(paid.id, 1000);
    const one = (await withSalary(user, { salary_week_start: late() })).body.data;

    const res = await edit(one.id, { salary_week_start: current() });

    expect([res.status, res.body.code]).toEqual([409, 'SALARY_ALREADY_PAID']);
  });

  it('pagar agregando el sueldo con la semana elegida, o cambiándola', async () => {
    await fund();
    const user = await salaried();
    const a = await commission(user.id, 100);
    const b = await commission(user.id, 200);
    const first = await draft(user, [a]);
    const second = await draft(user, [b]);

    const added = await pay(first.id, 1100, { include_salary: true, salary_week_start: late() });
    expect(added.body.data.salary_week_start).toBe(late());

    const taken = await pay(second.id, 1200, {
      include_salary: true,
      salary_week_start: late(),
    });
    expect([taken.status, taken.body.code]).toEqual([409, 'SALARY_ALREADY_PAID']);
    const third = (await withSalary(user, { salary_week_start: addDays(current(), -14) })).body
      .data;
    const moved = await pay(third.id, 1000, { salary_week_start: current() });
    expect(moved.body.data.salary_week_start).toBe(current());
    expect(await cash()).toEqual(spent(2100, 2));
  });

  it('pagar al momento usa la semana elegida', async () => {
    await fund();
    const user = await salaried();

    const res = await withSalary(user, {
      salary_week_start: late(),
      payment: { payment_method: 'CASH', expected_total: 1000 },
    });

    expect(res.body.data).toMatchObject({ status: 'PAID', salary_week_start: late() });
  });

  it('/liquidate con la semana reservada por un borrador paga solo comisiones', async () => {
    await fund();
    const user = await salaried();
    await withSalary(user);
    await commission(user.id, 100);
    const liquidate = () => post('/liquidate', { user_id: user.id, payment_method: 'CASH' });
    const summary = await get('/weekly-summary');
    expect(summary.body.data.employees.find((e) => e.user_id === user.id)).toMatchObject({
      salary_amount: 0,
      total_net: 100,
    });

    const res = await liquidate();

    expect(res.body.data).toMatchObject({
      salary_amount: 0,
      total_paid: 100,
      salary_week_start: null,
    });
    const nothing = await liquidate();
    expect([nothing.status, nothing.body.code]).toEqual([409, 'SALARY_WEEK_TAKEN']);
    expect(await cash()).toEqual(spent(100));
  });
});

describe('choque de semana detectado recién por el índice', () => {
  /**
   * Deja sin confirmar una liquidación pendiente de la semana actual (el chequeo
   * previo no la ve), lanza el request y confirma cuando quedó esperando.
   */
  const collide = async (user, request_) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const week = getSalaryWeekStart();
      await client.query(
        `INSERT INTO commission_liquidations
           (user_id, week_start, week_end, total_paid, salary_amount, salary_week_start, status)
         VALUES ($1, $2, $2, 1000, 1000, $2, 'PENDING')`,
        [user.id, week],
      );
      const response = request_().then((r) => r);
      const waiting = `SELECT 1 FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      for (let i = 0; i < 200 && !(await client.query(waiting)).rows.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await client.query('COMMIT');
      return await response;
    } finally {
      client.release();
    }
  };

  it.each([
    ['armar', (user) => create(user, [], { include_salary: true })],
    [
      'editar',
      (user, id) => put(`/liquidations/${id}`, { commission_ids: [], include_salary: true }),
    ],
    ['pagar', (user, id) => pay(id, 1100, { include_salary: true })],
  ])('%s → 409 SALARY_WEEK_TAKEN y nada cambia', async (_, request_) => {
    await fund();
    const user = await seller({ weekly: 1000 });
    const liq = await draft(user, [await commission(user.id, 100)]);

    const res = await collide(user, () => request_(user, liq.id));

    expect([res.status, res.body.code]).toEqual([409, 'SALARY_WEEK_TAKEN']);
    expect(await liquidationRows()).toHaveLength(2);
    expect(await cash()).toEqual(untouched);
  });
});

describe('período de la liquidación según la semana del sueldo', () => {
  const late = () => addDays(getSalaryWeekStart(), -14);
  const period = (weekStart) => ({ week_start: weekStart, week_end: addDays(weekStart, 5) });
  const descriptions = async () =>
    (
      await pool.query(
        `SELECT description FROM cash_account_movements WHERE movement_type = 'SALARY_PAYMENT'`,
      )
    ).rows.map((r) => r.description);
  const salaried = () => seller({ weekly: 1000 });

  it('solo sueldo atrasado: el período es esa semana al armar, editar y pagar', async () => {
    await fund();
    const user = await salaried();

    const created = await create(user, [], { include_salary: true, salary_week_start: late() });
    expect(created.body.data).toMatchObject(period(late()));
    const earlier = addDays(late(), -7);
    const edited = await put(`/liquidations/${created.body.data.id}`, {
      commission_ids: [],
      include_salary: true,
      salary_week_start: earlier,
    });
    expect(edited.body.data).toMatchObject(period(earlier));
    const paid = await pay(created.body.data.id, 1000, { salary_week_start: late() });
    expect(paid.body.data).toMatchObject(period(late()));
    expect(await descriptions()).toEqual([
      `Liquidación Test User (${late()}..${addDays(late(), 5)})`,
    ]);
  });

  it('un borrador que pierde sus comisiones toma la semana del sueldo', async () => {
    const user = await salaried();
    const a = await commission(user.id, 100, '2026-06-01');
    const extra = { include_salary: true, salary_week_start: late() };
    const liq = await draft(user, [a], extra);
    expect(liq).toMatchObject(period('2026-06-01'));

    const res = await put(`/liquidations/${liq.id}`, {
      commission_ids: [],
      include_salary: true,
    });

    expect(res.body.data).toMatchObject(period(late()));
  });

  it('con comisiones el período no cambia y la descripción aclara la semana del sueldo', async () => {
    await fund();
    const user = await salaried();
    const a = await commission(user.id, 100, '2026-06-01');
    const liq = await draft(user, [a], { include_salary: true, salary_week_start: late() });

    const res = await pay(liq.id, 1100);

    expect(res.body.data).toMatchObject(period('2026-06-01'));
    expect(await descriptions()).toEqual([
      `Liquidación Test User (2026-06-01..2026-06-06), sueldo semana ${ddmmyyyy(late())}`,
    ]);
  });
});
