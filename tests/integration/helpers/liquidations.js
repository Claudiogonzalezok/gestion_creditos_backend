// Armar y pagar una liquidación en una operación, para los tests que solo
// necesitan el pago.

const commissionsService = require('../../../src/modules/commissions/commissions.service');
const commissionsQueries = require('../../../src/modules/commissions/commissions.queries');
const { toCents, fromCents } = require('../../../src/utils/money');

/**
 * Liquida y paga, sin sueldo, todas las comisiones disponibles del empleado.
 * @param {string} userId
 * @param {string} adminId
 * @param {'CASH'|'TRANSFER'} [paymentMethod]
 * @returns {Promise<object>} la liquidación pagada
 */
const payAvailableCommissions = async (userId, adminId, paymentMethod = 'CASH') => {
  const available = await commissionsQueries.findCommissions({ userId, available: true });
  const total = fromCents(available.reduce((sum, c) => sum + toCents(c.amount), 0));
  return commissionsService.createLiquidation(
    {
      user_id: userId,
      commission_ids: available.map((c) => c.id),
      include_salary: false,
      payment: { payment_method: paymentMethod, expected_total: total },
    },
    adminId,
  );
};

module.exports = { payAvailableCommissions };
