-- 060 · Baja de la caja vieja (#150): archiva cash_registers y cash_movements.
--
-- Desde #150 ningún código las lee ni las escribe, pero tienen registros
-- financieros (cierres con arqueo, fecha contable de cobros viejos), así que no
-- se borran: se mueven al schema `archive`. El borrado definitivo, si hace
-- falta, va en una migración posterior con backup previo.
--
-- Antes de archivar se rescata lo que la app todavía necesita:
--   1. Cierres legacy que la 024 no migró. La 024 solo recorrió las filas de
--      cash_registers que existían cuando corrió; POST /api/cash-register/close
--      siguió vivo hasta #150. Cada cierre sin migrar pasa a una jornada AUDITED
--      + caja sintética CLOSED, igual que en la 024, y se le vinculan los
--      movimientos de su día (salvo los sub-pagos por distribución y sus
--      reversas, que nunca tuvieron caja: su plata ya está en el pago padre).
--      Quedan solo en archive, sin jornada nueva:
--        · los cierres de una fecha que ya tiene jornada: esa jornada manda (no
--          se puede crear una segunda caja en ella, y meter una caja CLOSED en
--          una jornada viva la bloquearía);
--        · los cierres de hoy o posteriores: una jornada AUDITED de hoy impediría
--          abrir la caja en todo el día. "Hoy" es la fecha local de Argentina
--          (el runner de migraciones no fija la zona horaria de la sesión).
--      Los gastos DAILY sin caja de esos cierres quedan marcados en
--      expenses.legacy_cash_register_id: ya entraron en un cierre, así que no
--      se pueden editar ni anular (antes los bloqueaba hasCashRegister). No se
--      vinculan a la caja de la jornada: si está abierta, le cambiarían el
--      esperado.
--   2. La fecha de jornada de los cobros sin caja (anteriores a la Fase 2):
--      cash_movements.register_date pasa a payments.legacy_register_date. Al
--      revertir un cobro, su jornada sale de ahí y no de approved_at, que es
--      fecha calendario (un cobro aprobado 00:30 de D+1 con la jornada D abierta
--      es de la jornada D).
--
-- commission_liquidations.cash_register_id se conserva (deja de escribirse); su
-- FK pasa a apuntar a archive.cash_registers.
--
-- Re-ejecutable: cada paso es idempotente.

CREATE SCHEMA IF NOT EXISTS archive;

DO $$
BEGIN
  IF to_regclass('public.cash_registers') IS NOT NULL THEN
    ALTER TABLE public.cash_registers SET SCHEMA archive;
  END IF;
  IF to_regclass('public.cash_movements') IS NOT NULL THEN
    ALTER TABLE public.cash_movements SET SCHEMA archive;
  END IF;
END $$;

COMMENT ON SCHEMA archive IS
  'Tablas retiradas que se conservan por sus datos históricos (#150). La app no las usa.';

-- ── 1. Cierres legacy sin migrar → jornada AUDITED + caja sintética ─────────
ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS legacy_cash_register_id UUID NULL
    REFERENCES archive.cash_registers(id);

COMMENT ON COLUMN public.expenses.legacy_cash_register_id IS
  'Cierre legacy (archive.cash_registers) que incluyó este gasto DAILY sin caja y que la 060 no pasó a jornada. Con valor, el gasto es inmutable.';

DO $$
DECLARE
  v_branch_id       UUID;
  v_cutoff          DATE;
  v_register        RECORD;
  v_business_day_id UUID;
  v_session_id      UUID;
  v_snapshot        JSONB;
  v_migrated        INT := 0;
  v_skipped         INT := 0;
BEGIN
  IF to_regclass('archive.cash_registers') IS NULL THEN
    RETURN;
  END IF;

  SELECT id INTO v_branch_id FROM public.branches WHERE code = 'HQ' LIMIT 1;
  IF v_branch_id IS NULL THEN
    RAISE EXCEPTION '060: no se encontró la sucursal HQ (migración 023).';
  END IF;

  -- Solo se migran cierres de fechas anteriores a hoy. LEAST cubre un servidor
  -- en UTC (que ya pasó a mañana) y uno en una zona atrasada respecto de Argentina.
  v_cutoff := LEAST(CURRENT_DATE,
                    (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date);

  FOR v_register IN
    SELECT r.*
      FROM archive.cash_registers r
     WHERE NOT EXISTS (
             SELECT 1 FROM public.cash_sessions cs
              WHERE cs.closure_snapshot ->> 'migrated_from_cash_register_id' = r.id::text)
     ORDER BY r.register_date
  LOOP
    IF v_register.register_date >= v_cutoff
       OR EXISTS (SELECT 1 FROM public.business_days
                   WHERE business_date = v_register.register_date AND branch_id = v_branch_id) THEN
      UPDATE public.expenses
         SET legacy_cash_register_id = v_register.id
       WHERE cash_session_id IS NULL
         AND source IS DISTINCT FROM 'COMPANY'
         AND register_date = v_register.register_date
         AND legacy_cash_register_id IS NULL;
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;

    INSERT INTO public.business_days
      (business_date, branch_id, status, opened_at, ready_to_close_at,
       closed_at, closed_by, audited_at, audited_by, observations)
    VALUES
      (v_register.register_date, v_branch_id, 'AUDITED',
       v_register.created_at, v_register.created_at,
       v_register.created_at, v_register.closed_by,
       v_register.created_at, v_register.closed_by,
       COALESCE(v_register.observations, '') || ' [migrado de cash_registers, 060]')
    RETURNING id INTO v_business_day_id;

    -- Mismo snapshot mínimo que la 024: cash_registers no guardaba el desglose
    -- por medio; expected/declared/difference sí salen del cierre.
    v_snapshot := jsonb_build_object(
      'version',     1,
      'captured_at', to_char(v_register.created_at AT TIME ZONE current_setting('TimeZone'),
                             'YYYY-MM-DD"T"HH24:MI:SSOF'),
      'captured_by', v_register.closed_by,
      'opening',     jsonb_build_object('cash', 0, 'transfer', 0),
      'collections', jsonb_build_object(
        'payments',      jsonb_build_object('cash', 0, 'transfer', 0),
        'down_payments', jsonb_build_object('cash', 0, 'transfer', 0)
      ),
      'outflows',    jsonb_build_object(
        'expenses',    jsonb_build_object('cash', 0, 'transfer', 0),
        'commissions', jsonb_build_object('cash', 0, 'transfer', 0)
      ),
      'conversions', jsonb_build_object('cash_delta', 0, 'transfer_delta', 0),
      'drops',       jsonb_build_object('cash', 0, 'transfer', 0, 'items', '[]'::jsonb),
      'expected',    jsonb_build_object('cash', v_register.cash_amount,
                                        'transfer', v_register.transfer_amount),
      'declared',    jsonb_build_object('cash', v_register.declared_cash, 'transfer', 0),
      'difference',  jsonb_build_object('cash', v_register.difference, 'transfer', 0),
      'migrated_from_cash_register_id', v_register.id::text
    );

    INSERT INTO public.cash_sessions
      (business_day_id, owner_user_id, opened_at, opened_by, opening_amount,
       status, closed_at, closed_by,
       closure_snapshot, closure_total_difference, closure_difference_status,
       observations)
    VALUES
      (v_business_day_id, v_register.closed_by, v_register.created_at,
       v_register.closed_by, 0,
       'CLOSED', v_register.created_at, v_register.closed_by,
       v_snapshot, v_register.difference, v_register.difference_status,
       'Sesión sintética migrada del cierre #' || v_register.id::text || ' (060)')
    RETURNING id INTO v_session_id;

    -- Cobros del día: por la fecha contable de su movimiento legacy; los que no
    -- tienen movimiento, por approved_at (mismo criterio que la 024). Los
    -- sub-pagos por distribución y sus reversas quedan sin caja: su plata ya
    -- está en el amount_received del padre (reverse() también los deja así).
    UPDATE public.payments p
       SET cash_session_id = v_session_id
     WHERE p.cash_session_id IS NULL
       AND p.status = 'APPROVED'
       AND p.parent_payment_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.payments o
                        WHERE o.id = p.reversed_by_payment_id
                          AND o.parent_payment_id IS NOT NULL)
       AND (EXISTS (SELECT 1 FROM archive.cash_movements m
                     WHERE m.payment_id = p.id AND m.register_date = v_register.register_date)
            OR (NOT EXISTS (SELECT 1 FROM archive.cash_movements m WHERE m.payment_id = p.id)
                AND p.approved_at::date = v_register.register_date));

    UPDATE public.credit_down_payments
       SET cash_session_id = v_session_id
     WHERE cash_session_id IS NULL
       AND register_date = v_register.register_date
       AND payment_type = 'DOWN_PAYMENT';

    UPDATE public.expenses
       SET cash_session_id = v_session_id
     WHERE cash_session_id IS NULL
       AND register_date = v_register.register_date;

    UPDATE public.cash_conversions
       SET cash_session_id = v_session_id
     WHERE cash_session_id IS NULL
       AND register_date = v_register.register_date;

    UPDATE public.commission_liquidations
       SET cash_session_id = v_session_id
     WHERE cash_session_id IS NULL
       AND cash_register_id = v_register.id;

    v_migrated := v_migrated + 1;
  END LOOP;

  IF v_migrated > 0 OR v_skipped > 0 THEN
    RAISE NOTICE '060: % cierre(s) legacy migrado(s); % quedan solo en archive (su fecha ya tenía jornada o es de hoy).',
      v_migrated, v_skipped;
  END IF;
END $$;

-- ── 2. Fecha de jornada de los cobros sin caja ──────────────────────────────
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS legacy_register_date DATE NULL;

COMMENT ON COLUMN public.payments.legacy_register_date IS
  'Fecha de jornada de un cobro anterior a la Fase 2 (sin cash_session_id), copiada de cash_movements.register_date al archivarla (060). NULL para cobros con caja.';

DO $$
BEGIN
  IF to_regclass('archive.cash_movements') IS NULL THEN
    RETURN;
  END IF;
  UPDATE public.payments p
     SET legacy_register_date = m.register_date
    FROM (SELECT payment_id, MIN(register_date) AS register_date
            FROM archive.cash_movements
           GROUP BY payment_id) m
   WHERE m.payment_id = p.id
     AND p.cash_session_id IS NULL
     AND p.legacy_register_date IS NULL;
END $$;

-- Condicional: una base de desarrollo que corrió la versión anterior de la 060
-- (que borraba la columna) no la tiene.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'commission_liquidations'
                AND column_name = 'cash_register_id') THEN
    COMMENT ON COLUMN public.commission_liquidations.cash_register_id IS
      '@deprecated (#150): cierre legacy (archive.cash_registers). Ya no se escribe.';
  END IF;
END $$;
