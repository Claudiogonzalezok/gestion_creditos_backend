const service = require('./commissions.service');
const { parsePagination, sendList } = require('../../utils/pagination');
const response = require('../../utils/response');

/** Traduce los errores de negocio de las liquidaciones a la respuesta HTTP. */
const handleError = (res, err) => {
  if (err.status === 400) return response.badRequest(res, err.message);
  if (err.status === 403) return response.forbidden(res, err.message);
  if (err.status === 404) return response.notFound(res, err.message);
  if (err.status === 409)
    return response.conflict(res, err.message, err.data ?? null, err.code ?? null);
  return response.serverError(res, err);
};

const getCommissions = async (req, res) => {
  try {
    const { user_id, status, week_start, available } = req.query;
    const filters = {
      userId: user_id,
      status,
      weekStart: week_start,
      available: available === 'true',
      pagination: parsePagination(req.query),
    };
    return sendList(res, await service.getCommissions(filters, req.user));
  } catch (err) {
    return response.serverError(res, err);
  }
};

const getWeeklySummary = async (req, res) => {
  try {
    return response.success(res, await service.getWeeklySummary());
  } catch (err) {
    return response.serverError(res, err);
  }
};

const liquidate = async (req, res) => {
  try {
    const result = await service.liquidate(req.body, req.user.id);
    return response.created(res, result, 'Liquidación ejecutada correctamente.');
  } catch (err) {
    return handleError(res, err);
  }
};

const getLiquidations = async (req, res) => {
  try {
    const { user_id, status, date_from, date_to, include_commissions } = req.query;
    const filters = {
      userId: user_id,
      status,
      dateFrom: date_from,
      dateTo: date_to,
      includeCommissions: include_commissions === 'true',
    };
    const { items, summary } = await service.getLiquidations(filters, req.user);
    // summary solo viene para el Admin; data sigue siendo un array.
    return res.status(200).json({ ok: true, message: 'OK', data: items, summary });
  } catch (err) {
    return handleError(res, err);
  }
};

const getLiquidation = async (req, res) => {
  try {
    return response.success(res, await service.getLiquidation(req.params.id));
  } catch (err) {
    return handleError(res, err);
  }
};

const createLiquidation = async (req, res) => {
  try {
    const result = await service.createLiquidation(req.body, req.user.id);
    return response.created(res, result, 'Liquidación creada correctamente.');
  } catch (err) {
    return handleError(res, err);
  }
};

const updateLiquidation = async (req, res) => {
  try {
    const result = await service.updateLiquidation(req.params.id, req.body);
    return response.success(res, result, 'Liquidación actualizada correctamente.');
  } catch (err) {
    return handleError(res, err);
  }
};

const payLiquidation = async (req, res) => {
  try {
    const result = await service.payPendingLiquidation(req.params.id, req.body, req.user.id);
    return response.success(res, result, 'Liquidación pagada correctamente.');
  } catch (err) {
    return handleError(res, err);
  }
};

const cancelLiquidation = async (req, res) => {
  try {
    const result = await service.cancelLiquidation(req.params.id, req.body.reason, req.user.id);
    return response.success(res, result, 'Liquidación anulada correctamente.');
  } catch (err) {
    return handleError(res, err);
  }
};

const getSalary = async (req, res) => {
  try {
    return response.success(res, await service.getSalary(req.params.userId));
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    return response.serverError(res, err);
  }
};

const setSalary = async (req, res) => {
  try {
    const result = await service.setSalary(req.params.userId, parseFloat(req.body.weekly_amount));
    return response.success(res, result, 'Sueldo actualizado correctamente.');
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    return response.serverError(res, err);
  }
};

module.exports = {
  getCommissions,
  getWeeklySummary,
  liquidate,
  getLiquidations,
  getLiquidation,
  createLiquidation,
  updateLiquidation,
  payLiquidation,
  cancelLiquidation,
  getSalary,
  setSalary,
};
