-- ── 062: desglose por medio del préstamo entregado (#214) ───────────────────
-- Hasta ahora el préstamo (LOAN) se entregaba siempre 100% en efectivo desde la
-- caja del día. Ahora puede salir en efectivo, transferencia o una parte de cada
-- uno. El vendedor lo declara al crear la pre-operación y el admin puede
-- cambiarlo al aprobar. Mismo patrón que prepaid_installments_* (033).
ALTER TABLE
  credits
ADD
  COLUMN IF NOT EXISTS disbursement_method VARCHAR(10) NULL CONSTRAINT credits_disbursement_method_check CHECK (
    disbursement_method IS NULL
    OR disbursement_method IN ('CASH', 'TRANSFER', 'MIXED')
  ),
ADD
  COLUMN IF NOT EXISTS disbursement_cash NUMERIC(12, 2) NOT NULL DEFAULT 0 CONSTRAINT credits_disbursement_cash_check CHECK (disbursement_cash >= 0),
ADD
  COLUMN IF NOT EXISTS disbursement_transfer NUMERIC(12, 2) NOT NULL DEFAULT 0 CONSTRAINT credits_disbursement_transfer_check CHECK (disbursement_transfer >= 0),
ADD
  COLUMN IF NOT EXISTS disbursement_transfer_reference VARCHAR(100) NULL;

-- Los préstamos existentes se entregaron en efectivo: así ningún saldo de caja
-- ni reporte cambia.
UPDATE
  credits
SET
  disbursement_method = 'CASH',
  disbursement_cash = total_amount,
  disbursement_transfer = 0
WHERE
  type = 'LOAN'
  AND disbursement_method IS NULL;

-- Un préstamo ya entregado (con caja) reparte exactamente su monto entre los
-- dos medios. Lo que la caja descuenta sale de estas columnas.
ALTER TABLE
  credits DROP CONSTRAINT IF EXISTS credits_disbursement_split_total_check;

ALTER TABLE
  credits
ADD
  CONSTRAINT credits_disbursement_split_total_check CHECK (
    disbursement_cash_session_id IS NULL
    OR disbursement_cash + disbursement_transfer = total_amount
  );
