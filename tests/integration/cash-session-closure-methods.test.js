// Integración — #137: el cierre y la conciliación de caja solo aceptan
// payment_method CASH y TRANSFER. MP, QR, CHECK y OTHER no se concilian,
// por lo que la validación los rechaza con 400.

// uuid@13 es ESM-only y jest (CommonJS) no lo carga al importar app.js.
jest.mock("uuid", () => ({ v4: () => require("crypto").randomUUID() }));

const request = require("supertest");
const app = require("../../src/app");
const { setupTestSuite } = require("./helpers/db");
const { createUserFixture } = require("./helpers/fixtures");
const { generateInternalToken } = require("../../src/utils/jwt");
const cashSessions = require("../../src/modules/cashSessions/cashSessions.service");

setupTestSuite();

const auth = (user) => ({ Authorization: `Bearer ${generateInternalToken(user)}` });

let admin;
let session;

beforeEach(async () => {
  admin = await createUserFixture({ role: "ADMIN" });
  session = await cashSessions.open({ opening_amount: 1000 }, { id: admin.id, role: admin.role });
});

const declaredWith = (method) => ({
  declared: [
    { payment_method: "CASH", declared_amount: 1000 },
    { payment_method: "TRANSFER", declared_amount: 0 },
    { payment_method: method, declared_amount: 0 },
  ],
});

describe("POST /api/cash-sessions/:id/close — métodos de pago aceptados", () => {
  it.each(["MP", "QR", "CHECK", "OTHER"])("%s → 400 y la caja sigue OPEN", async (method) => {
    const res = await request(app)
      .post(`/api/cash-sessions/${session.id}/close`)
      .set(auth(admin))
      .send(declaredWith(method));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/payment_method inválido/);
    const current = await cashSessions.getById(session.id);
    expect(current.status).toBe("OPEN");
  });

  it("solo CASH y TRANSFER → cierra la caja", async () => {
    const res = await request(app)
      .post(`/api/cash-sessions/${session.id}/close`)
      .set(auth(admin))
      .send({
        declared: [
          { payment_method: "CASH", declared_amount: 1000 },
          { payment_method: "TRANSFER", declared_amount: 0 },
        ],
      });
    expect(res.status).toBeLessThan(300);
    const current = await cashSessions.getById(session.id);
    expect(current.status).toBe("CLOSED");
  });
});

describe("POST /api/cash-sessions/:id/reconcile — métodos de pago aceptados", () => {
  it("MP → 400", async () => {
    const res = await request(app)
      .post(`/api/cash-sessions/${session.id}/reconcile`)
      .set(auth(admin))
      .send(declaredWith("MP"));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/payment_method inválido/);
  });
});
