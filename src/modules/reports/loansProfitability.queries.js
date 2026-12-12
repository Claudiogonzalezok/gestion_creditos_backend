const pool = require('../../config/db');

// Rentabilidad de préstamos (solo LOAN). Solo lectura.
//
// Regla de cálculo (prorrateo):
//   · Cada préstamo tiene capital (total_amount) y total pactado: Σ original_amount
//     de sus cuotas sin las anuladas por cambio de plan, la misma definición que el
//     detalle del crédito ("total a devolver").
//   · Cada peso cobrado de una cuota cubre primero su importe original y se reparte
//     capital/interés en la proporción capital / total pactado del préstamo. Lo que
//     excede el importe original de la cuota es mora: ganancia, informada aparte.
//   · Las renovaciones (RENEWAL) son ganancia completa: no se imputan a la cuota.
//   · Las reversiones restan. El excedente de un cobro (filas hijas
//     ADVANCE_DISTRIBUTION) se imputa a cada cuota hija; el padre imputa a su
//     cuota solo lo que no fue a las hijas, así el dinero no se cuenta dos veces.
//   · La fecha de un cobro es la de su jornada (caja → business_days), o la
//     legacy_register_date; una fila hija toma la del padre.

// Préstamos aprobados con su total pactado y la proporción de capital.
const LOANS_CTE = `
  loans AS (
    SELECT c.id,
           c.status,
           c.approved_at,
           c.refinanced_from_credit_id,
           c.disbursement_cash_session_id,
           c.total_amount::numeric AS capital,
           t.agreed_total,
           CASE WHEN t.agreed_total > 0
                THEN LEAST(c.total_amount::numeric / t.agreed_total, 1)
                ELSE 1 END AS ratio
    FROM credits c
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE(i.original_amount, i.amount_due - i.penalty_amount)), 0)::numeric
               AS agreed_total
      FROM installments i
      WHERE i.credit_id = c.id AND i.status <> 'PLAN_CHANGE_CANCELLED'
    ) t
    WHERE c.type = 'LOAN'
      AND c.status NOT IN ('PENDING_APPROVAL', 'REJECTED')
  )`;

// Lo que cada préstamo ya cobró de sus cuotas (sin mora), según amount_paid.
const RECOVERY_CTE = `
  recovery AS (
    SELECT l.id,
           COALESCE(SUM(LEAST(i.amount_paid,
                              COALESCE(i.original_amount, i.amount_due - i.penalty_amount))), 0)::numeric
             AS cuota_paid
    FROM loans l
    LEFT JOIN installments i ON i.credit_id = l.id AND i.status <> 'PLAN_CHANGE_CANCELLED'
    GROUP BY l.id
  )`;

/**
 * Cobros del período repartidos en capital, interés, mora y renovaciones, con la
 * serie agrupada por día, semana, mes o año (solo los períodos con movimiento).
 * @param {string} dateFrom - 'YYYY-MM-DD'
 * @param {string} dateTo - 'YYYY-MM-DD'
 * @param {string} groupBy - day | week | month | year
 * @returns {Promise<object[]>} una fila por período con disbursed_count, disbursed,
 *   capital, interest, penalty y renewals
 */
