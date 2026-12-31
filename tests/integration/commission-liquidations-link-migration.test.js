// Integración — #228: la migración 064 vincula las comisiones de las
// liquidaciones anteriores a la 063.
//
// Base descartable con 001-062, datos como los dejaba el código anterior, la
// 063, datos del código nuevo y recién ahí el migrador real (que aplica la 064).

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
const RUNNER = path.join(__dirname, '../../src/scripts/migration.run.js');
const migrationFiles = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const states = migrationFiles.find((f) => f.startsWith('063_'));
const readMigration = (file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');

// Consulta previa al deploy (S4): solo lectura, sirve antes y después de la 063.
const PREDEPLOY_SQL = `BEGIN TRANSACTION READ ONLY;
WITH paid AS (
  SELECT cl.id, cl.user_id, cl.paid_at, cl.commissions_total,
         LAG(cl.paid_at) OVER (PARTITION BY cl.user_id ORDER BY cl.paid_at, cl.id) AS prev_paid_at
    FROM commission_liquidations cl
   WHERE COALESCE(to_jsonb(cl) ->> 'status', 'PAID') = 'PAID'
), cms AS (
  SELECT c.user_id, c.amount, c.status, c.created_at,
         to_jsonb(c) ->> 'liquidation_id' AS liquidation_id
    FROM commissions c
), old AS (
  SELECT p.* FROM paid p
   WHERE p.commissions_total > 0
     AND p.id::text NOT IN (SELECT liquidation_id FROM cms WHERE liquidation_id IS NOT NULL)
), checked AS (
  SELECT o.id, COALESCE(SUM(c.amount) = o.commissions_total, FALSE) AS matches
    FROM old o
    LEFT JOIN cms c
      ON c.user_id = o.user_id AND c.status = 'PAID' AND c.liquidation_id IS NULL
     AND c.created_at <= o.paid_at
     AND (o.prev_paid_at IS NULL OR c.created_at > o.prev_paid_at)
   GROUP BY o.id, o.commissions_total
)
SELECT COUNT(*) FILTER (WHERE matches)::int AS se_vincularian,
       COUNT(*) FILTER (WHERE NOT matches)::int AS sin_vincular,
       string_agg(id::text, ', ' ORDER BY id) FILTER (WHERE NOT matches) AS ids_sin_vincular
  FROM checked;
ROLLBACK;
`;

let server;
const opened = [];

beforeAll(() => {
  server = connect('postgres');
});

afterAll(async () => {
  // El fallo de una base no corta el cierre de las demás: se informan todos al final.
  const failures = [];
  try {
    for (const { db, name } of opened) {
      try {
        await closePool(db);
        await dropDatabase(server, name);
      } catch (error) {
        failures.push(`${name}: ${error.message}`);
      }
    }
    if (failures.length) {
      throw new Error(`No se pudieron borrar bases descartables: ${failures.join('; ')}`);
    }
  } finally {
    await closePool(server);
  }
}, 60000);

/** Base descartable con 001-062 aplicadas y registradas. */
const buildOldDatabase = async (suffix) => {
  const name = `p228_link_${suffix}_${process.pid}_test`;
  assertTestDatabase({ ...process.env, DB_NAME: name });
  await dropDatabase(server, name);
  await server.query(`CREATE DATABASE "${name}"`);
  const db = connect(name);
  opened.push({ db, name });
  await db.query(
    'CREATE TABLE _migrations (filename VARCHAR(255) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())',
  );
  for (const file of migrationFiles.filter((f) => f < states)) {
    await db.query(readMigration(file));
    await db.query('INSERT INTO _migrations (filename) VALUES ($1)', [file]);
  }
  return { db, name };
};

const applyStates = async (db) => {
  await db.query(readMigration(states));
  await db.query('INSERT INTO _migrations (filename) VALUES ($1)', [states]);
};

/** Corre el migrador real desde una carpeta vacía para que no lea ningún .env. */
const runMigrator = (name) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p228-'));
  const run = spawnSync(process.execPath, [RUNNER], {
    cwd,
    env: { ...process.env, DB_NAME: name },
    encoding: 'utf8',
    timeout: 60000,
  });
  fs.rmSync(cwd, { recursive: true, force: true });
  return run;
};

const predeploy = async (db) => {
  const results = await db.query(PREDEPLOY_SQL);
  return results.find((r) => r.command === 'SELECT').rows[0];
};

