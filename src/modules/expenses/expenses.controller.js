const service = require('./expenses.service');
const response = require('../../utils/response');

const getAll = async (req, res) => {
  try {
    const { date_from, date_to, category_id, page, limit } = req.query;
    return response.success(
      res,
      await service.getAll({
        dateFrom: date_from,
        dateTo: date_to,
        categoryId: category_id,
        page,
        limit,
      }),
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

const create = async (req, res) => {
  try {
    const result = await service.create(req.body, req.user);
    return response.created(res, result, 'Gasto registrado correctamente.');
  } catch (err) {
    if (err.status === 409) return response.conflict(res, err.message, null, err.code ?? null);
    if (err.status === 422) return response.unprocessableEntity(res, err.message);
    if (err.status === 400) return response.badRequest(res, err.message);
    return response.serverError(res, err);
  }
};

/**
 * Actualiza un gasto existente.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {Promise<import('express').Response>}
 */
const update = async (req, res) => {
  try {
    const result = await service.update(req.params.id, req.body, req.user);
    return response.success(res, result, 'Gasto actualizado correctamente.');
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    if (err.status === 409) return response.conflict(res, err.message, null, err.code ?? null);
    if (err.status === 422) return response.unprocessableEntity(res, err.message);
    return response.serverError(res, err);
  }
};

const cancel = async (req, res) => {
  try {
    const data = await service.cancel(req.params.id, req.body, req.user);
    return response.success(res, data, 'Gasto anulado correctamente.');
  } catch (err) {
    if (err.status === 404) return response.notFound(res, err.message);
    if (err.status === 409) return response.conflict(res, err.message, null, err.code ?? null);
    if (err.status === 422) return response.unprocessableEntity(res, err.message);
    return response.serverError(res, err);
  }
};

module.exports = { getAll, getById, create, update, cancel };
