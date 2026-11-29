// #130 — commission_week_close_day usa escala ISO (1=lunes … 7=domingo) y el
// job la comparaba contra Date.getDay() (0=domingo): con domingo nunca corría.

jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/cronLogger', () => ({
  runWithLogging: jest.fn((name, fn) => fn()),
  ts: () => '',
}));
jest.mock('../modules/systemConfig/systemConfig.queries', () => ({
  getValue: jest.fn(),
}));

const pool = require('../config/db');
const { getValue } = require('../modules/systemConfig/systemConfig.queries');
const { closeWeeklyCycle } = require('./weeklyCommissionCycle.job');

// 2026-11-29 es domingo; 2026-11-28 es sábado.
const SUNDAY = new Date(2026, 10, 29, 23, 59);
const SATURDAY = new Date(2026, 10, 28, 23, 59);

describe('weeklyCommissionCycle.job — día de cierre ISO', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.query.mockResolvedValue({ rows: [] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const runOn = async (date, closeDay) => {
    jest.useFakeTimers({ now: date });
    getValue.mockResolvedValue(String(closeDay));
    return closeWeeklyCycle();
  };

  it('domingo con close_day = 7: corre el cierre', async () => {
    const result = await runOn(SUNDAY, 7);
    expect(result.metadata.skipped).toBeUndefined();
    expect(pool.query).toHaveBeenCalled();
  });

  it('sábado con close_day = 6: corre el cierre', async () => {
    const result = await runOn(SATURDAY, 6);
    expect(result.metadata.skipped).toBeUndefined();
    expect(pool.query).toHaveBeenCalled();
  });

  it('domingo con close_day = 6: no corre', async () => {
    const result = await runOn(SUNDAY, 6);
    expect(result.metadata.skipped).toBe('not_close_day');
    expect(pool.query).not.toHaveBeenCalled();
  });
});
