// Guarda de seguridad para los tests de integración.
// Los tests truncan tablas (TRUNCATE ... CASCADE): si apuntaran a una base real
// borrarían usuarios, créditos y pagos. Esta guarda se ejecuta ANTES de crear
// cualquier pool o conexión, y no depende de que exista .env.test.

const path = require('path');

const TEST_DB_SUFFIX = '_test';

/**
 * Lanza un error si el entorno no apunta a una base de datos de test.
 * Exige NODE_ENV=test y que DB_NAME termine en "_test".
 * @param {Object} env - variables de entorno a validar (default: process.env)
 */
const assertTestDatabase = (env = process.env) => {
  if (env.NODE_ENV !== 'test') {
    throw new Error(
      `[integration] Abortado: NODE_ENV debe ser "test" (actual: "${env.NODE_ENV ?? ''}"). ` +
        `¿Falta .env.test?`,
    );
  }
  const dbName = env.DB_NAME;
  if (!dbName) {
    throw new Error('[integration] Abortado: DB_NAME no está definido.');
  }
  if (!dbName.endsWith(TEST_DB_SUFFIX)) {
    throw new Error(
      `[integration] Abortado: DB_NAME "${dbName}" no es una base de test ` +
        `(debe terminar en "${TEST_DB_SUFFIX}"). No se ejecutó ninguna query.`,
    );
  }
};

const WORKER_DB_PATTERN = /_w\d+_test$/;

/**
 * Nombre de la DB clonada para un worker de jest. Conserva el sufijo "_test"
 * para que la guarda siga aplicando: gestion_creditos_test → gestion_creditos_w3_test.
 * @param {string} baseName - DB_NAME base (la que tiene las migraciones)
 * @param {string|number} workerId - JEST_WORKER_ID (1..maxWorkers)
 * @returns {string}
 */
const workerDbName = (baseName, workerId) =>
  `${baseName.slice(0, -TEST_DB_SUFFIX.length)}_w${workerId}${TEST_DB_SUFFIX}`;

/**
 * Carga .env.test (sin pisar variables ya definidas, para que los scripts
 * :local puedan fijar host/puerto) y valida que la base sea de test.
 */
const loadTestEnv = () => {
  require('dotenv').config({ path: path.join(__dirname, '../../../.env.test') });
  assertTestDatabase();
  // Dentro de un worker de jest, cada worker usa su propia DB (clonada en
  // globalSetup) para que los workers no compartan estado. globalSetup marca
  // INTEGRATION_WORKER_DBS cuando ya clonó esas bases.
  const workerId = process.env.JEST_WORKER_ID;
  if (
    process.env.INTEGRATION_WORKER_DBS === '1' &&
    workerId &&
    !WORKER_DB_PATTERN.test(process.env.DB_NAME)
  ) {
    process.env.DB_NAME = workerDbName(process.env.DB_NAME, workerId);
  }
};

module.exports = { assertTestDatabase, loadTestEnv, workerDbName };
