-- 057 · Frecuencia de notificaciones: solo INSTANT y DAILY (#138).
--
-- Hasta acá DAILY/WEEKLY se guardaban pero no hacían nada: todo llegaba al
-- instante. Desde esta migración:
--   · WEEKLY deja de existir (las preferencias guardadas pasan a DAILY).
--   · APPROVAL_REQUEST y CASH_REGISTER son solo INSTANT: piden actuar en el día.
--   · MORA, INSTALLMENT_DUE y NEW_CUSTOMER pasan a DAILY por defecto (las
--     genera un cron por cuota o son informativas; de a una llenan la campanita).
--     El admin las puede volver a INSTANT desde preferencias.
--   · Con DAILY, notify() encola en notification_digest_queue y el job
--     notificationDigest (08:00) entrega una notificación por usuario y tipo.
--
-- El runner la aplica una sola vez (_migrations), así que el cambio de default
-- no pisa una elección posterior del admin. Los CHECK se recrean y la tabla usa
-- IF NOT EXISTS.

UPDATE notification_preferences
   SET frequency = 'DAILY', updated_at = NOW()
 WHERE frequency = 'WEEKLY';

UPDATE notification_preferences
   SET frequency = 'INSTANT', updated_at = NOW()
 WHERE type IN ('APPROVAL_REQUEST', 'CASH_REGISTER')
   AND frequency <> 'INSTANT';

UPDATE notification_preferences
   SET frequency = 'DAILY', updated_at = NOW()
 WHERE type IN ('MORA', 'INSTALLMENT_DUE', 'NEW_CUSTOMER')
   AND frequency = 'INSTANT';

ALTER TABLE notification_preferences
  DROP CONSTRAINT IF EXISTS notification_preferences_frequency_check;
ALTER TABLE notification_preferences
  ADD CONSTRAINT notification_preferences_frequency_check
    CHECK (frequency IN ('INSTANT', 'DAILY'));

ALTER TABLE notification_preferences
  DROP CONSTRAINT IF EXISTS notification_preferences_instant_only_check;
ALTER TABLE notification_preferences
  ADD CONSTRAINT notification_preferences_instant_only_check
    CHECK (frequency = 'INSTANT' OR type NOT IN ('APPROVAL_REQUEST', 'CASH_REGISTER'));

ALTER TABLE notification_preferences
  ALTER COLUMN frequency SET DEFAULT 'INSTANT';

-- Notificaciones DAILY a la espera del resumen. Se vacía en la misma
-- transacción que crea las notificaciones: nada se pierde ni se duplica.
CREATE TABLE IF NOT EXISTS notification_digest_queue (
    id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID          NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
    type        VARCHAR(30)   NOT NULL
                    CONSTRAINT notification_digest_queue_type_check
                    CHECK (type IN ('MORA', 'INSTALLMENT_DUE', 'NEW_CUSTOMER')),
    title       VARCHAR(150)  NOT NULL,
    message     TEXT          NOT NULL,
    entity_type VARCHAR(40)   NULL,
    entity_id   UUID          NULL,
    created_at  TIMESTAMPTZ   NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_notification_digest_queue_created
    ON notification_digest_queue (created_at);

-- ── DOWN ────────────────────────────────────────────────────────────────────
-- DROP TABLE IF EXISTS notification_digest_queue;
-- ALTER TABLE notification_preferences DROP CONSTRAINT IF EXISTS notification_preferences_instant_only_check;
-- ALTER TABLE notification_preferences DROP CONSTRAINT IF EXISTS notification_preferences_frequency_check;
-- ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_frequency_check
--   CHECK (frequency IN ('INSTANT', 'DAILY', 'WEEKLY'));
