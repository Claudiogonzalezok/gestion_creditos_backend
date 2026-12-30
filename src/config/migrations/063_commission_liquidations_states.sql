-- ── 063: liquidaciones con estados y detalle de comisiones (#228) ───────────
-- Una liquidación ahora se arma (PENDING), se paga (PAID) o se anula
-- (CANCELLED), y guarda qué comisiones incluye.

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

-- Semana del sueldo de las liquidaciones viejas: lunes de la semana de pago.
-- Si hay sueldos repetidos en una semana, solo la primera la lleva, para que el
-- índice único no frene el deploy. No se vinculan comisiones viejas.
WITH salaries_paid AS (
  SELECT id,
         date_trunc('week', paid_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date AS week,
         ROW_NUMBER() OVER (
           PARTITION BY user_id,
                        date_trunc('week', paid_at AT TIME ZONE 'America/Argentina/Buenos_Aires')
           ORDER BY paid_at, id
         ) AS position
    FROM commission_liquidations
   WHERE salary_amount > 0
)
UPDATE commission_liquidations cl
   SET salary_week_start = s.week
  FROM salaries_paid s
 WHERE s.id = cl.id AND s.position = 1;

-- Sin IF EXISTS: si el nombre no coincide, la migración tiene que fallar.
ALTER TABLE commission_liquidations
  DROP CONSTRAINT commission_liquidations_user_id_week_start_key;

CREATE UNIQUE INDEX uq_comm_liq_salary_week
  ON commission_liquidations (user_id, salary_week_start)
  WHERE status = 'PAID' AND salary_amount > 0;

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
