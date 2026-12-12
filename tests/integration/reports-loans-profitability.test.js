// Integración — Rentabilidad de préstamos (vpsClaudio):
//   GET /api/reports/loans-profitability?date_from&date_to&group_by
//
// Regla de cálculo (prorrateo):
//   · Cada préstamo tiene capital P (total_amount) y total pactado T
//     (Σ original_amount de sus cuotas, sin las anuladas por cambio de plan).
//   · Cada peso cobrado de una cuota cubre primero su importe original y se
//     reparte capital/interés en la proporción P/T. Lo que excede el importe
//     original de la cuota es mora: ganancia, pero aparte.
//   · Las renovaciones (RENEWAL) son ganancia completa y no bajan el capital.
//   · Las reversiones restan; los excedentes (ADVANCE_DISTRIBUTION) no se
//     cuentan dos veces: el cobro padre imputa a su cuota solo lo que no fue a
//     las hijas.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCreditFixture,
  createInstallmentFixture,
  createUserFixture,
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { today, daysAgo, daysFromNow } = require('./helpers/dates');
const { generateInternalToken } = require('../../src/utils/jwt');
const cashSessionsService = require('../../src/modules/cashSessions/cashSessions.service');

setupTestSuite();

let admin;
const auth = (user = admin) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

/**
 * Inserta un cobro APROBADO directo en la base, con la jornada controlada por
 * legacy_register_date (o por la caja, si se pasa cash_session_id).
 */
const insertPayment = async ({
  installment_id,
  amount,
  date = null,
  approved_at = null,
  generation_type = 'COLLECTION',
  parent_payment_id = null,
  is_reversal = false,
  reversed_by_payment_id = null,
  cash_session_id = null,
}) => {
  const r = await pool.query(
    `INSERT INTO payments
       (installment_id, collector_id, amount_received, amount_cash, amount_transfer,
        payment_method, status, approved_by, approved_at, generation_type,
        parent_payment_id, is_reversal, reversed_by_payment_id, legacy_register_date,
        cash_session_id)
     VALUES ($1, $2, $3, $3, 0, 'CASH', 'APPROVED', $2,
             COALESCE($4::timestamptz, ($5::date + TIME '12:00')::timestamptz),
             $6, $7, $8, $9, $5::date, $10)
     RETURNING id`,
    [
      installment_id,
      admin.id,
      amount,
      approved_at,
      date,
      generation_type,
      parent_payment_id,
      is_reversal,
      reversed_by_payment_id,
      cash_session_id,
    ],
  );
  return r.rows[0].id;
};

/** Crea un préstamo con sus cuotas. */
const loan = async ({ total, approvedAt, status = 'ACTIVE', installments }) => {
  const credit = await createCreditFixture({
    type: 'LOAN',
    total_amount: total,
    installments_count: installments.length,
    status,
    approved_at: approvedAt,
  });
  const rows = [];
  for (const [i, inst] of installments.entries()) {
    rows.push(
      await createInstallmentFixture({
        credit_id: credit.id,
        installment_number: i + 1,
        ...inst,
      }),
    );
  }
  return { credit, inst: rows };
};

const MARCH = { date_from: '2026-03-01', date_to: '2026-03-31' };

const get = (params, user = admin) =>
  request(app).get('/api/reports/loans-profitability').query(params).set(auth(user));

/**
 * Escenario de marzo 2026:
 *  A: P 1000, T 1250 (r 0,8). Cuota 1 con mora 50, cobrada completa (675) el 10/3;
 *     cuota 2 cobrada en parte (300) el 20/3.
 *  B: P 2000, T 2400, una cuota. Renovación de 400 el 15/3; un cobro de 1200 el
 *     16/3 revertido el 17/3.
 *  C: P 1000, T 1250. Cobro de 1000 el 12/3 sobre la cuota 1 (625) con excedente
 *     de 375 a la cuota 2 (hija ADVANCE_DISTRIBUTION, sin fecha propia).
 *  D: P 500 aprobado en febrero, SETTLED, cobrado en abril (fuera del rango).
 *  E: refinanciación de D aprobada en marzo (no es plata que sale), con mora.
 *  F: P 1000 de enero, castigado el 25/3 con la mitad del capital recuperado.
 *  Una venta (SALE) con un cobro en marzo y un préstamo pendiente de aprobar:
 *  no cuentan.
 */
