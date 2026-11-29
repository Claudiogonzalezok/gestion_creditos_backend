// Configuración jest para tests de INTEGRACIÓN (Postgres real).
// Cubre tests/integration/**/*.test.js.
//
// Requiere:
//   · Postgres de test disponible. Puede ser Docker (`npm run test:db:up`) o
//     una DB local descartable (`npm run test:integration:local`).
//   · .env.test o variables DB_* con las credenciales del Postgres de test.
//
// Características:
//   · globalSetup corre todas las migraciones reales contra la DB de test.
//   · globalTeardown cierra el pool global.
//   · Cada test file debe invocar `setupTestSuite()` del helper de db para
//     registrar beforeEach (truncate) y afterAll (close). Patrón explícito,
//     evita depender de opciones de jest que cambian entre versiones.
//   · maxWorkers=4: cada worker usa su propia DB (clonada en globalSetup desde
//     la base migrada), así los test files corren en paralelo sin pisarse.
//   · testTimeout amplio: las operaciones reales de DB son más lentas que mocks.

module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests/integration'],
  testMatch: ['**/*.test.js'],
  globalSetup: '<rootDir>/tests/integration/globalSetup.js',
  globalTeardown: '<rootDir>/tests/integration/globalTeardown.js',
  setupFiles: ['<rootDir>/tests/integration/helpers/workerDb.js'],
  testTimeout: 20000,
  maxWorkers: 4,
  verbose: true,
  // No usamos forceExit: .env.test setea DB_IDLE_TIMEOUT_MS=200, así el pool
  // libera conexiones rápido y jest puede salir limpiamente.
};
