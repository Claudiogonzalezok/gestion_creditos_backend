// ══════════════════════════════════════════════════════════════════════════════
// Job diario: resumen de notificaciones DAILY (#138).
// Vacía notification_digest_queue y entrega una notificación por usuario y tipo:
// un solo encolado se entrega tal cual (con su entidad para el deep-link);
// varios, como resumen con la cantidad y los primeros mensajes.
//
// Garantías:
//   · Atómico: sacar de la cola y crear las notificaciones ocurre en una sola
//     transacción. Si algo falla, la cola queda intacta para la próxima corrida.
//   · Una sola entrega: DELETE ... RETURNING bloquea las filas, así que una
//     corrida concurrente no las vuelve a tomar.
//   · Un tipo deshabilitado al momento del vaciado descarta lo encolado.
// ══════════════════════════════════════════════════════════════════════════════

const cron = require('node-cron');
const { withTransaction } = require('../utils/transaction');
const { runWithLogging, ts } = require('../utils/cronLogger');
const queries = require('../modules/notifications/notifications.queries');

/** Mensajes que se listan en un resumen; el resto se cuenta como "y N más". */
const DIGEST_PREVIEW_SIZE = 5;

const TYPE_LABELS = {
  MORA: 'mora',
  INSTALLMENT_DUE: 'cuotas por vencer',
  NEW_CUSTOMER: 'clientes nuevos',
};

/**
 * Arma la notificación de un grupo (usuario, tipo).
 * @param {object[]} items - filas encoladas del grupo, en orden de llegada.
 * @returns {object} datos para insertNotificationWithClient.
 */
const buildDigest = (items) => {
  const [first] = items;
  if (items.length === 1) {
    return {
      userId: first.user_id,
      type: first.type,
      title: first.title,
      message: first.message,
      entityType: first.entity_type,
      entityId: first.entity_id,
    };
  }
  const preview = items.slice(0, DIGEST_PREVIEW_SIZE).map((i) => `• ${i.message}`);
  const rest = items.length - preview.length;
  if (rest > 0) preview.push(`y ${rest} más.`);
  return {
    userId: first.user_id,
    type: first.type,
    title: `Resumen diario: ${items.length} notificaciones de ${TYPE_LABELS[first.type] || first.type}`,
    message: preview.join('\n'),
    entityType: null,
    entityId: null,
  };
};

/**
 * Vacía la cola y entrega los resúmenes. Lanza si falla (la cola no cambia).
 * @param {{now?: Date|null}} [options] - corte; por defecto, la hora de la base al vaciar.
 * @returns {Promise<{affected_rows: number, metadata: {queued: number, discarded: number}}>}
 */
const flushDailyDigest = async ({ now = null } = {}) =>
  withTransaction(async (client) => {
    const rows = await queries.takeDigestQueueWithClient(client, now);
    if (rows.length === 0) {
      return { affected_rows: 0, metadata: { queued: 0, discarded: 0 } };
    }

    const prefs = await client.query(`SELECT type, enabled FROM notification_preferences`);
    const enabledByType = new Map(prefs.rows.map((p) => [p.type, p.enabled]));

    const groups = new Map();
    let discarded = 0;
    for (const row of rows) {
      // Sin fila de preferencia → habilitado (mismo default que notify()).
      if (enabledByType.get(row.type) === false) {
        discarded++;
        continue;
      }
      const key = `${row.user_id}|${row.type}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    for (const items of groups.values()) {
      await queries.insertNotificationWithClient(client, buildDigest(items));
    }

    return { affected_rows: groups.size, metadata: { queued: rows.length, discarded } };
  });

/** Corrida programada: con registro en cron_execution_log y advisory lock. */
const runDailyDigest = () =>
  runWithLogging('notificationDigest', async () => {
    const result = await flushDailyDigest();
    console.log(
      `[${ts()}] [JOB notificationDigest] ${result.affected_rows} resumen(es) de ${result.metadata.queued} encolada(s).`,
    );
    return result;
  });

const start = () => {
  // Todos los días a las 08:00, antes del arranque de la jornada.
  cron.schedule('0 8 * * *', runDailyDigest, {
    timezone: process.env.TZ || 'America/Argentina/Buenos_Aires',
  });
  console.log(`[${ts()}] [JOB notificationDigest] Programado — todos los días a las 08:00.`);
};

module.exports = { start, flushDailyDigest, runDailyDigest, buildDigest, DIGEST_PREVIEW_SIZE };
