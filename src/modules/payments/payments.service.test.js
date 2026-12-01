jest.mock('../../config/db', () => ({
  query: jest.fn(),
}));

jest.mock('./payments.queries', () => ({
  lockAndGetPayment: jest.fn(),
  approve: jest.fn(),
  lockAndGetInstallment: jest.fn(),
  updateInstallment: jest.fn(),
  getPendingInstallmentsFrom: jest.fn(),
  shiftInstallmentDates: jest.fn(),
  lockAndGetCredit: jest.fn(),
  countPendingInstallments: jest.fn(),
  settleCredit: jest.fn(),
  findById: jest.fn(),
}));

jest.mock('./cash_movements.queries', () => ({
  create: jest.fn(),
}));

jest.mock('../cashRegister/cashRegister.queries', () => ({
  findByDate: jest.fn(),
}));

jest.mock('../businessDays/businessDays.queries', () => ({
  findDefaultBranch: jest.fn(),
  findActiveJornadaDate: jest.fn(),
  findActiveBusinessDay: jest.fn(),
  isJornadaMutable: jest.fn(),
}));

jest.mock('../cashSessions/cashSessions.queries', () => ({
  findActiveSessionByBusinessDay: jest.fn(),
  lockActiveSessionByBusinessDay: jest.fn(),
  lockActiveSessionForCurrentJornada: jest.fn(),
}));

jest.mock('../collections/collections.queries', () => ({
  updateManagementStatusForActiveTodaySheet: jest.fn().mockResolvedValue(),
}));

jest.mock('../systemConfig/systemConfig.queries', () => ({
  getValue: jest.fn().mockResolvedValue('3'),
}));

jest.mock('../../utils/transaction', () => ({
  withTransaction: jest.fn(),
}));

jest.mock('../../utils/date', () => ({
  localDate: jest.fn(() => '2026-05-01'),
}));

const queries = require('./payments.queries');
const cashMovementsQueries = require('./cash_movements.queries');
const cashRegisterQueries = require('../cashRegister/cashRegister.queries');
const businessDaysQueries = require('../businessDays/businessDays.queries');
const cashSessionsQueries = require('../cashSessions/cashSessions.queries');
const { withTransaction } = require('../../utils/transaction');
const service = require('./payments.service');

