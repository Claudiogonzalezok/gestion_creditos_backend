-- ── 059: baja lógica de gastos (issue #172) ────────────────────────────────
--
-- Hasta acá DELETE /expenses/:id borraba la fila: un gasto de caja del día
-- desaparecía sin rastro y, en gastos de Caja General, el ADJUSTMENT del
-- ledger quedaba apuntando a un reference_id inexistente. CLAUDE.md: nunca
-- borrar registros físicamente.
--
-- Ahora el gasto se anula: status = 'CANCELLED' con quién, cuándo y motivo.
-- Listados, totales de caja, movimientos y reportes filtran status = 'ACTIVE'.
--
-- Cambio aditivo: las filas existentes quedan ACTIVE. Idempotente.
--
-- Reversión (manual, solo si se revierte el código que la usa y no hay
-- gastos anulados):
--   ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_cancellation_check;
--   ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_status_check;
--   ALTER TABLE expenses DROP COLUMN IF EXISTS cancellation_reason,
--     DROP COLUMN IF EXISTS cancelled_by, DROP COLUMN IF EXISTS cancelled_at,
--     DROP COLUMN IF EXISTS status;

ALTER TABLE public.expenses
    ADD COLUMN IF NOT EXISTS status VARCHAR(15) NOT NULL DEFAULT 'ACTIVE',
    ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS cancelled_by UUID NULL REFERENCES public.users(id),
    ADD COLUMN IF NOT EXISTS cancellation_reason VARCHAR(255) NULL;

ALTER TABLE public.expenses
    DROP CONSTRAINT IF EXISTS expenses_status_check;

ALTER TABLE public.expenses
    ADD CONSTRAINT expenses_status_check CHECK (status IN ('ACTIVE', 'CANCELLED'));

-- Un gasto anulado siempre dice quién, cuándo y por qué; uno activo, nada.
ALTER TABLE public.expenses
    DROP CONSTRAINT IF EXISTS expenses_cancellation_check;

ALTER TABLE public.expenses
    ADD CONSTRAINT expenses_cancellation_check CHECK (
        (status = 'ACTIVE'
            AND cancelled_at IS NULL AND cancelled_by IS NULL AND cancellation_reason IS NULL)
        OR (status = 'CANCELLED'
            AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL
            AND cancellation_reason IS NOT NULL)
    );
