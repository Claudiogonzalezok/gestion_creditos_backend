const bcrypt = require('bcryptjs');
const queries = require('./customers.queries');
const { getGraceDays } = require('../systemConfig/graceDays');
const { generateTempPassword } = require('../../utils/tempPassword');
const notificationsService = require('../notifications/notifications.service');
const notificationsQueries = require('../notifications/notifications.queries');

/**
 * Hook: notifica a los admins activos que se registró un nuevo cliente.
 * Best-effort — un fallo de notify() nunca debe afectar el alta ya persistida.
 * @param {object} customer - Cliente recién creado.
 */
const _notifyNewCustomer = async (customer) => {
  try {
    const adminIds = await notificationsQueries.getActiveAdminUserIds();
    await notificationsService.notify({
      type: 'NEW_CUSTOMER',
      title: 'Nuevo cliente registrado',
      message: `Se registró el cliente "${customer.full_name}" (DNI ${customer.dni}).`,
      targetUserIds: adminIds,
      channels: ['push'],
      entityType: 'customer',
      entityId: customer.id,
    });
  } catch (err) {
    console.error('🔴  [notifications] Falló el hook de NEW_CUSTOMER:', err);
  }
};

const SALT_ROUNDS = parseInt(process.env.BCRYPT_SALT_ROUNDS || '10');

/**
 * Campos que cada rol no puede ver (CU06). Única definición: se usa para
 * recortar las respuestas y para rechazar escrituras sobre esos campos.
 */
const HIDDEN_FIELDS_BY_ROLE = {
  COLLECTOR: ['address'],
};

const hiddenFields = (role) => HIDDEN_FIELDS_BY_ROLE[role] || [];

/**
 * Devuelve el cliente sin los campos que el rol solicitante no puede ver.
 * @param {object} customer
 * @param {{ role: string }} requestingUser
 * @returns {object}
 */
const stripFieldsByRole = (customer, requestingUser) => {
  const visible = { ...customer };
  for (const field of hiddenFields(requestingUser.role)) delete visible[field];
  return visible;
};

/**
 * Lanza 404 si el cliente no existe o el usuario no puede verlo: un COLLECTOR
 * puro solo ve sus clientes asignados (misma regla que getAll).
 * @param {object | null} customer
 * @param {{ role: string, id: string }} requestingUser
 */
const assertVisible = (customer, requestingUser) => {
  if (
    !customer ||
    (requestingUser.role === 'COLLECTOR' && customer.collector_id !== requestingUser.id)
  ) {
    throw { status: 404, message: 'Cliente no encontrado.' };
  }
};

const getAll = async (filters, requestingUser) => {
  const normalizedFilters = {
    ...filters,
    include_summary: filters?.include_summary === 'true',
  };

  // COLLECTOR puro solo ve sus propios clientes asignados
  // SELLER_COLLECTOR ve todos (tiene rol vendedor también)
  if (requestingUser.role === 'COLLECTOR') {
    normalizedFilters.collector_id = requestingUser.id;
  }
  if (normalizedFilters.include_summary) {
    normalizedFilters.grace_days = await getGraceDays();
  }
  const results = await queries.findAll(normalizedFilters);
  return results.map((c) => stripFieldsByRole(c, requestingUser));
};

/**
 * Devuelve el detalle de un cliente; si el usuario no puede verlo → 404.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 */
const getById = async (id, requestingUser) => {
  const customer = await queries.findById(id);
  assertVisible(customer, requestingUser);
  return stripFieldsByRole(customer, requestingUser);
};

/**
 * Devuelve el resumen enriquecido del cliente para el wizard de nueva operación.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 * @returns {Promise<object>}
 */
const getWizardSummary = async (id, requestingUser) => {
  const summary = await queries.findWizardSummaryById(id, await getGraceDays());
  assertVisible(summary, requestingUser);

  const baseCustomer = stripFieldsByRole(
    {
      id: summary.id,
      full_name: summary.full_name,
      dni: summary.dni,
      address: summary.address,
      phone: summary.phone,
      email: summary.email,
      status: summary.status,
      portal_enabled: summary.portal_enabled,
      created_at: summary.created_at,
      collector_id: summary.collector_id,
      collector_name: summary.collector_name,
    },
    requestingUser,
  );

  return {
    ...baseCustomer,
    delinquency: summary.overdue_installments > 0 ? 'con mora' : 'sin mora',
    payment_capacity: summary.payment_capacity,
    active_credits: summary.active_credits,
    paid_installments: summary.paid_installments,
    pending_installments: summary.pending_installments,
    overdue_installments: summary.overdue_installments,
    credits: summary.credits,
  };
};

const create = async (data) => {
  // Validar DNI único
  if (await queries.findByDni(data.dni))
    throw {
      status: 409,
      message: 'Ya existe un cliente registrado con ese DNI.',
    };

  // Validar que el cobrador asignado exista y tenga rol COLLECTOR
  if (data.assigned_collector_id) {
    const collector = await queries.findCollectorById(data.assigned_collector_id);
    if (!collector)
      throw {
        status: 404,
        message: 'El cobrador asignado no existe o no tiene el rol de Cobrador.',
      };
  }

  const customer = await queries.create(data);
  await _notifyNewCustomer(customer);
  return customer;
};

/**
 * Actualiza un cliente visible para el usuario. No permite escribir campos
 * ocultos para su rol, y el cobrador asignado solo lo cambia un ADMIN.
 * @param {string} id
 * @param {object} data - campo en undefined = no enviado.
 * @param {{ role: string, id: string }} requestingUser
 * @returns {Promise<object>} cliente actualizado, recortado según el rol.
 */
