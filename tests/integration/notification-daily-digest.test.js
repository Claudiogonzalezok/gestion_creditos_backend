// Integración — frecuencia diaria de notificaciones (#138).
//
// Contrato verificado:
//   · Solo existen INSTANT y DAILY; APPROVAL_REQUEST y CASH_REGISTER son solo
//     INSTANT (400 en la API y CHECK en la base).
//   · Con DAILY, notify() encola en notification_digest_queue y NO crea la
//     notificación.
//   · flushDailyDigest() crea una notificación por (usuario, tipo): un solo
//     encolado se entrega tal cual; varios, como resumen con la cantidad.
//   · El vaciado es atómico, idempotente y seguro ante corridas concurrentes;
//     un tipo deshabilitado al vaciar descarta lo encolado.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));
jest.setTimeout(30000);

const request = require('supertest');
const app = require('../../src/app');
const { pool, setupTestSuite, preserveTable } = require('./helpers/db');
const { createUserFixture } = require('./helpers/fixtures');
const { generateInternalToken } = require('../../src/utils/jwt');
const notificationsService = require('../../src/modules/notifications/notifications.service');
const { flushDailyDigest } = require('../../src/jobs/notificationDigest.job');

preserveTable('notification_preferences');
setupTestSuite();

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

const setFrequency = (type, frequency, enabled = true) =>
  pool.query(`UPDATE notification_preferences SET frequency = $2, enabled = $3 WHERE type = $1`, [
    type,
    frequency,
    enabled,
  ]);

const notificationsOf = async (userId) =>
  (
    await pool.query(
      `SELECT type, title, message, entity_type, entity_id
         FROM notifications WHERE user_id = $1 ORDER BY created_at, title`,
      [userId],
    )
  ).rows;

const queueCount = async () =>
  Number((await pool.query(`SELECT COUNT(*) AS n FROM notification_digest_queue`)).rows[0].n);

const notifyMora = (userIds, n) =>
  notificationsService.notify({
    type: 'MORA',
    title: `Cuota en mora ${n}`,
    message: `La cuota ${n} entró en mora.`,
    targetUserIds: userIds,
    entityType: 'installment',
    entityId: require('crypto').randomUUID(),
  });

let admin;
let otherAdmin;
beforeEach(async () => {
  admin = await createUserFixture({ role: 'ADMIN' });
  otherAdmin = await createUserFixture({ role: 'ADMIN' });
  await setFrequency('MORA', 'DAILY');
  await setFrequency('NEW_CUSTOMER', 'DAILY');
});

describe('valores permitidos de frecuencia', () => {
  it('la API rechaza WEEKLY con 400', async () => {
    const res = await request(app)
      .put('/api/notifications/preferences/MORA')
      .set(auth(admin))
      .send({ frequency: 'WEEKLY' });
    expect(res.status).toBe(400);
    const pref = await pool.query(
      `SELECT frequency FROM notification_preferences WHERE type = 'MORA'`,
    );
    expect(pref.rows[0].frequency).toBe('DAILY');
  });

  it.each(['APPROVAL_REQUEST', 'CASH_REGISTER'])(
    'la API rechaza DAILY para %s (PUT y PATCH) sin tocar la preferencia',
    async (type) => {
      const put = await request(app)
        .put(`/api/notifications/preferences/${type}`)
        .set(auth(admin))
        .send({ frequency: 'DAILY' });
      expect(put.status).toBe(400);

      const patch = await request(app)
        .patch('/api/notifications/preferences')
        .set(auth(admin))
        .send({
          preferences: [
            { type: 'MORA', frequency: 'INSTANT' },
            { type, frequency: 'DAILY' },
          ],
        });
      expect(patch.status).toBe(400);

      const prefs = await pool.query(
        `SELECT type, frequency FROM notification_preferences WHERE type IN ('MORA', $1)`,
        [type],
      );
      const byType = Object.fromEntries(prefs.rows.map((r) => [r.type, r.frequency]));
      expect(byType[type]).toBe('INSTANT');
      expect(byType.MORA).toBe('DAILY');
    },
  );

  it('la API acepta DAILY e INSTANT para los tipos que lo permiten', async () => {
    for (const frequency of ['INSTANT', 'DAILY']) {
      const res = await request(app)
        .put('/api/notifications/preferences/INSTALLMENT_DUE')
        .set(auth(admin))
        .send({ frequency });
      expect(res.status).toBe(200);
      expect(res.body.data.frequency).toBe(frequency);
    }
  });

  it('la base rechaza WEEKLY y DAILY en tipos solo-instantáneos aunque se salteé la API', async () => {
    await expect(setFrequency('MORA', 'WEEKLY')).rejects.toThrow(
      /notification_preferences_frequency_check/,
    );
    await expect(setFrequency('CASH_REGISTER', 'DAILY')).rejects.toThrow(
      /notification_preferences_instant_only_check/,
    );
    await expect(setFrequency('APPROVAL_REQUEST', 'DAILY')).rejects.toThrow(
      /notification_preferences_instant_only_check/,
    );
  });
});