const getPeriodSeries = async (dateFrom, dateTo, groupBy) => {
  const r = await pool.query(
    `WITH ${LOANS_CTE},
     pay AS (
       SELECT p.id, p.installment_id, p.amount_received::numeric AS amount, p.is_reversal,
              p.reversed_by_payment_id, p.parent_payment_id, p.generation_type, p.approved_at,
              COALESCE(bd.business_date, p.legacy_register_date) AS own_date,
              i.credit_id,
              COALESCE(i.original_amount, i.amount_due - i.penalty_amount)::numeric AS cuota_amount
       FROM payments p
       JOIN installments i ON i.id = p.installment_id
       JOIN loans l        ON l.id = i.credit_id
       LEFT JOIN cash_sessions cs ON cs.id = p.cash_session_id
       LEFT JOIN business_days bd ON bd.id = cs.business_day_id
       WHERE p.status = 'APPROVED'
     ),
     children AS (
       SELECT parent_payment_id AS id, SUM(amount) AS amount
       FROM pay
       WHERE parent_payment_id IS NOT NULL AND NOT is_reversal
       GROUP BY parent_payment_id
     ),
     dated AS (
       SELECT p.*,
              -- La reversión de una cuota hija no tiene caja ni padre: toma la
              -- jornada de la reversión del cobro padre.
              COALESCE(p.own_date, par.own_date, rpar.own_date, p.approved_at::date) AS day,
              -- Una reversión hereda el tipo del cobro que revierte.
              COALESCE(orig.generation_type, p.generation_type) AS kind,
              -- Una reversión cuyo original no está aprobado no imputa nada: sin
              -- el 0, su NULL haría contar otra vez todo lo cobrado de la cuota.
              COALESCE(CASE
                WHEN p.is_reversal THEN -(orig.amount - COALESCE(och.amount, 0))
                ELSE p.amount - COALESCE(ch.amount, 0)
              END, 0) AS applied
       FROM pay p
       LEFT JOIN pay par       ON par.id = p.parent_payment_id
       LEFT JOIN pay orig      ON orig.id = p.reversed_by_payment_id
       LEFT JOIN pay rpar      ON rpar.is_reversal
                              AND rpar.reversed_by_payment_id = orig.parent_payment_id
       LEFT JOIN children ch   ON ch.id = p.id
       LEFT JOIN children och  ON och.id = orig.id
     ),
     -- La cuota se cubre en orden: primero su importe original, después la mora.
     cumulative AS (
       SELECT d.*,
              SUM(d.applied) OVER (
                PARTITION BY d.installment_id ORDER BY d.day, d.approved_at, d.id
              ) AS cum
       FROM dated d
       WHERE d.kind <> 'RENEWAL'
     ),
     split AS (
       SELECT c.day, c.credit_id,
              LEAST(GREATEST(c.cum, 0), c.cuota_amount)
                - LEAST(GREATEST(c.cum - c.applied, 0), c.cuota_amount) AS cuota_part,
              c.applied
       FROM cumulative c
     ),
     flows AS (
       SELECT date_trunc($3::text, s.day::timestamp)::date AS bucket,
              0::int AS disbursed_count,
              0::numeric AS disbursed,
              SUM(s.cuota_part * l.ratio) AS capital,
              SUM(s.cuota_part * (1 - l.ratio)) AS interest,
              SUM(s.applied - s.cuota_part) AS penalty,
              0::numeric AS renewals
       FROM split s
       JOIN loans l ON l.id = s.credit_id
       WHERE s.day BETWEEN $1 AND $2
       GROUP BY 1

       UNION ALL

       SELECT date_trunc($3::text, d.day::timestamp)::date, 0, 0, 0, 0, 0, SUM(d.applied)
       FROM dated d
       WHERE d.kind = 'RENEWAL' AND d.day BETWEEN $1 AND $2
       GROUP BY 1

       UNION ALL

       -- Prestado: la plata que sale. Una refinanciación no entrega dinero.
       SELECT date_trunc($3::text, x.day::timestamp)::date, COUNT(*)::int, SUM(x.capital), 0, 0, 0, 0
       FROM (
         SELECT l.capital, COALESCE(bd.business_date, l.approved_at::date) AS day
         FROM loans l
         LEFT JOIN cash_sessions cs ON cs.id = l.disbursement_cash_session_id
         LEFT JOIN business_days bd ON bd.id = cs.business_day_id
         WHERE l.refinanced_from_credit_id IS NULL AND l.approved_at IS NOT NULL
       ) x
       WHERE x.day BETWEEN $1 AND $2
       GROUP BY 1
     )
     SELECT to_char(bucket, 'YYYY-MM-DD')         AS period_start,
            SUM(disbursed_count)::int            AS disbursed_count,
            ROUND(SUM(disbursed), 2)::float8     AS disbursed,
            ROUND(SUM(capital), 2)::float8       AS capital,
            ROUND(SUM(interest), 2)::float8      AS interest,
            ROUND(SUM(penalty), 2)::float8       AS penalty,
            ROUND(SUM(renewals), 2)::float8      AS renewals
     FROM flows
     GROUP BY bucket
     ORDER BY bucket`,
    [dateFrom, dateTo, groupBy],
  );
  return r.rows;
};