let dni = 20000000;
const createUser = async (db) =>
  (
    await db.query(
      `INSERT INTO users (full_name, dni, password_hash, role)
       VALUES ('Vendedor Reservado', $1, 'x', 'SELLER') RETURNING id`,
      [String(++dni)],
    )
  ).rows[0].id;

const createCredit = async (db) => {
  const customer = await db.query(
    `INSERT INTO customers (full_name, dni, address, phone)
     VALUES ('Cliente', $1, 'Calle 1', '1') RETURNING id`,
    [String(++dni)],
  );
  return (
    await db.query(
      `INSERT INTO credits (customer_id, type, total_amount, installments_count, payment_frequency, status)
       VALUES ($1, 'LOAN', 1000, 1, 'WEEKLY', 'ACTIVE') RETURNING id`,
      [customer.rows[0].id],
    )
  ).rows[0].id;
};

const at = (day, time = '10:00:00') => `2026-${day}T${time}-03:00`;

const commission = async (db, creditId, userId, amount, createdAt, status = 'PAID') =>
  (
    await db.query(
      `INSERT INTO commissions (user_id, credit_id, amount, status, week_start, week_end, created_at)
       VALUES ($1, $2, $3, $4, '2026-06-01', '2026-06-06', $5) RETURNING id`,
      [userId, creditId, amount, status, createdAt],
    )
  ).rows[0].id;

let week = 0;
/** Liquidación como la insertaba el código anterior. */
const oldLiquidation = async (db, userId, commissionsTotal, paidAt, salary = 0) => {
  const monday = new Date(Date.UTC(2020, 0, 6 + 7 * week++)).toISOString().slice(0, 10);
  return (
    await db.query(
      `INSERT INTO commission_liquidations
         (user_id, week_start, week_end, commissions_total, salary_amount, total_paid,
          payment_method, paid_by, paid_at)
       VALUES ($1, $2, $2, $3, $4, $3::numeric + $4::numeric, 'CASH', $1, $5) RETURNING id`,
      [userId, monday, commissionsTotal, salary, paidAt],
    )
  ).rows[0].id;
};

const snapshot = async (db) => ({
  commissions: (await db.query('SELECT * FROM commissions ORDER BY id')).rows,
  liquidations: (await db.query('SELECT * FROM commission_liquidations ORDER BY id')).rows,
});
const linksOf = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.liquidation_id]));

