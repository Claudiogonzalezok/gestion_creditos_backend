-- ── 063: liquidaciones con estados y detalle de comisiones (#228) ───────────
-- Una liquidación ahora se arma (PENDING), se paga (PAID) o se anula
-- (CANCELLED), y guarda qué comisiones incluye.

-- Un sueldo por empleado y semana. Si ya hay repetidos, se corta antes de
-- cambiar nada: se revisan a mano, la migración no los resuelve. El migrador
-- corre cada archivo en una transacción, así que no queda nada aplicado.
DO $$
DECLARE
  repeated INTEGER;
  ids TEXT;
BEGIN
  SELECT COUNT(*), string_agg(liquidations, '; ' ORDER BY liquidations)
    INTO repeated, ids
    FROM (
      SELECT string_agg(id::text, ', ' ORDER BY paid_at, id) AS liquidations
        FROM commission_liquidations
       WHERE salary_amount > 0
       GROUP BY user_id,
                date_trunc('week', paid_at AT TIME ZONE 'America/Argentina/Buenos_Aires')
      HAVING COUNT(*) > 1
    ) AS duplicates;
  IF repeated > 0 THEN
    RAISE EXCEPTION
      'Hay % caso(s) de sueldos repetidos en una misma semana. Revisarlos antes de migrar. Liquidaciones: %',
      repeated, ids;
  END IF;
END;
$$;

-- status tiene DEFAULT 'PAID' a propósito: el deploy migra antes de reiniciar y
-- el INSERT del código anterior (que no manda status) tiene que quedar PAID.
ALTER TABLE commission_liquidations
  ADD COLUMN status VARCHAR(15) NOT NULL DEFAULT 'PAID'
    CONSTRAINT commission_liquidations_status_check
    CHECK (status IN ('PENDING', 'PAID', 'CANCELLED')),
  ADD COLUMN salary_week_start DATE NULL,
  ADD COLUMN created_by UUID NULL REFERENCES users(id) ON UPDATE CASCADE,
  ADD COLUMN created_at TIMESTAMPTZ NULL,
  ADD COLUMN cancelled_by UUID NULL REFERENCES users(id) ON UPDATE CASCADE,
  ADD COLUMN cancelled_at TIMESTAMPTZ NULL,
  ADD COLUMN cancel_reason TEXT NULL,
  ALTER COLUMN paid_by DROP NOT NULL,
  ALTER COLUMN paid_at DROP NOT NULL,
  ALTER COLUMN paid_at DROP DEFAULT,
  ALTER COLUMN payment_method DROP NOT NULL;

UPDATE commission_liquidations SET created_by = paid_by, created_at = paid_at;

ALTER TABLE commission_liquidations
  ALTER COLUMN created_at SET DEFAULT NOW(),
  ALTER COLUMN created_at SET NOT NULL,
  ADD CONSTRAINT commission_liquidations_paid_data_check CHECK (
    status <> 'PAID'
    OR (paid_by IS NOT NULL AND paid_at IS NOT NULL AND payment_method IS NOT NULL)
  );

-- Semana del sueldo de las liquidaciones viejas: lunes de la semana de pago en
-- hora de Argentina. No se vinculan comisiones viejas.
UPDATE commission_liquidations
   SET salary_week_start =
         date_trunc('week', paid_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
 WHERE salary_amount > 0;

-- Con sueldo, la semana es obligatoria: un NULL escaparía del índice único.
ALTER TABLE commission_liquidations
  ADD CONSTRAINT commission_liquidations_salary_week_check
  CHECK (salary_amount = 0 OR salary_week_start IS NOT NULL);

-- Sin IF EXISTS: si el nombre no coincide, la migración tiene que fallar.
ALTER TABLE commission_liquidations
  DROP CONSTRAINT commission_liquidations_user_id_week_start_key;

CREATE UNIQUE INDEX uq_comm_liq_salary_week
  ON commission_liquidations (user_id, salary_week_start)
  WHERE salary_amount > 0 AND status <> 'CANCELLED';

ALTER TABLE commissions
  ADD COLUMN liquidation_id UUID NULL
    REFERENCES commission_liquidations(id) ON UPDATE CASCADE;
CREATE INDEX idx_commissions_liquidation ON commissions (liquidation_id);

-- Una liquidación genera como mucho un egreso de Caja General.
CREATE UNIQUE INDEX uq_cam_commission_liquidation
  ON cash_account_movements (reference_id)
  WHERE reference_type = 'COMMISSION_LIQUIDATION';

-- Solo cubre al código anterior (ventana de despliegue o rollback), que no manda
-- la semana del sueldo: sin ella el mismo sueldo se podría pagar de nuevo. La
-- regla de la aplicación vive en modules/commissions/salaryWeek.js. Se elimina
-- junto con /liquidate. Va después del backfill: los NULL históricos quedan.
CREATE FUNCTION fill_legacy_salary_week_start() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  NEW.salary_week_start := date_trunc(
    'week', COALESCE(NEW.paid_at, NOW()) AT TIME ZONE 'America/Argentina/Buenos_Aires'
  )::date;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_comm_liq_legacy_salary_week
  BEFORE INSERT ON commission_liquidations
  FOR EACH ROW
  WHEN (NEW.status = 'PAID' AND NEW.salary_amount > 0 AND NEW.salary_week_start IS NULL)
  EXECUTE FUNCTION fill_legacy_salary_week_start();
