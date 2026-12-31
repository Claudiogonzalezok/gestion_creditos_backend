const router = require('express').Router();
const controller = require('./customers.controller');
const v = require('../../utils/validators');
const { query } = require('express-validator');
const { validate } = require('../../middlewares/validate.middleware');
const { authenticate, authorize } = require('../../middlewares/auth.middleware');

router.use(authenticate);

// Lectura — Admin, Vendedor y Cobrador
router.get(
  '/',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  [
    query('status').optional().isIn(['ACTIVE', 'INACTIVE']).withMessage('status inválido.'),
    query('collector_id').optional().isUUID().withMessage('collector_id debe ser un UUID válido.'),
    query('include_summary')
      .optional()
      .isIn(['true', 'false'])
      .withMessage('include_summary debe ser true o false.'),
  ],
  validate,
  controller.getAll,
);
router.get(
  '/:id',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.getById,
);
router.get(
  '/:id/wizard-summary',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.getWizardSummary,
);

// Alta — Admin, Vendedor y Vendedor-Cobrador
router.post(
  '/',
  authorize('ADMIN', 'SELLER', 'SELLER_COLLECTOR'),
  v.customers.create,
  validate,
  controller.create,
);

// Edición — Admin, Vendedor y Vendedor-Cobrador (cobrador asignado: solo Admin)
router.put(
  '/:id',
  authorize('ADMIN', 'SELLER', 'SELLER_COLLECTOR'),
  v.customers.update,
  validate,
  controller.update,
);

// Activación / desactivación — solo Admin
router.patch(
  '/:id/deactivate',
  authorize('ADMIN'),
  v.customers.id,
  validate,
  controller.deactivate,
);
router.patch('/:id/activate', authorize('ADMIN'), v.customers.id, validate, controller.activate);

// Portal público — todos los roles internos que ven clientes (un COLLECTOR puro
// solo gestiona sus clientes asignados)
router.patch(
  '/:id/enable-portal',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.enablePortal,
);
router.patch(
  '/:id/disable-portal',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.disablePortal,
);
router.patch(
  '/:id/reset-portal-password',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.resetPortalPassword,
);
router.patch(
  '/:id/unlock-portal',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.customers.id,
  validate,
  controller.unlockPortal,
);

module.exports = router;