describe('migración 064 sobre datos previos', () => {
  let db;
  let run;
  let before;
  let after;
  let preStates;
  let postStates;
  const liq = {};
  const cm = {};
  let expected;

  beforeAll(async () => {
    let name;
    ({ db, name } = await buildOldDatabase('main'));
    const credit = await createCredit(db);
    const [a, b, c, d] = [
      await createUser(db),
      await createUser(db),
      await createUser(db),
      await createUser(db),
    ];
    const add = async (key, user, amount, createdAt, status) => {
      cm[key] = await commission(db, credit, user, amount, createdAt, status);
    };

    // A y B intercalados. A: primera exacta, segunda no suma, tercera exacta.
    await add('a1', a, '100.10', at('06-01'));
    await add('a2', a, '200.20', at('06-02'));
    await add('b1', b, 500, at('06-02'));
    liq.a1 = await oldLiquidation(db, a, '300.30', at('06-08'));
    await add('a3', a, 70, at('06-09'));
    liq.b1 = await oldLiquidation(db, b, 500, at('06-10'), 1000);
    liq.a2 = await oldLiquidation(db, a, 80, at('06-15'));
    // Creada en el mismo instante que el pago: entra en esa liquidación.
    await add('a4', a, 40, at('06-22'));
    await add('b2', b, 25, at('06-16'));
    liq.a3 = await oldLiquidation(db, a, 40, at('06-22'));
    liq.b2 = await oldLiquidation(db, b, 25, at('06-17'));
    // Creada después del último pago, y una pendiente dentro de una ventana.
    await add('a5', a, 999, at('06-23'));
    await add('a6', a, 33, at('06-03'), 'PENDING');
    // C: solo sueldo y luego una liquidación sin ninguna comisión candidata.
    liq.salaryOnly = await oldLiquidation(db, c, 0, at('06-08'), 1000);
    liq.empty = await oldLiquidation(db, c, 10, at('06-15'), 1000);
    // D: antes de la liquidación solo de sueldo no se cruza de ventana.
    await add('d1', d, 15, at('06-01'));
    liq.d1 = await oldLiquidation(db, d, 0, at('06-02'), 1000);
    liq.d2 = await oldLiquidation(db, d, 15, at('06-03'));

    preStates = await predeploy(db);
    await applyStates(db);

    // Código nuevo, ya con la 063: liquidaciones con sus comisiones.
    const newLiquidation = async (user, status, total, paidAt, salary = 0) =>
      (
        await db.query(
          `INSERT INTO commission_liquidations
             (user_id, week_start, week_end, commissions_total, salary_amount, total_paid,
              status, salary_week_start, payment_method, paid_by, paid_at, created_at)
           VALUES ($1, '2026-07-06', '2026-07-11', $2, $3, $2::numeric + $3::numeric, $4::varchar,
                   CASE WHEN $3::numeric > 0 THEN DATE '2026-07-06' END,
                   CASE WHEN $4::varchar = 'PAID' THEN 'CASH' END,
                   CASE WHEN $4::varchar = 'PAID' THEN $1::uuid END, $5, NOW())
           RETURNING id`,
          [user, total, salary, status, paidAt],
        )
      ).rows[0].id;
    const attach = (liquidationId, key) =>
      db.query('UPDATE commissions SET liquidation_id = $1 WHERE id = $2', [
        liquidationId,
        cm[key],
      ]);

    await add('n1', a, 60, at('07-01'));
    await add('left', a, 11, at('07-01'), 'PENDING');
    liq.newPaid = await newLiquidation(a, 'PAID', 60, at('07-06'));
    await attach(liq.newPaid, 'n1');
    await add('draft', a, 12, at('07-07'), 'PENDING');
    liq.draft = await newLiquidation(a, 'PENDING', 12, null);
    await attach(liq.draft, 'draft');
    liq.newSalary = await newLiquidation(b, 'PAID', 0, at('07-06'), 1000);

    postStates = await predeploy(db);
    before = await snapshot(db);
    run = runMigrator(name);
    after = await snapshot(db);

    expected = {
      [cm.a1]: liq.a1,
      [cm.a2]: liq.a1,
      [cm.a3]: null,
      [cm.a4]: liq.a3,
      [cm.a5]: null,
      [cm.a6]: null,
      [cm.b1]: liq.b1,
      [cm.b2]: liq.b2,
      [cm.d1]: null,
      [cm.n1]: liq.newPaid,
      [cm.left]: null,
      [cm.draft]: liq.draft,
    };
  }, 90000);

  it('vincula solo las ventanas cuya suma es exacta', () => {
    expect(run.status).toBe(0);
    expect(linksOf(after.commissions)).toEqual(expected);
  });

  it('no toca montos, estados ni las liquidaciones', () => {
    const strip = (rows) => rows.map(({ liquidation_id: _ignored, ...rest }) => rest);
    expect(strip(after.commissions)).toEqual(strip(before.commissions));
    expect(after.liquidations).toEqual(before.liquidations);
  });

  it('el migrador informa cuántas vinculó y los ids de las que no', () => {
    const notice = run.stdout.split('\n').find((l) => l.includes('Migración 064'));
    expect(notice).toContain('liquidaciones anteriores vinculadas: 4. Sin vincular: 3.');
    for (const id of [liq.a2, liq.empty, liq.d2]) expect(notice).toContain(id);
    for (const id of [liq.a1, liq.a3, liq.b1, liq.salaryOnly, liq.newPaid]) {
      expect(notice).not.toContain(id);
    }
    expect(run.stdout).not.toContain('Vendedor Reservado');
    expect(notice).not.toContain('300.30');
  });

  it('la consulta previa coincide con la migración, antes y después de la 063', () => {
    const result = {
      se_vincularian: 4,
      sin_vincular: 3,
      ids_sin_vincular: [liq.a2, liq.empty, liq.d2].sort().join(', '),
    };
    expect(preStates).toEqual(result);
    expect(postStates).toEqual(result);
  });

  it('volver a ejecutarla no cambia nada', async () => {
    const file = migrationFiles.find((f) => f.startsWith('064_'));
    await db.query(readMigration(file));
    expect(await snapshot(db)).toEqual(after);
  });
});

