const { getSalaryWeekStart } = require('./salaryWeek');

describe('getSalaryWeekStart', () => {
  it.each([
    ['lunes 00:00', '2026-06-08T00:00:00-03:00', '2026-06-08'],
    ['sábado', '2026-06-13T12:00:00-03:00', '2026-06-08'],
    ['domingo 23:59', '2026-06-14T23:59:00-03:00', '2026-06-08'],
    ['lunes siguiente', '2026-06-15T00:00:00-03:00', '2026-06-15'],
  ])('%s → semana de pago de lunes a domingo', (_, instant, monday) => {
    expect(getSalaryWeekStart(new Date(instant))).toBe(monday);
  });
});
