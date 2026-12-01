// Constantes del sistema de notificaciones, sin dependencias: las usan las
// queries y los validators (que no deben abrir una conexión a la base).

const NOTIFICATION_TYPES = [
  'MORA',
  'INSTALLMENT_DUE',
  'APPROVAL_REQUEST',
  'CASH_REGISTER',
  'NEW_CUSTOMER',
];

/** Frecuencias soportadas (#138). DAILY encola y entrega un resumen diario. */
const NOTIFICATION_FREQUENCIES = ['INSTANT', 'DAILY'];

/** Tipos que piden actuar en el día: solo admiten INSTANT (#138). */
const INSTANT_ONLY_TYPES = ['APPROVAL_REQUEST', 'CASH_REGISTER'];

module.exports = { NOTIFICATION_TYPES, NOTIFICATION_FREQUENCIES, INSTANT_ONLY_TYPES };
