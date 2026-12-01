// Test unitario del armado del resumen diario (#138). El vaciado de la cola
// (atomicidad, concurrencia) se prueba contra la base en
// tests/integration/notification-daily-digest.test.js.

// El armado es puro: sin base ni cron.
jest.mock('../config/db', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../utils/cronLogger', () => ({ runWithLogging: jest.fn(), ts: () => '' }));

const { buildDigest, DIGEST_PREVIEW_SIZE } = require('./notificationDigest.job');

const item = (n, type = 'MORA') => ({
  user_id: 'user-1',
  type,
  title: `Título ${n}`,
  message: `Mensaje ${n}`,
  entity_type: 'installment',
  entity_id: `inst-${n}`,
});

describe('notificationDigest.buildDigest', () => {
  it('un solo item se entrega tal cual, con su entidad', () => {
    expect(buildDigest([item(1)])).toEqual({
      userId: 'user-1',
      type: 'MORA',
      title: 'Título 1',
      message: 'Mensaje 1',
      entityType: 'installment',
      entityId: 'inst-1',
    });
  });

  it('varios items: título con cantidad, sin entidad, todos listados si no pasan el tope', () => {
    const digest = buildDigest([item(1), item(2)]);
    expect(digest.title).toBe('Resumen diario: 2 notificaciones de mora');
    expect(digest.message).toBe('• Mensaje 1\n• Mensaje 2');
    expect(digest.entityType).toBeNull();
    expect(digest.entityId).toBeNull();
  });

  it("exactamente el tope: no agrega 'y N más'", () => {
    const items = Array.from({ length: DIGEST_PREVIEW_SIZE }, (_, i) => item(i + 1));
    expect(buildDigest(items).message).not.toMatch(/más/);
  });

  it('pasado el tope: lista los primeros y cuenta el resto', () => {
    const items = Array.from({ length: DIGEST_PREVIEW_SIZE + 3 }, (_, i) => item(i + 1));
    const lines = buildDigest(items).message.split('\n');
    expect(lines).toHaveLength(DIGEST_PREVIEW_SIZE + 1);
    expect(lines[0]).toBe('• Mensaje 1');
    expect(lines.at(-1)).toBe('y 3 más.');
  });

  it.each([
    ['INSTALLMENT_DUE', 'cuotas por vencer'],
    ['NEW_CUSTOMER', 'clientes nuevos'],
  ])('título de %s', (type, label) => {
    expect(buildDigest([item(1, type), item(2, type)]).title).toBe(
      `Resumen diario: 2 notificaciones de ${label}`,
    );
  });
});
