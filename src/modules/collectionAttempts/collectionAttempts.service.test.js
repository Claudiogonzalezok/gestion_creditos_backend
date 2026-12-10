// Gestión Administrativa de Cuotas — visita programada (SCHEDULED_VISIT).
// Cubre el path nuevo del admin sin tocar el flujo del cobrador
// (NO_PAYMENT/NOT_FOUND), que debe seguir disparando el hook de planilla.

jest.mock('../../config/db', () => ({ query: jest.fn() }));
jest.mock('./collectionAttempts.queries', () => ({
  create: jest.fn(),
  findCoverageOwner: jest.fn(),
  countVisitCoverage: jest.fn(),
}));
jest.mock('../collections/collections.queries', () => ({
  pendingCoversBalance: jest.fn(() => 'FALSE'),
  updateManagementStatusForActiveTodaySheet: jest.fn(),
  recalcManagementStatusForActiveTodaySheet: jest.fn(),
}));
// create corre en transacción (#49): el client es un objeto opaco del mock.
const TX_CLIENT = { tx: true };
jest.mock('../../utils/transaction', () => ({
  withTransaction: jest.fn((cb) => cb({ tx: true })),
}));

const pool = require('../../config/db');
const queries = require('./collectionAttempts.queries');
const collectionsQueries = require('../collections/collections.queries');
const service = require('./collectionAttempts.service');

const ADMIN = { id: 'admin-1', role: 'ADMIN' };
const COLLECTOR = { id: 'col-1', role: 'COLLECTOR' };
const SELLER = { id: 'sel-1', role: 'SELLER' };
const SELLER_COLLECTOR = { id: 'selcol-1', role: 'SELLER_COLLECTOR' };

/** Configura el SELECT de la cuota que hace el service al inicio de create(). */
const mockInstallment = (overrides = {}) => {
  pool.query.mockResolvedValueOnce({
    rows: [
      {
        id: 'inst-1',
        installment_status: 'OVERDUE',
        credit_id: 'c1',
        credit_status: 'ACTIVE',
        assigned_collector_id: 'col-1',
        today_date: '2026-06-23',
        tomorrow_date: '2026-06-24',
        ...overrides,
      },
    ],
  });
};

