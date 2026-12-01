const service = require("./installments.service");
const { parsePagination, sendList } = require('../../utils/pagination');
const response = require("../../utils/response");

const getAll = async (req, res) => {
  try {
    const { credit_id, status, collector_id, due_before } = req.query;
    const overdue = req.query.overdue === 'true';
    const pagination = parsePagination(req.query);
    return sendList(
      res,
      await service.getAll({ credit_id, status, collector_id, overdue, due_before, pagination }, req.user),
    );
  } catch (err) {
    return response.serverError(res, err);
  }
};

const getById = async (req, res) => {
  try {
    return response.success(res, await service.getById(req.params.id));
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    return response.serverError(res, err);
  }
};

const applyPenalty = async (req, res) => {
  try {
    const result = await service.applyPenalty(
      req.params.id,
      parseFloat(req.body.penalty_amount),
    );
    return response.success(res, result, "Mora aplicada correctamente.");
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    if (err.status === 409) return response.conflict(res, err.message);
    return response.serverError(res, err);
  }
};

const waivePenalty = async (req, res) => {
  try {
    const result = await service.waivePenalty(req.params.id);
    return response.success(res, result, "Mora condonada correctamente.");
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    if (err.status === 409) return response.conflict(res, err.message);
    return response.serverError(res, err);
  }
};

const earlyPay = async (req, res) => {
  try {
    const result = await service.earlyPay(req.params.id, req.body, req.user.id);
    const msg = result.credit_settled
      ? "Pago anticipado aplicado. El crédito quedó liquidado."
      : "Pago anticipado de cuota aplicado correctamente.";
    return response.success(res, result, msg);
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    if (err.status === 409) return response.conflict(res, err.message);
    return response.serverError(res, err);
  }
};

const getManagementLog = async (req, res) => {
  try {
    return response.success(
      res,
      await service.getManagementLog(req.params.id, req.user),
    );
  } catch (err) {
    if (err.status === 403) return response.forbidden(res, err.message);
    if (err.status === 404) return response.notFound(res, err.message);
    return response.serverError(res, err);
  }
};

module.exports = {
  getAll,
  getById,
  applyPenalty,
  waivePenalty,
  earlyPay,
  getManagementLog,
};