const seedMarch = async () => {
  const A = await loan({
    total: 1000,
    approvedAt: '2026-03-01T12:00:00-03:00',
    installments: [
      {
        original_amount: 625,
        penalty_amount: 50,
        amount_paid: 675,
        status: 'PAID',
        due_date: daysAgo(40),
      },
      { original_amount: 625, amount_paid: 300, status: 'PARTIAL', due_date: daysAgo(10) },
    ],
  });
  await insertPayment({ installment_id: A.inst[0].id, amount: 675, date: '2026-03-10' });
  await insertPayment({ installment_id: A.inst[1].id, amount: 300, date: '2026-03-20' });

  const B = await loan({
    total: 2000,
    approvedAt: '2026-03-05T12:00:00-03:00',
    installments: [{ original_amount: 2400, due_date: daysFromNow(5) }],
  });
  await insertPayment({
    installment_id: B.inst[0].id,
    amount: 400,
    date: '2026-03-15',
    generation_type: 'RENEWAL',
  });
  const bPay = await insertPayment({
    installment_id: B.inst[0].id,
    amount: 1200,
    date: '2026-03-16',
  });
  await insertPayment({
    installment_id: B.inst[0].id,
    amount: 1200,
    date: '2026-03-17',
    is_reversal: true,
    reversed_by_payment_id: bPay,
  });

  const C = await loan({
    total: 1000,
    approvedAt: '2026-03-08T12:00:00-03:00',
    installments: [
      { original_amount: 625, amount_paid: 625, status: 'PAID', due_date: daysAgo(100) },
      { original_amount: 625, amount_paid: 375, status: 'PARTIAL', due_date: daysAgo(70) },
    ],
  });
  const cParent = await insertPayment({
    installment_id: C.inst[0].id,
    amount: 1000,
    date: '2026-03-12',
  });
  // La hija no tiene jornada propia: toma la del padre aunque se haya aprobado otro día.
  await insertPayment({
    installment_id: C.inst[1].id,
    amount: 375,
    approved_at: '2026-04-30T12:00:00-03:00',
    generation_type: 'ADVANCE_DISTRIBUTION',
    parent_payment_id: cParent,
  });

  const D = await loan({
    total: 500,
    approvedAt: '2026-02-20T12:00:00-03:00',
    status: 'SETTLED',
    installments: [
      { original_amount: 600, amount_paid: 600, status: 'PAID', due_date: daysAgo(200) },
    ],
  });
  await insertPayment({ installment_id: D.inst[0].id, amount: 600, date: '2026-04-02' });

  const E = await loan({
    total: 300,
    approvedAt: '2026-03-09T12:00:00-03:00',
    installments: [
      { original_amount: 360, penalty_amount: 40, status: 'OVERDUE', due_date: daysAgo(45) },
    ],
  });
  await pool.query(`UPDATE credits SET refinanced_from_credit_id = $1 WHERE id = $2`, [
    D.credit.id,
    E.credit.id,
  ]);

  const F = await loan({
    total: 1000,
    approvedAt: '2026-01-10T12:00:00-03:00',
    status: 'WRITTEN_OFF',
    installments: [
      { original_amount: 625, amount_paid: 625, status: 'PAID', due_date: daysAgo(300) },
      { original_amount: 625, status: 'WRITTEN_OFF', due_date: daysAgo(290) },
    ],
  });
  await pool.query(
    `INSERT INTO credit_write_offs (credit_id, written_off_balance, reason, executed_by, executed_at)
     VALUES ($1, 625, 'incobrable', $2, '2026-03-25T12:00:00-03:00')`,
    [F.credit.id, admin.id],
  );

  // Una venta y un préstamo sin aprobar: fuera del reporte.
  const sale = await createCreditFixture({
    type: 'SALE',
    total_amount: 5000,
    approved_at: '2026-03-02T12:00:00-03:00',
  });
  const saleInst = await createInstallmentFixture({
    credit_id: sale.id,
    original_amount: 1000,
    amount_paid: 1000,
    status: 'PAID',
  });
  await insertPayment({ installment_id: saleInst.id, amount: 1000, date: '2026-03-03' });
  await createCreditFixture({
    type: 'LOAN',
    total_amount: 9000,
    status: 'PENDING_APPROVAL',
    approved_at: null,
  });

  return { A, B, C, D, E, F };
};

beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
});