describe('payments.service holiday-related behavior', () => {
  const client = { query: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    withTransaction.mockImplementation(async (callback) => callback(client));
    // Devuelve { rows: [] } para cualquier client.query (ej: SELECT status FROM installments)
    client.query.mockResolvedValue({ rows: [] });
    cashRegisterQueries.findByDate.mockResolvedValue(null);
    businessDaysQueries.findDefaultBranch.mockResolvedValue({ id: 'branch-hq' });
    businessDaysQueries.findActiveJornadaDate.mockResolvedValue('2026-05-01');
    businessDaysQueries.findActiveBusinessDay.mockResolvedValue({
      id: 'bday-1',
      business_date: '2026-05-01',
      branch_id: 'branch-hq',
      status: 'OPEN',
    });
    businessDaysQueries.isJornadaMutable.mockResolvedValue(true);
    cashSessionsQueries.lockActiveSessionForCurrentJornada.mockResolvedValue({
      id: 'cs-1',
      business_day_id: 'bday-1',
      owner_user_id: 'admin-1',
      opening_amount: 0,
      status: 'OPEN',
    });
    queries.lockAndGetCredit.mockResolvedValue({ id: 'credit-1', status: 'ACTIVE' });
    queries.countPendingInstallments.mockResolvedValue(1);
    queries.findById.mockResolvedValue({ id: 'payment-1', status: 'APPROVED' });
  });

  // Shape FRESH que devuelve lockAndGetInstallment. Tras el fix de race
  // conditions, _applyPaymentToInstallments usa estos valores (no los del
  // payment.amount_*), así que los mocks deben reflejarlos correctamente.
  const freshInstShape = (overrides = {}) => ({
    id: 'inst-1',
    credit_id: 'credit-1',
    installment_number: 1,
    due_date: '2026-05-04',
    amount_due: 1000,
    amount_paid: 0,
    penalty_amount: 0,
    status: 'OVERDUE',
    payment_frequency: 'WEEKLY',
    ...overrides,
  });

  it('aprueba un cobro aunque la fecha contable sea feriado, usando el due_date ya ajustado de la cuota', async () => {
    queries.lockAndGetPayment.mockResolvedValue({
      id: 'payment-1',
      installment_id: 'inst-1',
      amount_received: 1000,
      amount_cash: 1000,
      amount_transfer: 0,
      payment_method: 'CASH',
      transfer_reference: null,
      status: 'PENDING',
      amount_due: 1000,
      amount_paid: 0,
      installment_number: 1,
      due_date: '2026-05-04',
      credit_id: 'credit-1',
      payment_frequency: 'WEEKLY',
    });
    queries.lockAndGetInstallment.mockResolvedValue(freshInstShape());
    queries.updateInstallment.mockResolvedValue('PAID');
    queries.getPendingInstallmentsFrom.mockResolvedValue([]);

    await service.approve('payment-1', 'admin-1');

    expect(queries.approve).toHaveBeenCalledWith(client, 'payment-1', 'admin-1', 'cs-1');
    expect(queries.shiftInstallmentDates).not.toHaveBeenCalled();
    expect(cashMovementsQueries.create).toHaveBeenCalled();
  });

  it('si un cobro adelanta cuotas, corre fechas restantes tomando como base el due_date ajustado', async () => {
    queries.lockAndGetPayment.mockResolvedValue({
      id: 'payment-1',
      installment_id: 'inst-1',
      amount_received: 2500,
      amount_cash: 2500,
      amount_transfer: 0,
      payment_method: 'CASH',
      transfer_reference: null,
      status: 'PENDING',
      amount_due: 1000,
      amount_paid: 0,
      installment_number: 1,
      due_date: '2026-05-04',
      credit_id: 'credit-1',
      payment_frequency: 'WEEKLY',
    });
    queries.lockAndGetInstallment.mockResolvedValue(freshInstShape());
    queries.updateInstallment.mockResolvedValue('PAID');
    queries.getPendingInstallmentsFrom.mockResolvedValue([
      { id: 'inst-2', amount_due: 1000, amount_paid: 0 },
      // Recibe el excedente parcial (500): todo el cobro queda imputado (#32).
      { id: 'inst-3', amount_due: 1000, amount_paid: 0 },
    ]);
    queries.createPartialAdvancePayment = jest.fn().mockResolvedValue(undefined);
    queries.markInstallmentAsPrepaid = jest.fn().mockResolvedValue(undefined);

    await service.approve('payment-1', 'admin-1');

    expect(queries.shiftInstallmentDates).toHaveBeenCalledWith(
      client,
      'credit-1',
      'WEEKLY',
      '2026-05-04',
    );
  });

  it('no rechaza un cobro exacto por residuos de punto flotante (#32)', async () => {
    // 0.9 - 0.3 - 0.6 en float deja ~1e-16: el cobro cubre exactamente la deuda.
    queries.lockAndGetPayment.mockResolvedValue({
      id: 'payment-1',
      installment_id: 'inst-1',
      amount_received: 0.9,
      amount_cash: 0.9,
      amount_transfer: 0,
      payment_method: 'CASH',
      transfer_reference: null,
      status: 'PENDING',
      amount_due: 0.3,
      amount_paid: 0,
      installment_number: 1,
      due_date: '2026-05-04',
      credit_id: 'credit-1',
      payment_frequency: 'WEEKLY',
    });
    queries.lockAndGetInstallment.mockResolvedValue(freshInstShape({ amount_due: 0.3 }));
    queries.updateInstallment.mockResolvedValue('PAID');
    queries.getPendingInstallmentsFrom.mockResolvedValue([
      { id: 'inst-2', amount_due: 0.6, amount_paid: 0 },
    ]);
    queries.createPartialAdvancePayment = jest.fn().mockResolvedValue(undefined);
    queries.markInstallmentAsPrepaid = jest.fn().mockResolvedValue(undefined);

    await expect(service.approve('payment-1', 'admin-1')).resolves.not.toThrow();
    expect(queries.approve).toHaveBeenCalled();
  });
});