describe('migración 064 sin datos viejos y con volumen', () => {
  it('con la base vacía informa cero', async () => {
    const { db, name } = await buildOldDatabase('empty');
    await applyStates(db);
    const run = runMigrator(name);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(
      'liquidaciones anteriores vinculadas: 0. Sin vincular: 0. Ids sin vincular: ninguno',
    );
  }, 90000);

  it('vincula miles de comisiones en pocos segundos', async () => {
    const { db } = await buildOldDatabase('volume');
    const credit = await createCredit(db);
    const user = await createUser(db);
    // 300 ventanas de un día con 100 comisiones de 1 cada una.
    await db.query(
      `INSERT INTO commissions (user_id, credit_id, amount, status, week_start, week_end, created_at)
       SELECT $1, $2, 1, 'PAID', '2026-06-01', '2026-06-06',
              TIMESTAMPTZ '2021-01-01' + (d * INTERVAL '1 day') + (n * INTERVAL '1 second')
         FROM generate_series(0, 299) d, generate_series(1, 100) n`,
      [user, credit],
    );
    await db.query(
      `INSERT INTO commission_liquidations
         (user_id, week_start, week_end, commissions_total, total_paid,
          payment_method, paid_by, paid_at)
       SELECT $1, DATE '2000-01-03' + d * 7, DATE '2000-01-03' + d * 7, 100, 100, 'CASH', $1,
              TIMESTAMPTZ '2021-01-01' + (d * INTERVAL '1 day') + INTERVAL '1 hour'
         FROM generate_series(0, 299) d`,
      [user],
    );
    await applyStates(db);
    const file = migrationFiles.find((f) => f.startsWith('064_'));
    const started = Date.now();
    await db.query(readMigration(file));
    expect(Date.now() - started).toBeLessThan(5000);
    const r = await db.query(
      'SELECT COUNT(*)::int AS n FROM commissions WHERE liquidation_id IS NOT NULL',
    );
    expect(r.rows[0].n).toBe(30000);
  }, 90000);
});

describe('migración 064: qué comisiones y liquidaciones quedan fuera', () => {
  let db;
  let credit;

  const run064 = () => db.query(readMigration(migrationFiles.find((f) => f.startsWith('064_'))));
  const linkOf = async (id) =>
    (await db.query('SELECT liquidation_id FROM commissions WHERE id = $1', [id])).rows[0]
      .liquidation_id;
  const add = (user, amount, createdAt) => commission(db, credit, user, amount, createdAt);

  beforeAll(async () => {
    ({ db } = await buildOldDatabase('excluded'));
    credit = await createCredit(db);
    await applyStates(db);
  }, 60000);

  it('una comisión ya vinculada a otra liquidación conserva su vínculo', async () => {
    const user = await createUser(db);
    const taken = await add(user, 5, at('06-02'));
    const free = await add(user, 20, at('06-03'));
    // El total coincidiría solo si se contara la ya vinculada.
    const old = await oldLiquidation(db, user, 25, at('06-08'));
    const other = await oldLiquidation(db, user, 5, at('06-15'));
    await db.query('UPDATE commissions SET liquidation_id = $1 WHERE id = $2', [other, taken]);

    await run064();

    expect(await linkOf(taken)).toBe(other);
    expect(await linkOf(free)).not.toBe(old);
  });

  it('la creada en el instante del pago anterior es de la anterior', async () => {
    const user = await createUser(db);
    const boundary = await add(user, 10, at('06-08'));
    const next = await add(user, 20, at('06-10'));
    const first = await oldLiquidation(db, user, 10, at('06-08'));
    const second = await oldLiquidation(db, user, 20, at('06-15'));

    await run064();

    expect(await linkOf(boundary)).toBe(first);
    expect(await linkOf(next)).toBe(second);
  });

  it.each(['PENDING', 'CANCELLED'])(
    'una liquidación %s no corta la ventana ni recibe comisiones',
    async (status) => {
      const user = await createUser(db);
      const early = await add(user, 30, at('06-02'));
      const late = await add(user, 40, at('06-10'));
      // Con fecha de pago, que el esquema admite: así solo la excluye su estado.
      const unpaid = await oldLiquidation(db, user, 30, at('06-08'));
      await db.query('UPDATE commission_liquidations SET status = $1 WHERE id = $2', [
        status,
        unpaid,
      ]);
      const paid = await oldLiquidation(db, user, 70, at('06-15'));

      await run064();

      expect(await linkOf(early)).toBe(paid);
      expect(await linkOf(late)).toBe(paid);
    },
  );
});
