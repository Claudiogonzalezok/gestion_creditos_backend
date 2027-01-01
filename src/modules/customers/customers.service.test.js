jest.mock('./customers.queries', () => ({
  findById: jest.fn(),
  findByDni: jest.fn(),
  findCollectorById: jest.fn(),
  findAll: jest.fn(),
  findWizardSummaryById: jest.fn(),
  update: jest.fn(),
  enablePortal: jest.fn(),
  disablePortal: jest.fn(),
  resetPortalPassword: jest.fn(),
  unlockPortal: jest.fn(),
}));

jest.mock('../../config/db', () => ({ query: jest.fn() }));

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

const admin = { id: 'admin-1', role: 'ADMIN' };

describe('customers.service update — edición de DNI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const existing = { id: 'c1', dni: '11111111', collector_id: null };

  it('rechaza (409) si el DNI nuevo ya pertenece a otro cliente', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.findByDni.mockResolvedValue({ id: 'c2' });

    await expect(service.update('c1', { dni: '22222222' }, admin)).rejects.toMatchObject({
      status: 409,
    });

    expect(queries.update).not.toHaveBeenCalled();
  });

  it('permite cambiar el DNI cuando es único', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.findByDni.mockResolvedValue(null);
    queries.update.mockResolvedValue({ id: 'c1', dni: '22222222' });

    await service.update('c1', { dni: '22222222' }, admin);

    expect(queries.findByDni).toHaveBeenCalledWith('22222222');
    // El tercer argumento es quién edita: queda en el registro del DNI (#235).
    expect(queries.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ dni: '22222222' }),
      admin.id,
    );
  });

  it('no valida unicidad si el DNI no cambió', async () => {
    queries.findById.mockResolvedValue(existing);
    queries.update.mockResolvedValue({ id: 'c1', dni: '11111111' });

    await service.update('c1', { dni: '11111111', full_name: 'Nuevo Nombre' }, admin);

    expect(queries.findByDni).not.toHaveBeenCalled();
    expect(queries.update).toHaveBeenCalled();
  });

  it('rechaza (404) si el cliente no existe', async () => {
    queries.findById.mockResolvedValue(null);

    await expect(service.update('missing', { dni: '22222222' }, admin)).rejects.toMatchObject({
      status: 404,
    });

    expect(queries.update).not.toHaveBeenCalled();
  });
});

describe('customers.service — visibilidad y campos ocultos por rol (#237)', () => {
  const collector = { id: 'u1', role: 'COLLECTOR' };
  const mixed = { id: 'u2', role: 'SELLER_COLLECTOR' };
  const own = { id: 'c1', dni: '11111111', collector_id: 'u1', address: 'Calle Falsa 123' };

  beforeEach(() => {
    jest.clearAllMocks();
    queries.findById.mockResolvedValue(own);
    queries.findWizardSummaryById.mockResolvedValue({ ...own, overdue_installments: 0 });
    queries.findAll.mockResolvedValue([own]);
    queries.update.mockResolvedValue(own);
  });

  it('SELLER_COLLECTOR ve el domicilio en listado, detalle y wizard', async () => {
    const [listed] = await service.getAll({}, mixed);

    expect(listed.address).toBe(own.address);
    expect((await service.getById('c1', mixed)).address).toBe(own.address);
    expect((await service.getWizardSummary('c1', mixed)).address).toBe(own.address);
  });

  it('COLLECTOR no ve el domicilio', async () => {
    const [listed] = await service.getAll({}, collector);

    expect(listed).not.toHaveProperty('address');
    expect(await service.getById('c1', collector)).not.toHaveProperty('address');
    expect(await service.getWizardSummary('c1', collector)).not.toHaveProperty('address');
  });

  it.each([null, '', 'Otra 1'])(
    'update rechaza (403) que un COLLECTOR escriba el domicilio %p',
    async (address) => {
      await expect(service.update('c1', { address }, collector)).rejects.toMatchObject({
        status: 403,
      });

      expect(queries.update).not.toHaveBeenCalled();
    },
  );

  it('la respuesta de update no incluye campos ocultos para el rol', async () => {
    const result = await service.update('c1', { phone: '3810000000' }, collector);

    expect(result).not.toHaveProperty('address');
  });

  it('SELLER_COLLECTOR edita el domicilio', async () => {
    await service.update('c1', { address: 'Otra 1' }, mixed);

    expect(queries.update).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({ address: 'Otra 1' }),
      mixed.id,
    );
  });

  it('update responde 404 sobre un cliente que el usuario no ve', async () => {
    queries.findById.mockResolvedValue({ ...own, collector_id: 'otro' });

    await expect(service.update('c1', { phone: '3810000000' }, collector)).rejects.toMatchObject({
      status: 404,
    });

    expect(queries.update).not.toHaveBeenCalled();
  });
});

describe('customers.queries update — campos omitidos (#237)', () => {
  it('no toca el cobrador asignado si el campo no viene', async () => {
    const pool = require('../../config/db');
    pool.query.mockResolvedValue({ rows: [{ id: 'c1' }] });
    const realQueries = jest.requireActual('./customers.queries');

    await realQueries.update('c1', { phone: '3810000000' });

    const params = pool.query.mock.calls[0][1];
    // $9 = "se envió el cobrador"; false conserva el valor guardado.
    expect(params[8]).toBe(false);
    expect(params[9]).toBeNull();
  });

  it('manda quién edita como $12, para el registro del DNI (#235)', async () => {
    const pool = require('../../config/db');
    pool.query.mockClear();
    pool.query.mockResolvedValue({ rows: [{ id: 'c1' }] });
    const realQueries = jest.requireActual('./customers.queries');

    await realQueries.update('c1', { dni: '22222222' }, 'admin-1');

    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('INSERT INTO customer_dni_changes');
    expect(params[1]).toBe('22222222');
    expect(params[11]).toBe('admin-1');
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
