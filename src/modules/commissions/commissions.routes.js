const { paginationRules } = require('../../utils/pagination');
const router = require('express').Router();
const controller = require('./commissions.controller');
const { body, param, query } = require('express-validator');
const v = require('../../utils/validators');
const { validate } = require('../../middlewares/validate.middleware');
const { authenticate, authorize } = require('../../middlewares/auth.middleware');

router.use(authenticate);

// Comisiones — Admin ve todas, Vendedor/Cobrador solo las suyas
router.get(
  '/',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  [
    ...v.commissions.listFilters,
    ...paginationRules(),
    query('status')
      .optional()
      .isIn(['PENDING', 'PAID', 'REVERSED'])
      .withMessage('status debe ser PENDING, PAID o REVERSED.'),
    query('user_id').optional().isUUID().withMessage('user_id debe ser un UUID válido.'),
    query('week_start')
      .optional()
      .isISO8601()
      .withMessage('week_start debe ser una fecha válida en formato YYYY-MM-DD.'),
    query('available')
      .optional()
      .isIn(['true', 'false'])
      .withMessage('available debe ser true o false.'),
  ],
  validate,
  controller.getCommissions,
);

// Resumen semanal para liquidación — solo Admin
router.get('/weekly-summary', authorize('ADMIN'), controller.getWeeklySummary);

// Liquidaciones
router.get(
  '/liquidations',
  authorize('ADMIN', 'SELLER', 'COLLECTOR', 'SELLER_COLLECTOR'),
  v.commissions.listLiquidations,
  validate,
  controller.getLiquidations,
);
router.post(
  '/liquidations',
  authorize('ADMIN'),
  v.commissions.createLiquidation,
  validate,
  controller.createLiquidation,
);
router.get(
  '/liquidations/:id',
  authorize('ADMIN'),
  v.commissions.liquidationId,
  validate,
  controller.getLiquidation,
);
router.put(
  '/liquidations/:id',
  authorize('ADMIN'),
  v.commissions.updateLiquidation,
  validate,
  controller.updateLiquidation,
);
router.post(
  '/liquidations/:id/pay',
  authorize('ADMIN'),
  v.commissions.payLiquidation,
  validate,
  controller.payLiquidation,
);
router.patch(
  '/liquidations/:id/cancel',
  authorize('ADMIN'),
  v.commissions.cancelLiquidation,
  validate,
  controller.cancelLiquidation,
);
router.post(
  '/liquidate',
  authorize('ADMIN'),
  v.commissions.liquidate,
  validate,
  controller.liquidate,
);

// Sueldo fijo de cobrador — solo Admin
router.get(
  '/salary/:userId',
  authorize('ADMIN'),
  [param('userId').isUUID().withMessage('El ID de usuario debe ser un UUID válido.')],
  validate,
  controller.getSalary,
);
router.put(
  '/salary/:userId',
  authorize('ADMIN'),
  [
    param('userId').isUUID().withMessage('El ID de usuario debe ser un UUID válido.'),
    body('weekly_amount').custom((val) => {
      const n = parseFloat(val);
      // Debe coincidir con el CHECK salaries_weekly_amount_check (> 0) de la DB.
      if (isNaN(n) || n <= 0) throw new Error('El sueldo semanal debe ser un número mayor a 0.');
      return true;
    }),
  ],
  validate,
  controller.setSalary,
);

module.exports = router;
