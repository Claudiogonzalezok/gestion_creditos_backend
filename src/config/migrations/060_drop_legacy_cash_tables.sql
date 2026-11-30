-- 060 · Baja de la caja vieja (#150): borra cash_registers y cash_movements.
--
-- Desde #150 ningún código las lee ni las escribe:
--   · cash_movements era una copia de payments (monto, medio, fecha); el
--     desglose vive en payments.amount_cash / amount_transfer y la caja en
--     payments.cash_session_id.
--   · cash_registers eran los cierres diarios anteriores a jornadas + cajas
--     (business_days / cash_sessions). La migración 024 ya pasó esos cierres
--     a cash_sessions (closure_snapshot.migrated_from_cash_register_id).
--   · commission_liquidations.cash_register_id apuntaba a cash_registers y
--     dejó de escribirse; se borra con la tabla.
--
-- ANTES DE APLICAR EN PRODUCCIÓN: backup de las dos tablas y de la columna
-- (ver el PR de #150). No hay vuelta atrás desde la base.

ALTER TABLE IF EXISTS public.commission_liquidations
  DROP COLUMN IF EXISTS cash_register_id;

DROP TABLE IF EXISTS public.cash_movements;
DROP TABLE IF EXISTS public.cash_registers;
