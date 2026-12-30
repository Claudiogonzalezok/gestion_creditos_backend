// Integración — #228: la migración 063 sobre datos previos.
//
// Se arma una base descartable con 001-062, se cargan liquidaciones como las
// dejaba el código anterior y recién ahí se aplica la 063.

const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
const { loadTestEnv, assertTestDatabase } = require('./helpers/testDbGuard');

loadTestEnv();
types.setTypeParser(1082, (val) => val);

const MIGRATIONS_DIR = path.join(__dirname, '../../src/config/migrations');
const DB_NAME = `p228_migration_${process.pid}_test`;

const connect = (database) =>
  new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT, 10),
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: '-c TimeZone=America/Argentina/Buenos_Aires',
  });

/** Inserta una liquidación con las columnas que usaba el código anterior. */
const oldInsert = async (db, { userId, weekStart, salary = 0, paidAt }) => {
  const r = await db.query(
    `INSERT INTO commission_liquidations
       (user_id, week_start, week_end, commissions_total, salary_amount,
        total_paid, payment_method, transfer_reference, paid_by, paid_at, cash_session_id)
     VALUES ($1, $2, $2, 100, $3, 100 + $3::numeric, 'CASH', NULL, $1, COALESCE($4, NOW()), NULL)
     RETURNING id`,
    [userId, weekStart, salary, paidAt ?? null],
  );
  return r.rows[0].id;
};

describe('migración 063 sobre datos previos', () => {
  let server;
  let db;
  let userId;
  const ids = {};

  beforeAll(async () => {
    assertTestDatabase({ ...process.env, DB_NAME });
    server = connect('postgres');
    await server.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
    await server.query(`CREATE DATABASE "${DB_NAME}"`);
    db = connect(DB_NAME);

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const apply = (file) => db.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
    const target = files.find((f) => f.startsWith('063_'));
    expect(target).toBeDefined();
    for (const file of files.filter((f) => f < target)) await apply(file);

    userId = (
      await db.query(
        `INSERT INTO users (full_name, dni, password_hash, role)
         VALUES ('Usuario Viejo', '12345678', 'x', 'ADMIN') RETURNING id`,
      )
    ).rows[0].id;
    // Dos sueldos pagados en la misma semana (lunes 2026-06-08), uno en otra
    // semana y una fila sin sueldo. El domingo 23:30 local es lunes en UTC.
    ids.first = await oldInsert(db, {
      userId,
      weekStart: '2026-06-01',
      salary: 1000,
      paidAt: '2026-06-08T10:00:00-03:00',
    });
    ids.repeated = await oldInsert(db, {
      userId,
      weekStart: '2026-06-08',
      salary: 1000,
      paidAt: '2026-06-14T23:30:00-03:00',
    });
    ids.next = await oldInsert(db, {
      userId,
      weekStart: '2026-06-15',
      salary: 1000,
      paidAt: '2026-06-15T09:00:00-03:00',
    });
    ids.commissionsOnly = await oldInsert(db, {
      userId,
      weekStart: '2026-06-22',
      paidAt: '2026-06-22T09:00:00-03:00',
    });

    await apply(target);
  }, 60000);

  afterAll(async () => {
    if (db) await db.end();
    if (server) {
      await server.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
      await server.end();
    }
  });

  const row = async (id) =>
    (await db.query(`SELECT * FROM commission_liquidations WHERE id = $1`, [id])).rows[0];

  it('las filas viejas quedan PAID con su autor, fecha y semana del sueldo', async () => {
    const first = await row(ids.first);
    expect(first).toMatchObject({
      status: 'PAID',
      created_by: userId,
      salary_week_start: '2026-06-08',
    });
    expect(first.created_at).toEqual(first.paid_at);
    expect((await row(ids.repeated)).salary_week_start).toBeNull();
    expect((await row(ids.next)).salary_week_start).toBe('2026-06-15');
    expect((await row(ids.commissionsOnly)).salary_week_start).toBeNull();
  });

  it('el INSERT del código anterior sigue funcionando y queda PAID', async () => {
    const id = await oldInsert(db, { userId, weekStart: '2026-06-22' });
    expect(await row(id)).toMatchObject({ status: 'PAID', salary_week_start: null });
  });

  it('el código anterior no manda la semana del sueldo: la completa la base', async () => {
    const old = { userId, weekStart: '2026-08-03', salary: 1000 };
    // Domingo 23:30 local (lunes en UTC): sigue siendo la semana del lunes 03/08.
    const id = await oldInsert(db, { ...old, paidAt: '2026-08-09T23:30:00-03:00' });
    expect((await row(id)).salary_week_start).toBe('2026-08-03');

    await expect(
      oldInsert(db, { ...old, paidAt: '2026-08-05T10:00:00-03:00' }),
    ).rejects.toMatchObject({ code: '23505', constraint: 'uq_comm_liq_salary_week' });

    const noSalary = await oldInsert(db, { userId, weekStart: '2026-08-03' });
    expect((await row(noSalary)).salary_week_start).toBeNull();
  });

  it('respeta la semana enviada y no completa las PENDING', async () => {
    const insert = async (status, week) =>
      (
        await db.query(
          `INSERT INTO commission_liquidations
             (user_id, week_start, week_end, total_paid, salary_amount, status,
              salary_week_start, paid_by, paid_at, payment_method)
           VALUES ($1, '2026-09-07', '2026-09-12', 10, 10, $2, $3, $1,
                   '2026-09-08T10:00:00-03:00', 'CASH')
           RETURNING salary_week_start`,
          [userId, status, week],
        )
      ).rows[0].salary_week_start;

    expect(await insert('PAID', '2026-10-05')).toBe('2026-10-05');
    expect(await insert('PENDING', null)).toBeNull();
  });

  it('PAID exige datos de pago; PENDING no', async () => {
    const insert = (status) =>
      db.query(
        `INSERT INTO commission_liquidations (user_id, week_start, week_end, total_paid, status)
         VALUES ($1, '2026-07-06', '2026-07-11', 10, $2)`,
        [userId, status],
      );
    await expect(insert('PAID')).rejects.toMatchObject({
      constraint: 'commission_liquidations_paid_data_check',
    });
    await expect(insert('PENDING')).resolves.toBeDefined();
    await expect(insert('PENDING')).resolves.toBeDefined();
    await expect(insert('OTRO')).rejects.toMatchObject({
      constraint: 'commission_liquidations_status_check',
    });
  });

  it('impide un segundo sueldo en la semana y un segundo egreso por liquidación', async () => {
    await expect(
      db.query(
        `UPDATE commission_liquidations SET salary_week_start = '2026-06-08' WHERE id = $1`,
        [ids.repeated],
      ),
    ).rejects.toMatchObject({ constraint: 'uq_comm_liq_salary_week' });

    const egress = () =>
      db.query(
        `INSERT INTO cash_account_movements
           (cash_account_id, movement_type, direction, amount, amount_cash, reference_type,
            reference_id, created_by)
         SELECT id, 'SALARY_PAYMENT', 'OUT', 10, 10, 'COMMISSION_LIQUIDATION', $1, $2
           FROM cash_accounts LIMIT 1`,
        [ids.first, userId],
      );
    await egress();
    await expect(egress()).rejects.toMatchObject({ constraint: 'uq_cam_commission_liquidation' });
  });
});
