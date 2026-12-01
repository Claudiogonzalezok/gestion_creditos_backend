// Global setup ejecutado UNA SOLA VEZ antes de toda la suite de integration.
//   1. Carga .env.test (lo dejamos disponible para el resto del proceso).
//   2. Verifica que la DB de test responde.
//   3. Aplica todas las migraciones reales (idempotentes vía _migrations).
//   4. Inserta seed mínimo de system_config (necesario para getValue).
//
// No crea fixtures de negocio (customers, credits, etc.) — eso queda a cargo
// de los helpers de fixtures, llamados explícitamente desde cada test.

const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');

const { loadTestEnv, workerDbName } = require('./helpers/testDbGuard');

const MIGRATIONS_DIR = path.join(__dirname, '../../src/config/migrations');

module.exports = async (globalConfig) => {
  console.log('\n[integration:setup] Configurando DB de test...');

  // Aborta antes de crear el pool si la base no es de test.
  loadTestEnv();

  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });

  try {
    // 1. Ping rápido para verificar que la DB de integración esté disponible.
    await pool.query('SELECT 1');
  } catch (err) {
    await pool.end().catch(() => {});
    throw new Error(
      `No se pudo conectar a la DB de test (${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}).\n` +
        `Si usás Docker: npm run test:db:up. Si usás Postgres local: creá una DB descartable y corré npm run test:integration:local.\n` +
        `Detalle: ${err.message}`,
    );
  }

  // 2. Aplicar migraciones (idempotente)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      filename   VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const applied = new Set(
    (await pool.query('SELECT filename FROM _migrations')).rows.map((r) => r.filename),
  );

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  let ran = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(`INSERT INTO _migrations (filename) VALUES ($1)`, [file]);
      await client.query('COMMIT');
      ran++;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      // release(true) descarta el client: puede haber quedado en estado roto.
      client.release(true);
      // Cerrar el pool para no dejar el proceso colgado tras el fallo.
      await pool.end().catch(() => {});
      throw new Error(`Falló migración ${file}: ${err.message}`);
    }
    client.release();
  }
  console.log(`[integration:setup] Migraciones aplicadas: ${ran} nuevas (total ${files.length}).`);

  // 3. Seed mínimo de system_config con los defaults del módulo de configuración
  const { DEFAULT_VALUES } = require('../../src/modules/systemConfig/systemConfig.queries');
  for (const [key, def] of Object.entries(DEFAULT_VALUES)) {
    await pool.query(
      `INSERT INTO system_config (key, value, description)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO NOTHING`,
      [key, def.value, def.description],
    );
  }
  console.log(
    `[integration:setup] Seed system_config: ${Object.keys(DEFAULT_VALUES).length} claves.`,
  );

  // TEMPLATE exige que nadie esté conectado a la base origen.
  await pool.end();

  // 4. Una DB por worker de jest, clonada de la base migrada, para que los
  //    workers corran en paralelo sin compartir estado.
  const workers = Math.max(1, Number(globalConfig?.maxWorkers) || 1);
  const admin = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT),
    database: 'postgres',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  });
  try {
    // Bases descartables que idempotent-setup.test.js deja de corridas
    // anteriores (no las borra al terminar para no cortar conexiones, #162).
    // Acá todavía no hay ningún test conectado.
    const leftovers = await admin.query(
      String.raw`SELECT datname FROM pg_database WHERE datname LIKE 'p27\_setup\_%\_test'`,
    );
    for (const { datname } of leftovers.rows) {
      await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }

    for (let id = 1; id <= workers; id++) {
      const name = workerDbName(process.env.DB_NAME, id);
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${process.env.DB_NAME}"`);
    }
  } finally {
    await admin.end();
  }
  // Los workers heredan process.env del proceso padre: loadTestEnv lo lee.
  process.env.INTEGRATION_WORKER_DBS = '1';
  console.log(`[integration:setup] DBs por worker clonadas: ${workers}.`);
  console.log('[integration:setup] OK.\n');
};
