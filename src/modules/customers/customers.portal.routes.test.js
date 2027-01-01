const express = require('express');
const request = require('supertest');

jest.mock('../../config/db', () => ({ query: jest.fn() }));
// uuid es ESM puro y Jest no lo transforma; authorize no usa JWT.
jest.mock('../../utils/jwt', () => ({}));

jest.mock('./customers.service', () => ({
  enablePortal: jest.fn(),
  disablePortal: jest.fn(),
  resetPortalPassword: jest.fn(),
  unlockPortal: jest.fn(),
  deactivate: jest.fn(),
  activate: jest.fn(),
}));

// authorize es el real; solo se reemplaza la autenticación.
jest.mock('../../middlewares/auth.middleware', () => {
  const actual = jest.requireActual('../../middlewares/auth.middleware');
  return {
    ...actual,
    authenticate: (req, res, next) => {
      req.user = {
        id: '11111111-1111-4111-8111-111111111111',
        role: req.headers['x-test-role'],
      };
      next();
    },
  };
});

const service = require('./customers.service');
const router = require('./customers.routes');

const CUSTOMER_ID = '550e8400-e29b-41d4-a716-446655440000';
const USER_ID = '11111111-1111-4111-8111-111111111111';

const app = express();
app.use(express.json());
app.use('/customers', router);

const patch = (path, role) =>
  request(app).patch(`/customers/${CUSTOMER_ID}/${path}`).set('x-test-role', role);

const PORTAL_ACTIONS = [
  ['enable-portal', 'enablePortal'],
  ['disable-portal', 'disablePortal'],
  ['reset-portal-password', 'resetPortalPassword'],
  ['unlock-portal', 'unlockPortal'],
];

describe.each(PORTAL_ACTIONS)('customers.routes — PATCH /:id/%s', (path, fn) => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it.each(['ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'])(
    'permite el rol %s y pasa el usuario al servicio',
    async (role) => {
      const res = await patch(path, role);

      expect(res.status).toBe(200);
      expect(service[fn]).toHaveBeenCalledWith(CUSTOMER_ID, {
        id: USER_ID,
        role,
      });
    },
  );

  it.each(['CLIENT', 'CASHIER'])('rechaza (403) el rol %s', async (role) => {
    const res = await patch(path, role);

    expect(res.status).toBe(403);
    expect(service[fn]).not.toHaveBeenCalled();
  });

  it.each([404, 409])('responde %i cuando el servicio lo lanza', async (status) => {
    service[fn].mockRejectedValue({ status, message: 'Error de prueba.' });

    const res = await patch(path, 'COLLECTOR');

    expect(res.status).toBe(status);
    expect(res.body.message).toBe('Error de prueba.');
  });
});

describe('customers.routes — activate y deactivate siguen siendo solo Admin', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe.each(['SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'])('rol %s', (role) => {
    it.each(['deactivate', 'activate'])('PATCH /:id/%s → 403', async (action) => {
      const res = await patch(action, role);

      expect(res.status).toBe(403);
      expect(service[action]).not.toHaveBeenCalled();
    });
  });
});