describe('notify() según la frecuencia', () => {
  it('DAILY encola y no crea la notificación', async () => {
    await notifyMora([admin.id, otherAdmin.id], 1);
    expect(await notificationsOf(admin.id)).toEqual([]);
    expect(await notificationsOf(otherAdmin.id)).toEqual([]);
    expect(await queueCount()).toBe(2);
  });

  it('INSTANT crea la notificación al momento y no encola', async () => {
    await setFrequency('MORA', 'INSTANT');
    await notifyMora([admin.id], 1);
    const rows = await notificationsOf(admin.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('Cuota en mora 1');
    expect(await queueCount()).toBe(0);
  });

  it('deshabilitado no crea ni encola', async () => {
    await setFrequency('MORA', 'DAILY', false);
    await notifyMora([admin.id], 1);
    expect(await notificationsOf(admin.id)).toEqual([]);
    expect(await queueCount()).toBe(0);
  });

  it('los tipos solo-instantáneos se entregan al momento', async () => {
    await notificationsService.notify({
      type: 'APPROVAL_REQUEST',
      title: 'Pago pendiente',
      message: 'Hay un pago para aprobar.',
      targetUserIds: [admin.id],
    });
    expect(await notificationsOf(admin.id)).toHaveLength(1);
    expect(await queueCount()).toBe(0);
  });
});

describe('flushDailyDigest()', () => {
  it('un solo encolado se entrega tal cual, con su entidad', async () => {
    await notifyMora([admin.id], 1);
    const queued = (await pool.query(`SELECT entity_id FROM notification_digest_queue`)).rows[0];

    await flushDailyDigest();

    const rows = await notificationsOf(admin.id);
    expect(rows).toEqual([
      {
        type: 'MORA',
        title: 'Cuota en mora 1',
        message: 'La cuota 1 entró en mora.',
        entity_type: 'installment',
        entity_id: queued.entity_id,
      },
    ]);
    expect(await queueCount()).toBe(0);
  });

  it('varios encolados del mismo tipo dan un resumen por usuario con la cantidad', async () => {
    for (let n = 1; n <= 7; n++) await notifyMora([admin.id], n);
    await notifyMora([otherAdmin.id], 99);

    await flushDailyDigest();

    const mine = await notificationsOf(admin.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].type).toBe('MORA');
    expect(mine[0].title).toBe('Resumen diario: 7 notificaciones de mora');
    expect(mine[0].entity_type).toBeNull();
    expect(mine[0].entity_id).toBeNull();
    // Los primeros 5 mensajes, en orden de llegada, y cuántos quedaron afuera.
    for (let n = 1; n <= 5; n++) expect(mine[0].message).toContain(`La cuota ${n} entró en mora.`);
    expect(mine[0].message).not.toContain('La cuota 6 entró en mora.');
    expect(mine[0].message).toContain('y 2 más');

    const theirs = await notificationsOf(otherAdmin.id);
    expect(theirs).toHaveLength(1);
    expect(theirs[0].title).toBe('Cuota en mora 99');

    expect(await queueCount()).toBe(0);
  });

  it('tipos distintos dan notificaciones separadas', async () => {
    await notifyMora([admin.id], 1);
    await notifyMora([admin.id], 2);
    await notificationsService.notify({
      type: 'NEW_CUSTOMER',
      title: 'Cliente nuevo',
      message: 'Se registró un cliente.',
      targetUserIds: [admin.id],
    });

    await flushDailyDigest();

    const types = (await notificationsOf(admin.id)).map((r) => r.type).sort();
    expect(types).toEqual(['MORA', 'NEW_CUSTOMER']);
  });

  it('es idempotente: una segunda corrida no crea nada', async () => {
    await notifyMora([admin.id], 1);
    await notifyMora([admin.id], 2);

    const first = await flushDailyDigest();
    const second = await flushDailyDigest();

    expect(first).toEqual({ affected_rows: 1, metadata: { queued: 2, discarded: 0 } });
    expect(second).toEqual({ affected_rows: 0, metadata: { queued: 0, discarded: 0 } });
    expect(await notificationsOf(admin.id)).toHaveLength(1);
  });

  it('sin nada encolado no crea notificaciones', async () => {
    expect(await flushDailyDigest()).toEqual({
      affected_rows: 0,
      metadata: { queued: 0, discarded: 0 },
    });
    expect(await notificationsOf(admin.id)).toEqual([]);
  });

  it('un tipo deshabilitado al vaciar descarta lo encolado', async () => {
    await notifyMora([admin.id], 1);
    await setFrequency('MORA', 'DAILY', false);

    const result = await flushDailyDigest();

    expect(result).toEqual({ affected_rows: 0, metadata: { queued: 1, discarded: 1 } });
    expect(await notificationsOf(admin.id)).toEqual([]);
    expect(await queueCount()).toBe(0);
  });

  it('lo encolado se entrega aunque el tipo haya pasado a INSTANT', async () => {
    await notifyMora([admin.id], 1);
    await setFrequency('MORA', 'INSTANT');

    await flushDailyDigest();

    expect(await notificationsOf(admin.id)).toHaveLength(1);
    expect(await queueCount()).toBe(0);
  });

  it('dos corridas concurrentes entregan una sola vez', async () => {
    for (let n = 1; n <= 3; n++) await notifyMora([admin.id, otherAdmin.id], n);

    await Promise.all([flushDailyDigest(), flushDailyDigest(), flushDailyDigest()]);

    expect(await notificationsOf(admin.id)).toHaveLength(1);
    expect(await notificationsOf(otherAdmin.id)).toHaveLength(1);
    expect(await queueCount()).toBe(0);
  });

  it('si falla la entrega, no se pierde nada: la cola queda intacta', async () => {
    await notifyMora([admin.id], 1);
    await notifyMora([admin.id], 2);

    const queries = require('../../src/modules/notifications/notifications.queries');
    const spy = jest
      .spyOn(queries, 'insertNotificationWithClient')
      .mockRejectedValueOnce(new Error('falla simulada'));
    try {
      await expect(flushDailyDigest()).rejects.toThrow('falla simulada');
    } finally {
      spy.mockRestore();
    }

    expect(await notificationsOf(admin.id)).toEqual([]);
    expect(await queueCount()).toBe(2);

    // La corrida siguiente entrega lo que quedó.
    await flushDailyDigest();
    expect(await notificationsOf(admin.id)).toHaveLength(1);
    expect(await queueCount()).toBe(0);
  });

  it('lo encolado después de empezar el vaciado queda para la próxima corrida', async () => {
    await notifyMora([admin.id], 1);
    const cutoff = new Date();
    await pool.query(
      `UPDATE notification_digest_queue SET created_at = $1::timestamptz - INTERVAL '1 minute'`,
      [cutoff],
    );
    await notifyMora([admin.id], 2);
    await pool.query(
      `UPDATE notification_digest_queue SET created_at = $1::timestamptz + INTERVAL '1 minute' WHERE title = 'Cuota en mora 2'`,
      [cutoff],
    );

    await flushDailyDigest({ now: cutoff });

    const rows = await notificationsOf(admin.id);
    expect(rows.map((r) => r.title)).toEqual(['Cuota en mora 1']);
    expect(await queueCount()).toBe(1);
  });
});

