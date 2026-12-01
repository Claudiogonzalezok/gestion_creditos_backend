-- ── 058: fondeo de la caja del día desde Caja General (issue #128) ─────────
--
-- Hasta acá la única forma de tener efectivo en la caja del día era abrirla
-- con opening_amount o cargar un ingreso manual: ambos son capital nuevo y, al
-- cerrar, vuelven a Caja General como DROP_IN, inflando el total del sistema.
--
-- El fondeo mueve plata que ya existe:
--   · cash_account_movements: nuevo movement_type SESSION_FUNDING (OUT fijo),
--     con reference_type = 'CASH_SESSION_FUNDING' y reference_id = el ingreso
--     de la sesión. Un único movimiento por fondeo (índice único parcial).
--   · cash_session_manual_incomes.source: 'MANUAL' (capital nuevo, lo de
--     siempre) o 'GENERAL_CASH' (fondeo). Los totales de la sesión ya suman
--     todos los ingresos, así que computeSessionTotals no cambia.
--   · cash_session_manual_incomes.client_request_id: clave de idempotencia
--     opcional que manda el cliente; un reintento no duplica el fondeo.
--
-- Cambio aditivo: las filas existentes quedan con source = 'MANUAL' y
-- client_request_id NULL. Idempotente: IF NOT EXISTS / DROP ... IF EXISTS.
--
-- Reversión (manual, solo si se revierte el código que la usa y no hay
-- movimientos SESSION_FUNDING):
--   DROP INDEX IF EXISTS cam_one_funding_per_income_idx;
--   DROP INDEX IF EXISTS ux_csmi_client_request;
--   ALTER TABLE cash_session_manual_incomes DROP COLUMN IF EXISTS client_request_id;
--   ALTER TABLE cash_session_manual_incomes DROP COLUMN IF EXISTS source;
--   y restaurar los CHECK de la migración 038.

ALTER TABLE public.cash_account_movements
    DROP CONSTRAINT IF EXISTS cash_account_movements_type_check;

ALTER TABLE public.cash_account_movements
    ADD CONSTRAINT cash_account_movements_type_check
    CHECK (movement_type IN (
        'DROP_IN','SUPPLIER_PAYMENT','SALARY_PAYMENT',
        'EXPENSE','ADJUSTMENT','MANUAL_INCOME','SESSION_FUNDING'
    ));

ALTER TABLE public.cash_account_movements
    DROP CONSTRAINT IF EXISTS cash_account_movements_type_direction_check;

ALTER TABLE public.cash_account_movements
    ADD CONSTRAINT cash_account_movements_type_direction_check
    CHECK (
        (movement_type = 'DROP_IN'          AND direction = 'IN')  OR
        (movement_type = 'SUPPLIER_PAYMENT' AND direction = 'OUT') OR
        (movement_type = 'SALARY_PAYMENT'   AND direction = 'OUT') OR
        (movement_type = 'EXPENSE'          AND direction = 'OUT') OR
        (movement_type = 'MANUAL_INCOME'    AND direction = 'IN')  OR
        (movement_type = 'SESSION_FUNDING'  AND direction = 'OUT') OR
        (movement_type = 'ADJUSTMENT'       AND direction IN ('IN','OUT'))
    );

CREATE UNIQUE INDEX IF NOT EXISTS cam_one_funding_per_income_idx
    ON public.cash_account_movements(reference_id)
    WHERE movement_type = 'SESSION_FUNDING' AND reference_type = 'CASH_SESSION_FUNDING';

ALTER TABLE public.cash_session_manual_incomes
    ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'MANUAL';

ALTER TABLE public.cash_session_manual_incomes
    DROP CONSTRAINT IF EXISTS cash_session_manual_incomes_source_check;

ALTER TABLE public.cash_session_manual_incomes
    ADD CONSTRAINT cash_session_manual_incomes_source_check
    CHECK (source IN ('MANUAL', 'GENERAL_CASH'));

ALTER TABLE public.cash_session_manual_incomes
    ADD COLUMN IF NOT EXISTS client_request_id UUID NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_csmi_client_request
    ON public.cash_session_manual_incomes(client_request_id)
    WHERE client_request_id IS NOT NULL;
