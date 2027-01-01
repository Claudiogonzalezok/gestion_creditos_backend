const express = require('express');
const request = require('supertest');

// uuid@13 es ESM-only y jest (CommonJS) no lo carga.
jest.mock('uuid', () => ({ v4: () => 'uuid-de-prueba' }));

// Rutas, controlador y servicio reales: solo se reemplazan la base y el token.
jest.mock('../../config/db', () => ({ query: jest.fn() }));

jest.mock('./customers.queries', () => ({
  findById: jest.fn(),
  findByDni: jest.fn(),
  findCollectorById: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../middlewares/auth.middleware', () => ({
  ...jest.requireActual('../../middlewares/auth.middleware'),
  authenticate: (req, res, next) => {
    req.user = { id: 'user-1', role: req.get('x-role') };
    next();
  },
}));

const queries = require('./customers.queries');
const router = require('./customers.routes');

const ID = '11111111-1111-4111-8111-111111111111';
const COLLECTOR_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';

describe('PUT /customers/:id — permisos por rol (#237)', () => {
  let app;
  const put = (role, body) => request(app).put(`/customers/${ID}`).set('x-role', role).send(body);

  beforeEach(() => {
    jest.clearAllMocks();
    queries.findById.mockResolvedValue({ id: ID, dni: '30000000', collector_id: COLLECTOR_ID });
    queries.findByDni.mockResolvedValue(null);
    queries.findCollectorById.mockResolvedValue({ id: OTHER_ID });
    queries.update.mockResolvedValue({ id: ID, address: 'Calle Falsa 123' });
    app = express();
    app.use(express.json());
    app.use('/customers', router);
  });

  it.each(['ADMIN', 'SELLER', 'SELLER_COLLECTOR'])(
    '%s edita los datos personales (200)',
    async (role) => {
      const res = await put(role, { full_name: 'Cliente Prueba', phone: '3810000000' });

      expect(res.status).toBe(200);
      expect(res.body.data.address).toBe('Calle Falsa 123');
      expect(queries.update).toHaveBeenCalledWith(
        ID,
        expect.objectContaining({ phone: '3810000000' }),
        'user-1',
      );
      expect(queries.update.mock.calls[0][1].assigned_collector_id).toBeUndefined();
    },
  );

  it.each(['COLLECTOR', 'CLIENT'])('%s recibe 403', async (role) => {
    const res = await put(role, { phone: '3810000000' });

    expect(res.status).toBe(403);
    expect(queries.update).not.toHaveBeenCalled();
  });

  it.each([OTHER_ID, null, ''])(
    'un no-Admin que manda el cobrador %p recibe 403',
    async (value) => {
      const res = await put('SELLER', { phone: '3810000000', assigned_collector_id: value });

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/cobrador/i);
      expect(queries.update).not.toHaveBeenCalled();
    },
  );

  it('un no-Admin puede reenviar el cobrador actual', async () => {
    const res = await put('SELLER_COLLECTOR', { assigned_collector_id: COLLECTOR_ID });

    expect(res.status).toBe(200);
    expect(queries.update.mock.calls[0][1].assigned_collector_id).toBeUndefined();
  });

  it.each([null, ''])(
    'un no-Admin puede mandar %p si el cliente no tiene cobrador',
    async (value) => {
      queries.findById.mockResolvedValue({ id: ID, dni: '30000000', collector_id: null });

      const res = await put('SELLER', { assigned_collector_id: value });

      expect(res.status).toBe(200);
      expect(queries.update.mock.calls[0][1].assigned_collector_id).toBeUndefined();
    },
  );

  it.each([OTHER_ID, null])('el Admin cambia el cobrador a %p', async (value) => {
    const res = await put('ADMIN', { assigned_collector_id: value });

    expect(res.status).toBe(200);
    expect(queries.update).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ assigned_collector_id: value }),
      'user-1',
    );
  });

  it.each(['ADMIN', 'SELLER'])('%s recibe 409 con un DNI de otro cliente', async (role) => {
    queries.findByDni.mockResolvedValue({ id: OTHER_ID });

    const res = await put(role, { dni: '31000000' });

    expect(res.status).toBe(409);
    expect(queries.update).not.toHaveBeenCalled();
  });
});

describe('PUT /customers/:id — validación de nombre, DNI y domicilio (#237)', () => {
  let app;
  const put = (body) => request(app).put(`/customers/${ID}`).set('x-role', 'SELLER').send(body);
  const written = () => queries.update.mock.calls[0][1];

  beforeEach(() => {
    jest.clearAllMocks();
    queries.findById.mockResolvedValue({ id: ID, dni: '30000000', collector_id: null });
    queries.findByDni.mockResolvedValue(null);
    queries.update.mockResolvedValue({ id: ID });
    app = express();
    app.use(express.json());
    app.use('/customers', router);
  });

  describe.each(['full_name', 'dni'])('%s', (field) => {
    it.each(['', '   ', false, true, 0, {}, [], ['31000000']])(
      'rechaza %p (400) sin escribir',
      async (value) => {
        const res = await put({ [field]: value });

        expect(res.status).toBe(400);
        expect(queries.update).not.toHaveBeenCalled();
      },
    );

    // null y omitido conservan el valor guardado (COALESCE).
    it.each([{ [field]: null }, {}])('con %p no cambia el valor (200)', async (body) => {
      const res = await put(body);

      expect(res.status).toBe(200);
      expect(written()[field] ?? null).toBeNull();
    });
  });

  it('acepta un DNI numérico y lo guarda como texto', async () => {
    const res = await put({ dni: 31000000 });

    expect(res.status).toBe(200);
    expect(written().dni).toBe('31000000');
  });

  it('recorta espacios en nombre, DNI y domicilio', async () => {
    const res = await put({
      full_name: ' Cliente Prueba ',
      dni: ' 31000000 ',
      address: ' Calle Falsa 123 ',
    });

    expect(res.status).toBe(200);
    expect(written()).toMatchObject({
      full_name: 'Cliente Prueba',
      dni: '31000000',
      address: 'Calle Falsa 123',
    });
  });

  it.each([false, 0, 123, {}, [], ['Calle Falsa 123']])(
    'rechaza el domicilio %p (400)',
    async (address) => {
      const res = await put({ address });

      expect(res.status).toBe(400);
      expect(queries.update).not.toHaveBeenCalled();
    },
  );

  it.each(['', null])('el domicilio %p lo vacía (200)', async (address) => {
    const res = await put({ address });

    expect(res.status).toBe(200);
    // La query convierte '' y null en NULL.
    expect(written().address === '' || written().address === null).toBe(true);
  });
});