describe('collectionAttempts.create — SCHEDULED_VISIT (gestión admin)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rechaza con 403 si el rol es COLLECTOR (cobrador puro no programa)', async () => {
    await expect(
      service.create({ installment_id: 'inst-1', attempt_type: 'SCHEDULED_VISIT' }, COLLECTOR),
    ).rejects.toMatchObject({ status: 403 });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rechaza con 409 si la cuota está PAID', async () => {
    mockInstallment({ installment_status: 'PAID' });
    await expect(
      service.create(
        {
          installment_id: 'inst-1',
          attempt_type: 'SCHEDULED_VISIT',
          next_visit_date: '2026-06-30',
          notes: 'Cliente llamó',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('rechaza con 422 si falta la fecha de visita', async () => {
    mockInstallment();
    await expect(
      service.create(
        {
          installment_id: 'inst-1',
          attempt_type: 'SCHEDULED_VISIT',
          notes: 'Cliente llamó',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('rechaza con 422 si la fecha de visita es anterior a hoy', async () => {
    mockInstallment();
    await expect(
      service.create(
        {
          installment_id: 'inst-1',
          attempt_type: 'SCHEDULED_VISIT',
          next_visit_date: '2026-06-01',
          notes: 'Cliente llamó',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('rechaza con 422 si falta la observación', async () => {
    mockInstallment();
    await expect(
      service.create(
        {
          installment_id: 'inst-1',
          attempt_type: 'SCHEDULED_VISIT',
          next_visit_date: '2026-06-30',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('imputa al cobrador asignado, registra created_by=admin y NO toca el management_status del día', async () => {
    mockInstallment({ assigned_collector_id: 'col-1' });
    queries.create.mockResolvedValue({ id: 'att-1' });

    const res = await service.create(
      {
        installment_id: 'inst-1',
        attempt_type: 'SCHEDULED_VISIT',
        next_visit_date: '2026-06-30',
        notes: 'Cliente pasa a pagar el lunes',
      },
      ADMIN,
    );

    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({
        installmentId: 'inst-1',
        collectorId: 'col-1', // cobrador asignado, no el admin
        createdBy: 'admin-1',
        attemptType: 'SCHEDULED_VISIT',
        nextVisitDate: '2026-06-30',
        notes: 'Cliente pasa a pagar el lunes',
      }),
      TX_CLIENT,
    );
    // La visita futura NO es gestión del día → no debe tocar la planilla.
    expect(collectionsQueries.updateManagementStatusForActiveTodaySheet).not.toHaveBeenCalled();
    expect(res).toEqual({ id: 'att-1' });
  });

  it('si el cliente no tiene cobrador asignado, la visita queda a nombre del admin', async () => {
    mockInstallment({ assigned_collector_id: null });
    queries.create.mockResolvedValue({ id: 'att-2' });

    await service.create(
      {
        installment_id: 'inst-1',
        attempt_type: 'SCHEDULED_VISIT',
        next_visit_date: '2026-06-30',
        notes: 'Sin cobrador asignado',
      },
      ADMIN,
    );

    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({ collectorId: 'admin-1', createdBy: 'admin-1' }),
      TX_CLIENT,
    );
  });

  it('un VENDEDOR puede programar: se imputa al cobrador asignado y created_by=vendedor', async () => {
    mockInstallment({ assigned_collector_id: 'col-1' });
    queries.create.mockResolvedValue({ id: 'att-5' });

    await service.create(
      {
        installment_id: 'inst-1',
        attempt_type: 'SCHEDULED_VISIT',
        next_visit_date: '2026-06-30',
        notes: 'El cliente me avisó en la calle',
      },
      SELLER,
    );

    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({ collectorId: 'col-1', createdBy: 'sel-1' }),
      TX_CLIENT,
    );
    expect(collectionsQueries.updateManagementStatusForActiveTodaySheet).not.toHaveBeenCalled();
  });

  it('un MIXTO puede programar sobre un cliente que NO es de su cartera (exención de cartera)', async () => {
    mockInstallment({ assigned_collector_id: 'col-9' });
    queries.create.mockResolvedValue({ id: 'att-6' });

    await service.create(
      {
        installment_id: 'inst-1',
        attempt_type: 'SCHEDULED_VISIT',
        next_visit_date: '2026-06-30',
        notes: 'Cliente de otra cartera me avisó',
      },
      SELLER_COLLECTOR,
    );

    // No lanza 403 por cartera; la visita se imputa al cobrador asignado real.
    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({ collectorId: 'col-9', createdBy: 'selcol-1' }),
      TX_CLIENT,
    );
  });
});

describe('collectionAttempts.create — compat flujo cobrador (NO_PAYMENT)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('NO_PAYMENT sigue disparando el hook de management_status del día', async () => {
    mockInstallment({ assigned_collector_id: 'col-1' });
    queries.create.mockResolvedValue({ id: 'att-3' });

    await service.create(
      {
        installment_id: 'inst-1',
        attempt_type: 'NO_PAYMENT',
        reason: 'No tenía el dinero',
        next_visit_date: '2026-06-30',
      },
      COLLECTOR,
    );

    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({ collectorId: 'col-1', attemptType: 'NO_PAYMENT' }),
      TX_CLIENT,
    );
    expect(collectionsQueries.updateManagementStatusForActiveTodaySheet).toHaveBeenCalledWith(
      'col-1',
      'inst-1',
      'NO_PAYMENT',
      TX_CLIENT,
    );
  });

  it('NOT_FOUND agenda automáticamente la próxima visita para el día siguiente', async () => {
    mockInstallment({ assigned_collector_id: 'col-1' });
    queries.create.mockResolvedValue({ id: 'att-4' });

    await service.create({ installment_id: 'inst-1', attempt_type: 'NOT_FOUND' }, COLLECTOR);

    // La fecha se fija automáticamente al día siguiente (tomorrow_date), sin que
    // el cobrador la ingrese.
    expect(queries.create).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptType: 'NOT_FOUND',
        nextVisitDate: '2026-06-24',
      }),
      TX_CLIENT,
    );
    // Sigue reflejando la gestión del día en la planilla.
    expect(collectionsQueries.updateManagementStatusForActiveTodaySheet).toHaveBeenCalledWith(
      'col-1',
      'inst-1',
      'NOT_FOUND',
      TX_CLIENT,
    );
  });
});

describe('collectionAttempts.create — visita con pre-carga pendiente total (#220)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rechaza con 409 si la cuota tiene una pre-carga PENDING y no registra nada', async () => {
    mockInstallment({ pending_covers_balance: true });
    await expect(
      service.create(
        {
          installment_id: 'inst-1',
          attempt_type: 'SCHEDULED_VISIT',
          next_visit_date: '2026-06-30',
          notes: 'Cliente llamó',
        },
        ADMIN,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(queries.create).not.toHaveBeenCalled();
  });
});

describe('collectionAttempts.getVisitCoverage (#222)', () => {
  beforeEach(() => jest.clearAllMocks());

  const COUNTS = {
    visit_date: '2026-06-30',
    overdue_installments: 2,
    credits_count: 2,
  };

  it('404 si la cuota no existe', async () => {
    queries.findCoverageOwner.mockResolvedValueOnce(null);
    await expect(
      service.getVisitCoverage({ installment_id: 'x', date: '2026-06-30' }, ADMIN),
    ).rejects.toMatchObject({ status: 404 });
    expect(queries.countVisitCoverage).not.toHaveBeenCalled();
  });

  it('403 si el cobrador consulta un cliente de otra cartera', async () => {
    queries.findCoverageOwner.mockResolvedValueOnce({ assigned_collector_id: 'otro' });
    await expect(
      service.getVisitCoverage({ installment_id: 'inst-1', date: '2026-06-30' }, COLLECTOR),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('el cobrador consulta su cartera', async () => {
    queries.findCoverageOwner.mockResolvedValueOnce({ assigned_collector_id: 'col-1' });
    queries.countVisitCoverage.mockResolvedValueOnce(COUNTS);
    await expect(
      service.getVisitCoverage({ installment_id: 'inst-1', date: '2026-06-30' }, COLLECTOR),
    ).resolves.toEqual(COUNTS);
    expect(queries.countVisitCoverage).toHaveBeenCalledWith('inst-1', '2026-06-30');
  });

  it('admin, vendedor y mixto consultan cualquier cliente', async () => {
    for (const user of [ADMIN, SELLER, SELLER_COLLECTOR]) {
      queries.findCoverageOwner.mockResolvedValueOnce({ assigned_collector_id: 'otro' });
      queries.countVisitCoverage.mockResolvedValueOnce(COUNTS);
      await expect(
        service.getVisitCoverage({ installment_id: 'inst-1', date: '2026-06-30' }, user),
      ).resolves.toEqual(COUNTS);
    }
  });
});