const update = async (id, data, requestingUser) => {
  const existing = await queries.findById(id);
  assertVisible(existing, requestingUser);

  if (hiddenFields(requestingUser.role).some((field) => data[field] !== undefined))
    throw {
      status: 403,
      message: 'No tenés permisos para modificar esos datos del cliente.',
    };

  let changes = data;
  if (requestingUser.role !== 'ADMIN') {
    // null y '' significan "sin cobrador". Aun con el mismo valor no se
    // escribe, para no pisar una reasignación hecha en paralelo por el Admin.
    const { assigned_collector_id: collectorId, ...rest } = data;
    if (collectorId !== undefined && (collectorId || null) !== (existing.collector_id || null))
      throw {
        status: 403,
        message: 'Solo el Admin puede cambiar el cobrador asignado.',
      };
    changes = rest;
  }

  // El DNI, si cambia, debe seguir siendo único entre clientes. OJO: es el
  // usuario de acceso al portal; el front avisa cuando el portal está habilitado.
  if (data.dni && data.dni !== existing.dni) {
    const other = await queries.findByDni(data.dni);
    if (other && other.id !== id)
      throw {
        status: 409,
        message: 'Ya existe un cliente registrado con ese DNI.',
      };
  }

  // Validar que el nuevo cobrador asignado tenga rol COLLECTOR
  if (changes.assigned_collector_id && changes.assigned_collector_id !== existing.collector_id) {
    const collector = await queries.findCollectorById(changes.assigned_collector_id);
    if (!collector)
      throw {
        status: 404,
        message: 'El cobrador asignado no existe o no tiene el rol de Cobrador.',
      };
  }

  // Un cambio de DNI queda registrado con quién lo hizo (#235).
  const updated = await queries.update(id, changes, requestingUser.id);
  return stripFieldsByRole(updated, requestingUser);
};

const deactivate = async (id) => {
  const customer = await queries.findById(id);
  if (!customer) throw { status: 404, message: 'Cliente no encontrado.' };
  if (customer.status === 'INACTIVE')
    throw { status: 409, message: 'El cliente ya está inactivo.' };
  if (await queries.hasActiveOrPendingCredits(id))
    throw {
      status: 409,
      message: 'No se puede desactivar un cliente con créditos activos o pendientes de aprobación.',
    };
  await queries.deactivate(id);
};

const activate = async (id) => {
  const customer = await queries.findById(id);
  if (!customer) throw { status: 404, message: 'Cliente no encontrado.' };
  if (customer.status === 'ACTIVE') throw { status: 409, message: 'El cliente ya está activo.' };
  await queries.activate(id);
};

// ── Portal público ────────────────────────────────────────────

/**
 * Error 409 compartido por el chequeo previo y el UPDATE condicional.
 * @returns {{ status: number, message: string }}
 */
const portalAlreadyEnabled = () => ({
  status: 409,
  message: 'El portal ya está habilitado para este cliente.',
});

/**
 * Habilita el acceso al portal y genera una contraseña temporal.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 * @returns {Promise<{ tempPassword: string }>}
 */
const enablePortal = async (id, requestingUser) => {
  const customer = await queries.findById(id);
  assertVisible(customer, requestingUser);
  if (customer.status !== 'ACTIVE')
    throw {
      status: 409,
      message: 'No se puede habilitar el portal de un cliente inactivo.',
    };
  if (customer.portal_enabled) throw portalAlreadyEnabled();

  const tempPassword = generateTempPassword();
  const password_hash = await bcrypt.hash(tempPassword, SALT_ROUNDS);
  const enabled = await queries.enablePortal(id, password_hash, requestingUser.id);
  if (!enabled) throw portalAlreadyEnabled();

  return { tempPassword };
};

/**
 * Deshabilita el acceso del cliente al portal.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 */
const disablePortal = async (id, requestingUser) => {
  const customer = await queries.findById(id);
  assertVisible(customer, requestingUser);
  if (!customer.portal_enabled)
    throw {
      status: 409,
      message: 'El portal ya está deshabilitado para este cliente.',
    };
  await queries.disablePortal(id, requestingUser.id);
};

/**
 * Reemplaza la contraseña del portal por una temporal nueva.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 * @returns {Promise<{ tempPassword: string }>}
 */
const resetPortalPassword = async (id, requestingUser) => {
  const customer = await queries.findById(id);
  assertVisible(customer, requestingUser);
  if (!customer.portal_enabled)
    throw {
      status: 409,
      message: 'El cliente no tiene acceso al portal habilitado.',
    };

  const tempPassword = generateTempPassword();
  const password_hash = await bcrypt.hash(tempPassword, SALT_ROUNDS);
  await queries.resetPortalPassword(id, password_hash, requestingUser.id);

  return { tempPassword };
};

/**
 * Desbloquea la cuenta del portal bloqueada por seguridad.
 * @param {string} id
 * @param {{ role: string, id: string }} requestingUser
 */
const unlockPortal = async (id, requestingUser) => {
  const customer = await queries.findById(id);
  assertVisible(customer, requestingUser);
  if (!customer.portal_locked_at) throw { status: 409, message: 'El cliente no está bloqueado.' };
  await queries.unlockPortal(id, requestingUser.id);
};

module.exports = {
  getAll,
  getById,
  getWizardSummary,
  create,
  update,
  deactivate,
  activate,
  enablePortal,
  disablePortal,
  resetPortalPassword,
  unlockPortal,
};
