-- ── 061: total de la venta en cada comisión (issue #206) ───────────────────
--
-- Desde #206 la comisión es el 8% del total de la venta (enganche + cuotas
-- generadas al aprobar) y queda fija al aprobar. Las pantallas de comisiones
-- mostraban como "Venta" el precio de contado (credits.total_amount), que ya
-- no es la base del cálculo. Se guarda la base en la comisión: no se puede
-- derivar después porque un cambio de plan reescribe las cuotas.
--
-- Backfill: las comisiones anteriores a #206 se calcularon sobre
-- credits.total_amount, así que esa es su base real.
--
-- Cambio aditivo e idempotente.
--
-- Reversión (manual, solo si se revierte el código que la usa):
--   ALTER TABLE commissions DROP COLUMN IF EXISTS sale_amount;

ALTER TABLE commissions ADD COLUMN IF NOT EXISTS sale_amount NUMERIC(12,2);

UPDATE commissions cm
   SET sale_amount = c.total_amount
  FROM credits c
 WHERE c.id = cm.credit_id
   AND cm.sale_amount IS NULL;