describe('migración 057 sobre preferencias existentes', () => {
  it('WEEKLY → DAILY, solo-instantáneos → INSTANT, MORA/INSTALLMENT_DUE/NEW_CUSTOMER → DAILY', async () => {
    const fs = require('fs');
    const path = require('path');
    const sql = fs.readFileSync(
      path.join(__dirname, '../../src/config/migrations/057_notification_daily_digest.sql'),
      'utf8',
    );

    // Estado previo a 057: CHECK viejo y valores que la migración debe convertir.
    await pool.query(`
      ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_instant_only_check;
      ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_frequency_check;
      ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_frequency_check
        CHECK (frequency IN ('INSTANT','DAILY','WEEKLY'));
      UPDATE notification_preferences SET frequency = 'WEEKLY' WHERE type = 'MORA';
      UPDATE notification_preferences SET frequency = 'INSTANT' WHERE type IN ('INSTALLMENT_DUE', 'NEW_CUSTOMER');
      UPDATE notification_preferences SET frequency = 'DAILY' WHERE type = 'CASH_REGISTER';
      UPDATE notification_preferences SET frequency = 'WEEKLY' WHERE type = 'APPROVAL_REQUEST';
    `);

    await pool.query(sql);

    const rows = await pool.query(`SELECT type, frequency FROM notification_preferences`);
    expect(Object.fromEntries(rows.rows.map((r) => [r.type, r.frequency]))).toEqual({
      MORA: 'DAILY',
      INSTALLMENT_DUE: 'DAILY',
      NEW_CUSTOMER: 'DAILY',
      APPROVAL_REQUEST: 'INSTANT',
      CASH_REGISTER: 'INSTANT',
    });
    // Los CHECK nuevos quedaron activos.
    await expect(setFrequency('MORA', 'WEEKLY')).rejects.toThrow(
      /notification_preferences_frequency_check/,
    );
    await expect(setFrequency('CASH_REGISTER', 'DAILY')).rejects.toThrow(
      /notification_preferences_instant_only_check/,
    );
  });
});

describe('reloj del corte', () => {
  it('con el reloj de Node atrasado respecto de la base, lo recién encolado igual se entrega', async () => {
    await notifyMora([admin.id], 1);
    await notifyMora([admin.id], 2);

    // Solo se falsea Date (1 minuto atrás); timers y I/O siguen reales para pg.
    jest.useFakeTimers({
      now: Date.now() - 60000,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
    try {
      await flushDailyDigest();
    } finally {
      jest.useRealTimers();
    }

    expect(await notificationsOf(admin.id)).toHaveLength(1);
    expect(await queueCount()).toBe(0);
  });
});
