// Integración — #228: las migraciones 063 y 066 sobre datos previos.
//
// Se arma una base descartable con 001-062, se cargan liquidaciones como las
// dejaba el código anterior y recién ahí se aplica la 063.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { types } = require('pg');
const { loadTestEnv, assertTestDatabase } = require('./helpers/testDbGuard');
const { connect, closePool, dropDatabase } = require('./helpers/disposableDb');

loadTestEnv();
types.setTypeParser(1082, (val) => val);

const MIGRATIONS_DIR = path.join(__dirname, '../../src/config/migrations');
const DB_NAME = `p228_migration_${process.pid}_test`;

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

const migrationFiles = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const target = migrationFiles.find((f) => f.startsWith('063_'));
const readMigration = (file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');

/** Base descartable con las anteriores a `until` aplicadas (y registradas) y un usuario. */
const buildOldDatabase = async (server, name, until = target) => {
  assertTestDatabase({ ...process.env, DB_NAME: name });
  await dropDatabase(server, name);
  await server.query(`CREATE DATABASE "${name}"`);
  const db = connect(name);
  await db.query(
    'CREATE TABLE _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())',
  );
  for (const file of migrationFiles.filter((f) => f < until)) {
    await db.query(readMigration(file));
    await db.query('INSERT INTO _migrations (filename) VALUES ($1)', [file]);
  }
  const userId = (
    await db.query(
      `INSERT INTO users (full_name, dni, password_hash, role)
       VALUES ('Usuario Viejo', '12345678', 'x', 'ADMIN') RETURNING id`,
    )
  ).rows[0].id;
  return { db, userId };
};

/** Cierra la base descartable, la borra y cierra el pool del servidor. */
const removeDatabase = async (server, db, name) => {
  try {
    // db queda sin definir si beforeAll falló a mitad: si quedó algo abierto, el DROP lo avisa.
    if (db) await closePool(db);
    await dropDatabase(server, name);
  } finally {
    await closePool(server);
  }
};

describe('migración 063 con sueldos repetidos', () => {
  const name = `p228_repeated_${process.pid}_test`;
  let server;
  let db;
  let repeated;

  beforeAll(async () => {
    server = connect('postgres');
    const old = await buildOldDatabase(server, name);
    db = old.db;
    const insert = (weekStart, paidAt) =>
      oldInsert(db, { userId: old.userId, weekStart, salary: 1000, paidAt });
    repeated = [
      await insert('2026-06-01', '2026-06-08T10:00:00-03:00'),
      // Domingo 23:30 local (lunes en UTC): misma semana.
      await insert('2026-06-08', '2026-06-14T23:30:00-03:00'),
    ];
  }, 60000);

  afterAll(() => removeDatabase(server, db, name));

  it('el migrador termina con error, informa los ids y no aplica nada', async () => {
    const schema = async () =>
      (
        await db.query(
          `SELECT table_name, column_name, is_nullable, column_default
             FROM information_schema.columns WHERE table_schema = 'public'
            ORDER BY 1, 2`,
        )
      ).rows;
    const data = async () =>
      (await db.query('SELECT * FROM commission_liquidations ORDER BY id')).rows;
    const before = { schema: await schema(), data: await data() };

    // Se corre desde una carpeta vacía para que no lea ningún .env.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p228-'));
    const run = spawnSync(
      process.execPath,
      [path.join(__dirname, '../../src/scripts/migration.run.js')],
      { cwd, env: { ...process.env, DB_NAME: name }, encoding: 'utf8', timeout: 30000 },
    );
    fs.rmSync(cwd, { recursive: true, force: true });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('sueldos repetidos');
    for (const id of repeated) expect(run.stderr).toContain(id);
    expect(run.stderr).not.toContain('Usuario Viejo');
    expect({ schema: await schema(), data: await data() }).toEqual(before);
    const applied = await db.query('SELECT 1 FROM _migrations WHERE filename = $1', [target]);
    expect(applied.rows).toEqual([]);
  }, 60000);
});

describe('migración 063 sobre datos previos', () => {
  let server;
  let db;
  let userId;
  const ids = {};

  beforeAll(async () => {
    server = connect('postgres');
    ({ db, userId } = await buildOldDatabase(server, DB_NAME));
    // Un sueldo por semana y una fila sin sueldo. El domingo 23:30 local es
    // lunes en UTC: la semana se calcula en hora de Argentina.
    ids.first = await oldInsert(db, {
      userId,
      weekStart: '2026-06-01',
      salary: 1000,
      paidAt: '2026-06-14T23:30:00-03:00',
    });
    ids.next = await oldInsert(db, {
      userId,
      weekStart: '2026-06-15',
      salary: 1000,
      paidAt: '2026-06-15T00:30:00-03:00',
    });
    ids.commissionsOnly = await oldInsert(db, {
      userId,
      weekStart: '2026-06-22',
      paidAt: '2026-06-15T09:00:00-03:00',
    });

    await db.query(readMigration(target));
  }, 60000);

  afterAll(() => removeDatabase(server, db, DB_NAME));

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

  it('respeta la semana enviada y exige semana a las que tienen sueldo', async () => {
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
    expect(await insert('CANCELLED', '2026-10-05')).toBe('2026-10-05');
    // Con sueldo la semana es obligatoria: un NULL escaparía del índice.
    await expect(insert('PENDING', null)).rejects.toMatchObject({
      constraint: 'commission_liquidations_salary_week_check',
    });
    // Una PENDING reserva la semana.
    expect(await insert('PENDING', '2026-10-12')).toBe('2026-10-12');
    await expect(insert('PENDING', '2026-10-12')).rejects.toMatchObject({
      constraint: 'uq_comm_liq_salary_week',
    });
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
        [ids.next],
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

describe('migración 066 sobre datos previos', () => {
  const name = `p228_drop_trigger_${process.pid}_test`;
  const drop = migrationFiles.find((f) => f.startsWith('066_'));
  let server;
  let db;
  let userId;

  beforeAll(async () => {
    server = connect('postgres');
    ({ db, userId } = await buildOldDatabase(server, name, drop));
    // El trigger de la 063 todavía está: completa la semana del sueldo.
    await oldInsert(db, { userId, weekStart: '2026-06-01', salary: 1000 });
    await oldInsert(db, { userId, weekStart: '2026-06-08' });
  }, 60000);

  afterAll(() => removeDatabase(server, db, name));

  it('no toca las liquidaciones existentes', async () => {
    const data = async () =>
      (await db.query('SELECT * FROM commission_liquidations ORDER BY id')).rows;
    const before = await data();

    await db.query(readMigration(drop));

    expect(before).toHaveLength(2);
    expect(await data()).toEqual(before);
  });
});
