-- ── 065: historial de acciones sobre el portal del cliente (#227) ──────────
--
-- Cuatro roles pueden gestionar el portal y la contraseña temporal se entrega a
-- quien la pide: sin registro no se sabe quién la generó. Cada habilitación,
-- deshabilitación, reseteo o desbloqueo deja un evento con el usuario y la
-- fecha. Nunca se guarda la contraseña ni su hash.
--
-- Cambio aditivo e idempotente.
--
-- Reversión (manual, solo si se revierte el código que la usa):
--   DROP TABLE IF EXISTS customer_portal_events;

CREATE TABLE IF NOT EXISTS customer_portal_events (
    id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id  UUID        NOT NULL REFERENCES customers(id) ON UPDATE CASCADE,
    action       VARCHAR(20) NOT NULL
                 CONSTRAINT customer_portal_events_action_check
                 CHECK (action IN ('ENABLED', 'DISABLED', 'PASSWORD_RESET', 'UNLOCKED')),
    performed_by UUID        NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_portal_events_customer
    ON customer_portal_events (customer_id, created_at DESC);
