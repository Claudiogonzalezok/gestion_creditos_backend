// Semana del sueldo (lunes a domingo, en hora de Argentina). Es el único lugar
// donde se calcula; no depende de la zona horaria del proceso.

const TIME_ZONE = 'America/Argentina/Buenos_Aires';

const toYmd = (date) => date.toISOString().slice(0, 10);

/**
 * Lunes de la semana que contiene el momento dado.
 * @param {Date} [date]
 * @returns {string} 'YYYY-MM-DD'
 */
const getSalaryWeekStart = (date = new Date()) => {
  const day = new Date(`${date.toLocaleDateString('en-CA', { timeZone: TIME_ZONE })}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return toYmd(day);
};

/**
 * true si el valor es una semana elegible: un lunes real no posterior a la
 * semana actual.
 * @param {*} value - 'YYYY-MM-DD'
 * @param {Date} [now]
 * @returns {boolean}
 */
const isValidSalaryWeek = (value, now = new Date()) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || toYmd(day) !== value) return false;
  return day.getUTCDay() === 1 && value <= getSalaryWeekStart(now);
};

module.exports = { getSalaryWeekStart, isValidSalaryWeek };