/**
 * Totales de lo prestado en el período: cantidad, capital e interés pactado.
 * Una refinanciación no cuenta: no sale dinero.
 * @param {string} dateFrom - 'YYYY-MM-DD'
 * @param {string} dateTo - 'YYYY-MM-DD'
 * @returns {Promise<{count:number, amount:number, expected_interest:number}>}
 */
const getDisbursedTotals = async (dateFrom, dateTo) => {
  const r = await pool.query(
    `WITH ${LOANS_CTE}
     SELECT COUNT(*)::int                                                AS count,
            ROUND(COALESCE(SUM(l.capital), 0), 2)::float8                AS amount,
            ROUND(COALESCE(SUM(GREATEST(l.agreed_total - l.capital, 0)), 0), 2)::float8
                                                                         AS expected_interest
     FROM loans l
     LEFT JOIN cash_sessions cs ON cs.id = l.disbursement_cash_session_id
     LEFT JOIN business_days bd ON bd.id = cs.business_day_id
     WHERE l.refinanced_from_credit_id IS NULL
       AND l.approved_at IS NOT NULL
       AND COALESCE(bd.business_date, l.approved_at::date) BETWEEN $1 AND $2`,
    [dateFrom, dateTo],
  );
  return r.rows[0];
};

/**
 * Castigos del período: cantidad, saldo que se dejó de cobrar y capital perdido
 * (el capital que el préstamo no llegó a recuperar).
 * @param {string} dateFrom - 'YYYY-MM-DD'
 * @param {string} dateTo - 'YYYY-MM-DD'
 * @returns {Promise<{count:number, balance:number, capital_lost:number}>}
 */
const getWriteOffTotals = async (dateFrom, dateTo) => {
  const r = await pool.query(
    `WITH ${LOANS_CTE}, ${RECOVERY_CTE}
     SELECT COUNT(*)::int                                                   AS count,
            ROUND(COALESCE(SUM(w.written_off_balance), 0), 2)::float8       AS balance,
            ROUND(COALESCE(SUM(GREATEST(l.capital - rc.cuota_paid * l.ratio, 0)), 0), 2)::float8
                                                                            AS capital_lost
     FROM credit_write_offs w
     JOIN loans l     ON l.id = w.credit_id
     JOIN recovery rc ON rc.id = l.id
     WHERE w.executed_at::date BETWEEN $1 AND $2`,
    [dateFrom, dateTo],
  );
  return r.rows[0];
};

/**
 * Cartera actual de préstamos activos: capital en la calle, ganancia pactada,
 * cobrada y por cobrar, mora pendiente, vencido, próximos 30 días y antigüedad
 * del atraso (por la cuota impaga más vieja de cada préstamo).
 * @returns {Promise<object>} totales y `aging` con los 5 tramos siempre presentes
 */
