-- ── 066: fin del circuito de liquidación en un paso (#228) ──────────────────
-- Se quitó POST /commissions/liquidate, así que se elimina el trigger de la 063
-- que completaba la semana del sueldo para el código anterior.
--
-- Desde acá el código anterior a la 063 no sirve contra esta base: sin el
-- trigger, su /liquidate con sueldo no registra la semana y lo rechaza el CHECK
-- commission_liquidations_salary_week_check (no llega a pagarse dos veces).
--
-- No toca datos.

DROP TRIGGER trg_comm_liq_legacy_salary_week ON commission_liquidations;
DROP FUNCTION fill_legacy_salary_week_start();
