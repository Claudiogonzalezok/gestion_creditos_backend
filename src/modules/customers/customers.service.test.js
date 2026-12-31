jest.mock('./customers.queries', () => ({
  findById: jest.fn(),
  findByDni: jest.fn(),
  findCollectorById: jest.fn(),
  update: jest.fn(),
  findWizardSummaryById: jest.fn(),
  enablePortal: jest.fn(),
  disablePortal: jest.fn(),
  resetPortalPassword: jest.fn(),
  unlockPortal: jest.fn(),
}));

jest.mock('../systemConfig/systemConfig.queries', () => ({
  getValue: jest.fn(),
}));

jest.mock('../notifications/notifications.service', () => ({
  notify: jest.fn(),
}));

jest.mock('../notifications/notifications.queries', () => ({
  getActiveAdminUserIds: jest.fn(),
}));

const queries = require('./customers.queries');
const service = require('./customers.service');

describe('customers.service update — edición de DNI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const existing = { id: 'c1', dni: '11111111', collector_id: null };

  it('rechaza (409) si el DNI nuevo ya pertenece a otro cliente', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.findByDni.mockResolvedValue({ id: 'c2' });

    await expect(service.update('c1', { dni: '22222222' })).rejects.toMatchObject({ status: 409 });

    expect(queries.update).not.toHaveBeenCalled();
  });

  it('permite cambiar el DNI cuando es único', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.findByDni.mockResolvedValue(null);
    queries.update.mockResolvedValue({ id: 'c1', dni: '22222222' });

    await service.update('c1', { dni: '22222222' });

    expect(queries.findByDni).toHaveBeenCalledWith('22222222');
    expect(queries.update).toHaveBeenCalledWith('c1', expect.objectContaining({ dni: '22222222' }));
  });

  it('no valida unicidad si el DNI no cambió', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.update.mockResolvedValue({ id: 'c1', dni: '11111111' });

    await service.update('c1', { dni: '11111111', full_name: 'Nuevo Nombre' });

    expect(queries.findByDni).not.toHaveBeenCalled();
    expect(queries.update).toHaveBeenCalled();
  });

  it('rechaza (404) si el cliente no existe', async () => {
    queries.findById.mockResolvedValue(null);

    await expect(service.update('missing', { dni: '22222222' })).rejects.toMatchObject({
      status: 404,
    });

    expect(queries.update).not.toHaveBeenCalled();
  });
});

describe('customers.service — visibilidad y portal por rol', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  const me = 'user-me';
  const other = 'user-other';
  const asRole = (role) => ({ id: me, role });
  const customerFor = (collector_id, state) => ({
    id: 'c1',
    collector_id,
    status: 'ACTIVE',
    ...state,
  });

  const ACTIONS = [
    {
      name: 'enablePortal',
      ok: { portal_enabled: false },
      conflict: { portal_enabled: true },
      returnsPassword: true,
    },
    {
      name: 'disablePortal',
      ok: { portal_enabled: true },
      conflict: { portal_enabled: false },
    },
    {
      name: 'resetPortalPassword',
      ok: { portal_enabled: true },
      conflict: { portal_enabled: false },
      returnsPassword: true,
    },
    {
      name: 'unlockPortal',
      ok: { portal_locked_at: new Date() },
      conflict: { portal_locked_at: null },
    },
  ];

  describe.each(ACTIONS)('$name', ({ name, ok, conflict, returnsPassword }) => {
    const expectSuccess = async (role, collectorId) => {
      queries.findById.mockResolvedValue(customerFor(collectorId, ok));
      queries[name].mockResolvedValue(true);

      const result = await service[name]('c1', asRole(role));

      expect(queries[name]).toHaveBeenCalledTimes(1);
      expect(queries[name].mock.calls[0][0]).toBe('c1');
      expect(queries[name].mock.calls[0].at(-1)).toBe(me);
      if (returnsPassword) {
        expect(result.tempPassword).toEqual(expect.any(String));
        const hash = queries[name].mock.calls[0][1];
        expect(hash).toEqual(expect.any(String));
        expect(hash).not.toBe(result.tempPassword);
      }
    };

    const expectNotFound = async (role, customer) => {
      queries.findById.mockResolvedValue(customer);

      await expect(service[name]('c1', asRole(role))).rejects.toMatchObject({
        status: 404,
      });
      expect(queries[name]).not.toHaveBeenCalled();
    };

    it.each(['ADMIN', 'SELLER', 'SELLER_COLLECTOR'])(
      '%s opera sobre un cliente asignado a otro',
      (role) => expectSuccess(role, other),
    );

    it('COLLECTOR opera sobre su cliente', () => expectSuccess('COLLECTOR', me));

    it('COLLECTOR recibe 404 con el cliente de otro cobrador', () =>
      expectNotFound('COLLECTOR', customerFor(other, ok)));

    it('COLLECTOR recibe 404 con un cliente sin cobrador', () =>
      expectNotFound('COLLECTOR', customerFor(null, ok)));

    it('el 404 prevalece sobre el 409 en un cliente ajeno', () =>
      expectNotFound('COLLECTOR', customerFor(other, conflict)));

    it('rechaza (404) si el cliente no existe', () => expectNotFound('ADMIN', null));
  });

  it('enablePortal rechaza (409) si otra llamada habilitó el portal primero', async () => {
    queries.findById.mockResolvedValue(customerFor(other, { portal_enabled: false }));
    queries.enablePortal.mockResolvedValue(false);

    // rejects garantiza además que no se devuelve ninguna tempPassword.
    await expect(service.enablePortal('c1', asRole('ADMIN'))).rejects.toEqual({
      status: 409,
      message: 'El portal ya está habilitado para este cliente.',
    });
  });

  describe.each([
    ['getById', 'findById'],
    ['getWizardSummary', 'findWizardSummaryById'],
  ])('%s', (name, query) => {
    it('COLLECTOR recibe 404 con un cliente ajeno', async () => {
      queries[query].mockResolvedValue(customerFor(other));

      await expect(service[name]('c1', asRole('COLLECTOR'))).rejects.toMatchObject({ status: 404 });
    });

    it('COLLECTOR ve su cliente', async () => {
      queries[query].mockResolvedValue(customerFor(me));

      await expect(service[name]('c1', asRole('COLLECTOR'))).resolves.toMatchObject({ id: 'c1' });
    });
  });
});
