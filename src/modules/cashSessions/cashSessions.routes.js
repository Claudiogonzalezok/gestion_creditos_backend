const { paginationRules } = require('../../utils/pagination');
const router = require('express').Router();
const controller = require('./cashSessions.controller');
const { param, query, body } = require('express-validator');
const { validate } = require('../../middlewares/validate.middleware');
const { authenticate, authorize } = require('../../middlewares/auth.middleware');

router.use(authenticate);
router.use(authorize('ADMIN'));

const idParam = [param('id').isUUID().withMessage('El id debe ser un UUID válido.')];
const declaredArray = body('declared')
  .isArray({ min: 1 })
  .withMessage('declared debe ser un array con al menos un método.')
  .bail()
  // Fix E: un método repetido rompía el índice único de closure_details (500).
  .custom((declared) => {
    const methods = declared.map((d) => d && d.payment_method);
    return new Set(methods).size === methods.length;
  })
  .withMessage('declared no puede repetir payment_method.');
// Solo se concilian efectivo y transferencia; otros métodos se rechazan (#137).
const methodValid = body('declared.*.payment_method')
  .isIn(['CASH', 'TRANSFER'])
  .withMessage('payment_method inválido.');
const declaredAmountValid = body('declared.*.declared_amount')
  .isFloat({ min: 0, max: 99999999 })
  .withMessage('declared_amount debe ser numérico >= 0 y <= 99999999.');

// ── Cajas ──────────────────────────────────────────────────────────────────
router.post(
  '/',
  [
    body('opening_amount')
      .isFloat({ min: 0, max: 99999999 })
      .withMessage('opening_amount debe ser numérico >= 0 y <= 99999999.'),
    body('owner_user_id')
      .optional({ nullable: true })
      .isUUID()
      .withMessage('owner_user_id debe ser UUID.'),
    body('branch_id').optional({ nullable: true }).isUUID().withMessage('branch_id debe ser UUID.'),
    body('observations').optional({ nullable: true }).isString().isLength({ max: 500 }),
  ],
  validate,
  controller.open,
);

router.get('/active', controller.getActive);

// Conversiones efectivo ↔ transferencia (#150). `register_date` se ignora (#119).
router.post(
  '/conversions',
  [
    body('criteria').isIn(['DAILY', 'COMPANY']).withMessage('criteria debe ser DAILY o COMPANY.'),
    body('source_method')
      .isIn(['CASH', 'TRANSFER'])
      .withMessage('source_method debe ser CASH o TRANSFER.'),
    body('amount')
      .isFloat({ gt: 0, max: 99999999 })
      .withMessage('amount debe ser un número mayor a 0 y menor o igual a 99999999.'),
    body('notes')
      .optional({ nullable: true })
      .isString()
      .isLength({ max: 300 })
      .withMessage('notes no puede superar los 300 caracteres.'),
  ],
  validate,
  controller.createConversion,
);

router.get(
  '/',
  [
    ...paginationRules(),
    query('status').optional().isIn(['OPEN', 'PENDING_RECONCILIATION', 'CLOSED']),
    query('owner_user_id').optional().isUUID(),
    query('business_day_id').optional().isUUID(),
    query('business_date').optional().isISO8601(),
    query('branch_id').optional().isUUID(),
  ],
  validate,
  controller.getAll,
);

router.get('/:id', idParam, validate, controller.getById);
router.get('/:id/snapshot', idParam, validate, controller.snapshot);
router.get('/:id/movements', idParam, validate, controller.getMovements);

router.post(
  '/:id/close',
  [...idParam, declaredArray, methodValid, declaredAmountValid],
  validate,
  controller.close,
);

router.post(
  '/:id/mark-pending',
  [...idParam, body('reason').isString().isLength({ min: 3, max: 500 })],
  validate,
  controller.markPending,
);

router.post(
  '/:id/reconcile',
  [...idParam, declaredArray, methodValid, declaredAmountValid],
  validate,
  controller.reconcile,
);

// ── Drops ──────────────────────────────────────────────────────────────────
router.post(
  '/:id/drops',
  [
    ...idParam,
    body('amount')
      .isFloat({ gt: 0, max: 99999999 })
      .withMessage('amount debe ser > 0 y <= 99999999.'),
    body('payment_method').isIn(['CASH', 'TRANSFER']),
    body('destination').optional({ nullable: true }).isString().isLength({ max: 120 }),
    body('destination_account_id')
      .optional({ nullable: true })
      .isUUID()
      .withMessage('destination_account_id debe ser UUID.'),
    body('reason').optional({ nullable: true }).isString().isLength({ max: 500 }),
    body('receipt_reference').optional({ nullable: true }).isString().isLength({ max: 120 }),
  ],
  validate,
  controller.addDrop,
);

router.post(
  '/:id/drops/:dropId/reverse',
  [
    ...idParam,
    param('dropId').isUUID().withMessage('dropId debe ser UUID.'),
    body('reason').isString().isLength({ min: 3, max: 500 }),
  ],
  validate,
  controller.reverseDrop,
);

// ── Ingresos manuales ──────────────────────────────────────────────────────
router.post(
  '/:id/manual-incomes',
  [
    ...idParam,
    body('amount')
      .optional({ nullable: true })
      .isFloat({ gt: 0, max: 99999999 })
      .withMessage('amount debe ser > 0 y <= 99999999.'),
    body('amount_cash')
      .optional({ nullable: true })
      .isFloat({ min: 0, max: 99999999 })
      .withMessage('amount_cash debe ser >= 0 y <= 99999999.'),
    body('amount_transfer')
      .optional({ nullable: true })
      .isFloat({ min: 0, max: 99999999 })
      .withMessage('amount_transfer debe ser >= 0 y <= 99999999.'),
    body('payment_method').optional().isIn(['CASH', 'TRANSFER']),
    body('description')
      .isString()
      .trim()
      .isLength({ min: 3, max: 255 })
      .withMessage('description debe tener entre 3 y 255 caracteres.'),
    body('receipt_reference').optional({ nullable: true }).isString().isLength({ max: 120 }),
    body().custom((b) => {
      const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
      const splitShape = has(b.amount_cash) || has(b.amount_transfer);
      if (splitShape) {
        const transfer = parseFloat(b.amount_transfer) || 0;
        const total = (parseFloat(b.amount_cash) || 0) + transfer;
        if (!(total > 0)) throw new Error('La suma de efectivo y transferencia debe ser > 0.');
        if (transfer > 0 && !has(b.receipt_reference))
          throw new Error('receipt_reference es obligatorio cuando hay monto por transferencia.');
      } else {
        if (!has(b.amount)) throw new Error('amount es obligatorio.');
        if (!has(b.payment_method)) throw new Error('payment_method es obligatorio.');
      }
      return true;
    }),
  ],
  validate,
  controller.addManualIncome,
);

// ── Fondeo desde Caja General (#128) ───────────────────────────────────────
router.post(
  '/:id/funding',
  [
    ...idParam,
    body('amount')
      .isFloat({ gt: 0, max: 99999999 })
      .withMessage('amount debe ser > 0 y <= 99999999.'),
    body('payment_method')
      .isIn(['CASH', 'TRANSFER'])
      .withMessage('payment_method debe ser CASH o TRANSFER.'),
    body('notes')
      .optional({ nullable: true })
      .isString()
      .isLength({ max: 200 })
      .withMessage('notes no puede superar los 200 caracteres.'),
    body('client_request_id')
      .optional({ nullable: true })
      .isUUID()
      .withMessage('client_request_id debe ser UUID.'),
  ],
  validate,
  controller.addFunding,
);

module.exports = router;
