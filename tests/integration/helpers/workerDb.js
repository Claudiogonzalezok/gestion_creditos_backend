// setupFiles de jest: corre antes de cargar cada test file.
// Fija DB_NAME a la DB propia del worker ANTES de que cualquier require
// (p. ej. src/app → src/config/db) cree el pool con la base compartida.

const { loadTestEnv } = require('./testDbGuard');

loadTestEnv();
