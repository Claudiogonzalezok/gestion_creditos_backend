const router = require('express').Router();
const controller = require('./credits.controller');
const paymentsController = require('../payments/payments.controller');
const { query } = require('express-validator');
const v = require('../../utils/validators');
const { validate } = require('../../middlewares/validate.middleware');
const { authenticate, authorize } = require('../../middlewares/auth.middleware');

// ── Cotizador público: sin autenticación (CU10) ───────────────
router.get('/simulate/options', controller.getSimulateOptions);
router.get(
  '/simulate/products',
  [
    query('limit')
      .optional()
      .isInt({ min: 1, max: 50 })
      .withMessage('limit debe ser un entero entre 1 y 50.'),
  ],
  validate,
  controller.getSimulateProducts,
);
router.post('/simulate/all', v.credits.simulateAll, validate, controller.simulateAll);
router.post('/simulate', v.credits.simulate, validate, controller.simulate);

// ── Rutas protegidas ──────────────────────────────────────────
router.use(authenticate);

router.get(
  '/',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  [
    query('status')
      .optional()
      .isIn([
        'PENDING_APPROVAL',
        'ACTIVE',
        'SETTLED',
        'REJECTED',
        'EXPIRED',
        'REFINANCED',
        'WRITTEN_OFF',
      ])
      .withMessage(
        'status debe ser PENDING_APPROVAL, ACTIVE, SETTLED, REJECTED, EXPIRED, REFINANCED o WRITTEN_OFF.',
      ),
    query('type').optional().isIn(['SALE', 'LOAN']).withMessage('type debe ser SALE o LOAN.'),
    query('customer_id').optional().isUUID().withMessage('customer_id debe ser un UUID válido.'),
  ],
  validate,
  controller.getAll,
);
router.get(
  '/:id',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.credits.id,
  validate,
  controller.getById,
);

router.post(
  '/',
  authorize('ADMIN', 'SELLER', 'SELLER_COLLECTOR'),
  v.credits.create,
  validate,
  controller.create,
);

router.patch('/:id/approve', authorize('ADMIN'), v.credits.approve, validate, controller.approve);
router.patch('/:id/reject', authorize('ADMIN'), v.credits.reject, validate, controller.reject);
router.patch(
  '/:id/seller',
  authorize('ADMIN'),
  v.credits.changeSeller,
  validate,
  controller.changeSeller,
);
router.patch(
  '/:id/early-settlement',
  authorize('ADMIN'),
  v.credits.earlySettlement,
  validate,
  controller.earlySettlement,
);
router.post(
  '/:id/refinance',
  authorize('ADMIN'),
  v.credits.refinance,
  validate,
  controller.refinance,
);

// Vista previa del plan antes de aprobar (#216) — solo ADMIN, solo lectura
router.get(
  '/:id/approval-preview',
  authorize('ADMIN'),
  v.credits.id,
  validate,
  controller.approvalPreview,
);

// Cambio de plan — Etapa 1: simulación previa (solo ADMIN, solo lectura)
router.get(
  '/:id/plan-change/simulate',
  authorize('ADMIN'),
  v.credits.id,
  validate,
  controller.planChangeSimulate,
);
// Cambio de plan — Etapa 2: ejecución (solo ADMIN, sin doble aprobación)
router.post(
  '/:id/plan-change',
  authorize('ADMIN'),
  v.credits.planChange,
  validate,
  controller.planChangeExecute,
);

// Castigo de crédito (write off) — solo ADMIN
router.post(
  '/:id/write-off',
  authorize('ADMIN'),
  v.credits.writeOff,
  validate,
  controller.writeOff,
);

// Renovación de préstamo de una sola cuota (cobra el interés y corre el
// vencimiento un período; el capital no cambia) — solo ADMIN
router.post('/:id/renew', authorize('ADMIN'), v.credits.renew, validate, controller.renew);

// Cotización de renovación (¿es renovable? interés + mora). La usa la planilla del
// cobrador y el detalle del admin — solo lectura.
router.get(
  '/:id/renewal-quote',
  authorize('ADMIN', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.credits.id,
  validate,
  controller.renewalQuote,
);

// Historial de cobros aprobados del crédito
router.get(
  '/:creditId/payments',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  [
    require('express-validator')
      .param('creditId')
      .isUUID()
      .withMessage('creditId debe ser un UUID válido.'),
  ],
  validate,
  paymentsController.getByCredit,
);

module.exports = router;
