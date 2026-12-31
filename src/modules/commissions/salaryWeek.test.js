const { getSalaryWeekStart, isValidSalaryWeek } = require('./salaryWeek');

describe('getSalaryWeekStart', () => {
  it.each([
    ['lunes 00:00', '2026-06-08T00:00:00-03:00', '2026-06-08'],
    ['sábado', '2026-06-13T12:00:00-03:00', '2026-06-08'],
    ['domingo 23:30', '2026-06-14T23:30:00-03:00', '2026-06-08'],
    ['lunes siguiente 00:30', '2026-06-15T00:30:00-03:00', '2026-06-15'],
  ])('%s → semana de lunes a domingo en Argentina', (_, instant, monday) => {
    expect(getSalaryWeekStart(new Date(instant))).toBe(monday);
  });

  it('no depende de la zona horaria del proceso (TZ=UTC)', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      jest.isolateModules(() => {
        const week = require('./salaryWeek');
        expect(week.getSalaryWeekStart(new Date('2026-06-14T23:30:00-03:00'))).toBe('2026-06-08');
        expect(week.getSalaryWeekStart(new Date('2026-06-15T00:30:00-03:00'))).toBe('2026-06-15');
      });
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});

describe('isValidSalaryWeek', () => {
  const now = new Date('2026-06-14T23:30:00-03:00');

  it.each(['2026-06-08', '2026-06-01', '2025-12-29', '2000-01-03'])(
    'acepta el lunes %s',
    (value) => {
      expect(isValidSalaryWeek(value, now)).toBe(true);
    },
  );

  it.each([
    '0000-01-03',
    '0001-01-01',
    '1900-01-01',
    '1999-12-27',
    '2026-06-09',
    '2026-06-15',
    '2026-02-30',
    '2026-6-8',
    '2026-06-08T00:00:00Z',
    '',
    null,
    20260608,
    ['2026-06-08'],
    { week: '2026-06-08' },
  ])('rechaza %j', (value) => {
    expect(isValidSalaryWeek(value, now)).toBe(false);
  });
});
