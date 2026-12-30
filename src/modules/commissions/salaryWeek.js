const { getWeekBounds } = require('../../utils/creditCalculator');
const { localDate } = require('../../utils/date');

/**
 * Lunes de la semana de PAGO (lunes a domingo): es la semana a la que se imputa
 * el sueldo, sin importar de qué semanas sean las comisiones.
 * Regla sin confirmar con el cliente (#228): si cambia, se cambia solo acá.
 * @param {Date} [date] - momento del pago
 * @returns {string} 'YYYY-MM-DD'
 */
const getSalaryWeekStart = (date = new Date()) => {
  // Mediodía del día calendario local: el día de la semana no depende de la hora.
  const { week_end } = getWeekBounds(new Date(`${localDate(date)}T12:00:00`));
  // Se parte del sábado (fin del día): no se corre de fecha si TZ no está definida.
  const monday = new Date(`${week_end}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - 5);
  return monday.toISOString().slice(0, 10);
};

module.exports = { getSalaryWeekStart };
