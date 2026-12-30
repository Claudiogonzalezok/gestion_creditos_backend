jest.mock('./customers.queries', () => ({
  findById: jest.fn(),
  findByDni: jest.fn(),
  findCollectorById: jest.fn(),
  findAll: jest.fn(),
  findWizardSummaryById: jest.fn(),
  update: jest.fn(),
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
    expect(queries.update).toHaveBeenCalledWith('c1', expect.objectContaining({ dni: '22222222' }));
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
});