const getPortfolio = async () => {
  const r = await pool.query(
    `WITH ${LOANS_CTE},
     per_loan AS (
       SELECT l.id, l.capital, l.agreed_total, l.ratio,
              COALESCE(SUM(LEAST(i.amount_paid, x.cuota)), 0) AS cuota_paid,
              COALESCE(SUM(GREATEST(GREATEST(i.amount_due - i.amount_paid, 0)
                                    - GREATEST(x.cuota - i.amount_paid, 0), 0))
                       FILTER (WHERE x.open), 0) AS penalty_pending,
              COALESCE(SUM(GREATEST(i.amount_due - i.amount_paid, 0))
                       FILTER (WHERE x.open AND i.due_date < CURRENT_DATE), 0) AS overdue_pending,
              COALESCE(SUM(GREATEST(i.amount_due - i.amount_paid, 0))
                       FILTER (WHERE x.open AND i.due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 29), 0)
                AS upcoming_30_days,
              MIN(i.due_date) FILTER (
                WHERE x.open AND i.due_date < CURRENT_DATE AND i.amount_due > i.amount_paid
              ) AS oldest_overdue
       FROM loans l
       LEFT JOIN installments i ON i.credit_id = l.id AND i.status <> 'PLAN_CHANGE_CANCELLED'
       LEFT JOIN LATERAL (
         SELECT COALESCE(i.original_amount, i.amount_due - i.penalty_amount)::numeric AS cuota,
                i.status NOT IN ('PAID', 'REFINANCED', 'PLAN_CHANGE_CANCELLED', 'WRITTEN_OFF') AS open
       ) x ON TRUE
       WHERE l.status = 'ACTIVE'
       GROUP BY l.id, l.capital, l.agreed_total, l.ratio
     ),
     calc AS (
       SELECT p.*,
              LEAST(p.capital, p.cuota_paid * p.ratio)                     AS capital_recovered,
              GREATEST(p.agreed_total - p.capital, 0)                      AS interest_expected,
              LEAST(GREATEST(p.agreed_total - p.capital, 0), p.cuota_paid * (1 - p.ratio))
                                                                           AS interest_collected,
              CASE
                WHEN p.oldest_overdue IS NULL                   THEN 'CURRENT'
                WHEN CURRENT_DATE - p.oldest_overdue <= 30      THEN '1_30'
                WHEN CURRENT_DATE - p.oldest_overdue <= 60      THEN '31_60'
                WHEN CURRENT_DATE - p.oldest_overdue <= 90      THEN '61_90'
                ELSE '90_PLUS'
              END AS bucket
       FROM per_loan p
     ),
     totals AS (
       SELECT COUNT(*)::int                                                         AS active_loans,
              ROUND(COALESCE(SUM(capital), 0), 2)::float8                           AS capital_lent,
              ROUND(COALESCE(SUM(capital_recovered), 0), 2)::float8                 AS capital_recovered,
              ROUND(COALESCE(SUM(capital - capital_recovered), 0), 2)::float8       AS capital_outstanding,
              ROUND(COALESCE(SUM(interest_expected), 0), 2)::float8                 AS interest_expected,
              ROUND(COALESCE(SUM(interest_collected), 0), 2)::float8                AS interest_collected,
              ROUND(COALESCE(SUM(interest_expected - interest_collected), 0), 2)::float8
                                                                                    AS interest_pending,
              ROUND(COALESCE(SUM(penalty_pending), 0), 2)::float8                   AS penalty_pending,
              ROUND(COALESCE(SUM(overdue_pending), 0), 2)::float8                   AS overdue_pending,
              ROUND(COALESCE(SUM(upcoming_30_days), 0), 2)::float8                  AS upcoming_30_days
       FROM calc
     ),
     aging AS (
       SELECT b.ord, b.bucket,
              COUNT(c.id)::int                                                AS loans,
              ROUND(COALESCE(SUM(c.capital - c.capital_recovered), 0), 2)::float8 AS capital
       FROM (VALUES (1, 'CURRENT'), (2, '1_30'), (3, '31_60'), (4, '61_90'), (5, '90_PLUS'))
              AS b(ord, bucket)
       LEFT JOIN calc c ON c.bucket = b.bucket
       GROUP BY b.ord, b.bucket
     )
     SELECT to_jsonb(t) || jsonb_build_object(
              'aging', (SELECT jsonb_agg(jsonb_build_object(
                                   'bucket', a.bucket, 'loans', a.loans, 'capital', a.capital)
                                 ORDER BY a.ord)
                        FROM aging a)
            ) AS portfolio
     FROM totals t`,
  );
  return r.rows[0].portfolio;
};

module.exports = {
  getPeriodSeries,
  getDisbursedTotals,
  getWriteOffTotals,
  getPortfolio,
};
