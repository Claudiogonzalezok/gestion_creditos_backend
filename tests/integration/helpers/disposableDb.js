// Bases descartables para tests que arman la suya (migraciones sobre datos previos).
//
// pool.end() resuelve apenas PIDE cerrar los clientes, no cuando cerraron: un
// DROP DATABASE inmediato se cruzaba con esos backends y cortarlos dejaba un
// error 57P01 sin listener (#162). Por eso se siguen los clientes vivos.

const { Pool } = require('pg');
const { assertTestDatabase } = require('./testDbGuard');

/** Clientes vivos de cada pool creado con connect. */
const liveClients = new WeakMap();

/**
 * Pool a una base del servidor de test, con seguimiento de sus clientes.
 * @param {string} database
 * @returns {Pool}
 */
const connect = (database) => {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT, 10),
    database,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    options: '-c TimeZone=America/Argentina/Buenos_Aires',
  });
  const live = new Set();
  liveClients.set(pool, live);
  pool.on('connect', (client) => live.add(client));
  // pg-pool emite 'remove' recién cuando el socket del cliente cerró.
  pool.on('remove', (client) => live.delete(client));
  return pool;
};

/**
 * Cierra el pool y espera a que todos sus clientes hayan cerrado.
 * @param {Pool} pool - creado con connect
 */
const closePool = async (pool) => {
  const live = liveClients.get(pool);
  const closed = new Promise((resolve) => {
    const check = () => {
      if (live.size === 0) resolve();
    };
    pool.on('remove', check);
    check();
  });
  await pool.end();
  await closed;
};

/**
 * Borra una base descartable. Sin WITH (FORCE) a propósito: Postgres espera
 * hasta 5 s a los backends que están saliendo y, si quedó una conexión abierta
 * de verdad, el DROP falla y la muestra en vez de cortarla.
 * @param {Pool} server - pool a la base "postgres"
 * @param {string} name - debe terminar en "_test"
 */
const dropDatabase = async (server, name) => {
  assertTestDatabase({ ...process.env, DB_NAME: name });
  await server.query(`DROP DATABASE IF EXISTS "${name}"`);
};

module.exports = { connect, closePool, dropDatabase };