describe('GET /api/reports/loans-profitability — período', () => {
  it('reparte lo cobrado en capital e interés por prorrateo, con la mora y las renovaciones aparte', async () => {
    await seedMarch();

    const res = await get({ ...MARCH, group_by: 'month' });

    expect(res.status).toBe(200);
    const { period } = res.body.data;
    // A: 625 → 500 + 125, mora 50; 300 → 240 + 60.
    // C: 625 → 500 + 125 (padre); 375 → 300 + 75 (hija). B: el cobro revertido no suma.
    expect(period.collected).toEqual({
      capital: 1540,
      interest: 385,
      penalty: 50,
      renewals: 400,
      total: 2375,
    });
    expect(period.profit).toEqual({ interest: 385, penalty: 50, renewals: 400, total: 835 });
  });

  it('cuenta lo prestado en el período: sin refinanciaciones, ventas ni préstamos sin aprobar', async () => {
    await seedMarch();

    const { period } = (await get(MARCH)).body.data;

    // A, B y C. E es una refinanciación (no sale plata) y D se aprobó en febrero.
    expect(period.disbursed).toEqual({ count: 3, amount: 4000, expected_interest: 900 });
  });

  it('informa los castigos del período con el capital que se perdió', async () => {
    await seedMarch();

    const { period } = (await get(MARCH)).body.data;

    // F: cobró 625 de 1250 → recuperó 500 de capital, perdió 500.
    expect(period.write_offs).toEqual({ count: 1, balance: 625, capital_lost: 500 });
  });

  it('agrupa la serie por día, semana, mes y año', async () => {
    await seedMarch();

    const byDay = (await get({ ...MARCH, group_by: 'day' })).body.data.series;
    const day = (d) => byDay.find((r) => r.period_start === d);
    expect(day('2026-03-01')).toMatchObject({ disbursed_count: 1, disbursed: 1000, capital: 0 });
    expect(day('2026-03-10')).toMatchObject({ capital: 500, interest: 125, penalty: 50 });
    // La hija del excedente toma la jornada del padre (12/3), no su aprobación (30/4).
    expect(day('2026-03-12')).toMatchObject({ capital: 800, interest: 200 });
    // Un cobro y su reversión: suma un día y resta el siguiente.
    expect(day('2026-03-16')).toMatchObject({ capital: 1000, interest: 200 });
    expect(day('2026-03-17')).toMatchObject({ capital: -1000, interest: -200 });
    expect(byDay.map((r) => r.period_start)).toEqual([...byDay.map((r) => r.period_start)].sort());

    const byWeek = (await get({ ...MARCH, group_by: 'week' })).body.data.series;
    // Semana que arranca el lunes 9/3: A del 10, C del 12 y la renovación del 15.
    expect(byWeek.find((r) => r.period_start === '2026-03-09')).toMatchObject({
      capital: 1300,
      interest: 325,
      penalty: 50,
      renewals: 400,
    });

    const byMonth = (await get({ ...MARCH, group_by: 'month' })).body.data.series;
    expect(byMonth).toEqual([
      {
        period_start: '2026-03-01',
        disbursed_count: 3,
        disbursed: 4000,
        capital: 1540,
        interest: 385,
        penalty: 50,
        renewals: 400,
      },
    ]);

    const byYear = (await get({ ...MARCH, group_by: 'year' })).body.data.series;
    expect(byYear).toHaveLength(1);
    expect(byYear[0]).toMatchObject({ period_start: '2026-01-01', capital: 1540 });
  });

  it('sin group_by agrupa por mes', async () => {
    await seedMarch();
    const res = await get(MARCH);
    expect(res.body.data.group_by).toBe('month');
    expect(res.body.data.series).toHaveLength(1);
  });

  it('un cobro fuera del rango no cuenta', async () => {
    await seedMarch();
    const { period } = (await get({ date_from: '2026-04-01', date_to: '2026-04-30' })).body.data;
    // Solo D (P 500, T 600): 600 → 500 + 100.
    expect(period.collected).toEqual({
      capital: 500,
      interest: 100,
      penalty: 0,
      renewals: 0,
      total: 600,
    });
  });

  it('usa la jornada de la caja del cobro antes que su fecha de aprobación', async () => {
    const session = await cashSessionsService.open(
      { opening_amount: 0 },
      { id: admin.id, role: admin.role },
    );
    const L = await loan({
      total: 1000,
      approvedAt: '2026-03-01T12:00:00-03:00',
      installments: [{ original_amount: 1250 }],
    });
    await insertPayment({
      installment_id: L.inst[0].id,
      amount: 500,
      approved_at: '2020-01-01T12:00:00-03:00',
      cash_session_id: session.id,
    });

    const { period } = (await get({ date_from: today(), date_to: today() })).body.data;
    expect(period.collected).toMatchObject({ capital: 400, interest: 100 });
  });
});

