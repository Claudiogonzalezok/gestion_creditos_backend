-- ── 067: historial de cambios de DNI de los clientes (#235) ────────────────
--
-- El DNI del cliente es su usuario del portal, y desde #229 lo cambian el
-- Admin, el vendedor y el mixto. Cada cambio guarda el DNI que tenía la fila al
-- actualizarla, el nuevo, quién lo cambió y cuándo. Se escribe en la misma
-- sentencia que el cambio (customers.queries.update).
--
-- El 066 lo reserva #234. El runner aplica por nombre de archivo, así que el
-- orden en que se mergeen no importa.
--
-- Cambio aditivo e idempotente.
--
-- Reversión (manual, solo si se revierte el código que la usa):
--   DROP TABLE IF EXISTS customer_dni_changes;

CREATE TABLE IF NOT EXISTS customer_dni_changes (
    id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id  UUID        NOT NULL REFERENCES customers(id) ON UPDATE CASCADE,
    old_dni      VARCHAR(10) NOT NULL,
    new_dni      VARCHAR(10) NOT NULL,
    performed_by UUID        NOT NULL REFERENCES users(id) ON UPDATE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT customer_dni_changes_distinct_check CHECK (old_dni <> new_dni)
);

CREATE INDEX IF NOT EXISTS idx_customer_dni_changes_customer
    ON customer_dni_changes (customer_id, created_at DESC);
