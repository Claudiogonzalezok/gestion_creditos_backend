-- ── 064: comisiones de las liquidaciones anteriores (#228) ──────────────────
-- Las liquidaciones previas a la 063 no guardaron qué comisiones pagaron. Son
-- las PAID del empleado creadas después de su liquidación pagada anterior y
-- hasta el pago de esta. Se vinculan solo si suman exactamente
-- commissions_total. Solo escribe commissions.liquidation_id.

DO $$
DECLARE
  linked INTEGER;
  unlinked INTEGER;
  ids TEXT;
BEGIN
  WITH paid AS (
    SELECT id, user_id, paid_at, commissions_total,
           LAG(paid_at) OVER (PARTITION BY user_id ORDER BY paid_at, id) AS prev_paid_at
      FROM commission_liquidations
     WHERE status = 'PAID'
  ), old AS (
    SELECT p.* FROM paid p
     WHERE p.commissions_total > 0
       AND NOT EXISTS (SELECT 1 FROM commissions c WHERE c.liquidation_id = p.id)
  ), candidates AS (
    SELECT o.id AS liquidation_id, o.commissions_total, c.id AS commission_id,
           SUM(c.amount) OVER (PARTITION BY o.id) AS total
      FROM old o
      JOIN commissions c
        ON c.user_id = o.user_id AND c.status = 'PAID' AND c.liquidation_id IS NULL
       AND c.created_at <= o.paid_at
       AND (o.prev_paid_at IS NULL OR c.created_at > o.prev_paid_at)
  ), updated AS (
    UPDATE commissions c SET liquidation_id = k.liquidation_id
      FROM candidates k
     WHERE c.id = k.commission_id AND k.total = k.commissions_total
    RETURNING c.liquidation_id
  )
  SELECT COUNT(u.liquidation_id),
         COUNT(*) - COUNT(u.liquidation_id),
         string_agg(o.id::text, ', ' ORDER BY o.id) FILTER (WHERE u.liquidation_id IS NULL)
    INTO linked, unlinked, ids
    FROM old o
    LEFT JOIN (SELECT DISTINCT liquidation_id FROM updated) u ON u.liquidation_id = o.id;

  RAISE NOTICE
    'Migración 064: liquidaciones anteriores vinculadas: %. Sin vincular: %. Ids sin vincular: %',
    linked, unlinked, COALESCE(ids, 'ninguno');
END;
$$;