describe('GET /api/reports/loans-profitability — reversiones', () => {
  it('la reversión de una cuota hija toma la jornada de la reversión del padre', async () => {
    const L = await loan({
      total: 1000,
      approvedAt: '2026-05-01T12:00:00-03:00',
      installments: [{ original_amount: 625 }, { original_amount: 625 }],
    });
    const parent = await insertPayment({
      installment_id: L.inst[0].id,
      amount: 1000,
      date: '2026-05-10',
    });
    const child = await insertPayment({
      installment_id: L.inst[1].id,
      amount: 375,
      approved_at: '2026-05-10T12:00:00-03:00',
      generation_type: 'ADVANCE_DISTRIBUTION',
      parent_payment_id: parent,
    });
    // La reversión se hace en la jornada del 20/5; la de la hija no tiene caja y
    // se aprobó pasada la medianoche.
    await insertPayment({
      installment_id: L.inst[0].id,
      amount: 1000,
      date: '2026-05-20',
      is_reversal: true,
      reversed_by_payment_id: parent,
    });
    await insertPayment({
      installment_id: L.inst[1].id,
      amount: 375,
      approved_at: '2026-05-21T00:30:00-03:00',
      is_reversal: true,
      reversed_by_payment_id: child,
    });

    const { series, period } = (
      await get({ date_from: '2026-05-01', date_to: '2026-05-31', group_by: 'day' })
    ).body.data;

    expect(series.find((r) => r.period_start === '2026-05-20')).toMatchObject({
      capital: -800,
      interest: -200,
    });
    expect(series.find((r) => r.period_start === '2026-05-21')).toBeUndefined();
    expect(period.collected).toMatchObject({ capital: 0, interest: 0, total: 0 });
  });

  it('una reversión cuyo cobro original no está aprobado no vuelve a contar lo cobrado', async () => {
    const L = await loan({
      total: 1000,
      approvedAt: '2026-05-01T12:00:00-03:00',
      installments: [{ original_amount: 1250 }],
    });
    await insertPayment({ installment_id: L.inst[0].id, amount: 500, date: '2026-05-10' });
    const pending = await createPendingPaymentFixture({
      installment_id: L.inst[0].id,
      amount_received: 300,
    });
    await insertPayment({
      installment_id: L.inst[0].id,
      amount: 300,
      date: '2026-05-11',
      is_reversal: true,
      reversed_by_payment_id: pending.id,
    });

    const { period } = (await get({ date_from: '2026-05-01', date_to: '2026-05-31' })).body.data;

    // Solo el cobro de 500: 400 de capital y 100 de interés, una sola vez.
    expect(period.collected).toMatchObject({ capital: 400, interest: 100, penalty: 0, total: 500 });
  });
});

describe('GET /api/reports/loans-profitability — cartera actual', () => {
  it('calcula lo que está en la calle y la ganancia de los préstamos activos', async () => {
    await seedMarch();

    const { portfolio } = (await get(MARCH)).body.data;

    // Activos: A, B, C y E (D está saldado y F castigado).
    expect(portfolio).toMatchObject({
      active_loans: 4,
      capital_lent: 4300,
      capital_recovered: 1540,
      capital_outstanding: 2760,
      interest_expected: 960,
      interest_collected: 385,
      interest_pending: 575,
      penalty_pending: 40,
      // A cuota 2 (325) + C cuota 2 (250) + E (400).
      overdue_pending: 975,
      // B vence en 5 días.
      upcoming_30_days: 2400,
    });
  });

  it('clasifica el capital en la calle por días de atraso', async () => {
    await seedMarch();

    const { aging } = (await get(MARCH)).body.data.portfolio;

    expect(aging).toEqual([
      { bucket: 'CURRENT', loans: 1, capital: 2000 },
      { bucket: '1_30', loans: 1, capital: 260 },
      { bucket: '31_60', loans: 1, capital: 300 },
      { bucket: '61_90', loans: 1, capital: 200 },
      { bucket: '90_PLUS', loans: 0, capital: 0 },
    ]);
  });

  it('sin préstamos devuelve todo en cero', async () => {
    const { data } = (await get(MARCH)).body;
    expect(data.period.collected.total).toBe(0);
    expect(data.portfolio.capital_outstanding).toBe(0);
    expect(data.portfolio.aging).toHaveLength(5);
    expect(data.series).toEqual([]);
  });
});

describe('GET /api/reports/loans-profitability — validación y permisos', () => {
  it('sin fechas → 400', async () => {
    const res = await get({});
    expect(res.status).toBe(400);
  });

  it('group_by inválido → 400', async () => {
    const res = await get({ ...MARCH, group_by: 'hour' });
    expect(res.status).toBe(400);
  });

  it('date_from posterior a date_to → 400', async () => {
    const res = await get({ date_from: '2026-03-31', date_to: '2026-03-01' });
    expect(res.status).toBe(400);
  });

  it('solo ADMIN', async () => {
    const seller = await createUserFixture({ role: 'SELLER' });
    const res = await get(MARCH, seller);
    expect(res.status).toBe(403);
  });
});
