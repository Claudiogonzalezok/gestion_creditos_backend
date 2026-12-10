// Bloque J — Reglas de inclusión en planilla (pre-cargas pendientes + agenda)
// Verifica findInstallmentsForSheet:
//   · Regla 9: una cuota con pre-carga PENDING viva NO entra; reaparece si se
//     rechaza; un pago aprobado parcial (sin pendiente) sí entra.
//   · Regla 10: la agenda considera pagos APPROVED — un cobro parcial aprobado
//     con next_visit conserva la fecha pactada; visita futura saca la cuota del
//     recorrido hasta esa fecha; visita de hoy entra por TODAY_AND_OVERDUE pero
//     NO por "solo vencidas" (OVERDUE).

const { pool, setupTestSuite } = require('./helpers/db');
const {
  createCustomerFixture,
  createCreditFixture,
  createInstallmentFixture,
  createUserFixture,
  createPendingPaymentFixture,
} = require('./helpers/fixtures');
const { today, daysAgo, daysFromNow } = require('./helpers/dates');
const collectionsQueries = require('../../src/modules/collections/collections.queries');
const collectionsService = require('../../src/modules/collections/collections.service');

setupTestSuite();

const seedAssignedInstallment = async (collector, instOverrides = {}) => {
  const customer = await createCustomerFixture();
  await pool.query(`UPDATE customers SET assigned_collector_id = $1 WHERE id = $2`, [
    collector.id,
    customer.id,
  ]);
  const credit = await createCreditFixture({ customer_id: customer.id });
  const inst = await createInstallmentFixture({
    credit_id: credit.id,
    ...instOverrides,
  });
  return { customer, credit, inst };
};

const includes = (rows, instId) => rows.some((r) => r.installment_id === instId);

describe('J — Reglas de inclusión en planilla', () => {
  describe('Pre-cargas pendientes (regla 9)', () => {
    it('una cuota con pre-carga PENDING no se incluye', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 0,
        status: 'OVERDUE',
      });
      await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 1000,
        status: 'PENDING',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'ALL_PENDING',
      );
      expect(includes(rows, inst.id)).toBe(false);
    });

    it('si la pre-carga se rechaza, la cuota reaparece', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 0,
        status: 'OVERDUE',
      });
      const pay = await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 1000,
        status: 'PENDING',
      });

      let rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(false);

      await pool.query(`UPDATE payments SET status = 'REJECTED' WHERE id = $1`, [pay.id]);
      rows = await collectionsQueries.findInstallmentsForSheet(collector.id, today(), 'OVERDUE');
      expect(includes(rows, inst.id)).toBe(true);
    });

    it('una cuota parcial con pago aprobado y SIN pre-carga pendiente sí entra', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 400,
        status: 'PARTIAL',
      });
      await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 400,
        status: 'APPROVED',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(true);
    });
  });

  describe('Agenda respeta pagos aprobados (regla 10)', () => {
    it('pago parcial aprobado con visita FUTURA: no aparece antes de la fecha', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 400,
        status: 'PARTIAL',
      });
      await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 400,
        status: 'APPROVED',
        next_visit_date: daysFromNow(5),
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(false);
    });

    it('pago parcial aprobado con visita HOY: aparece en vencidas+hoy', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 400,
        status: 'PARTIAL',
      });
      await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 400,
        status: 'APPROVED',
        next_visit_date: today(),
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(true);
    });
  });

  describe('Visita vencida en cuota aún no vencida — estado 6 (visit_lapsed)', () => {
    it('Trabajo Diario incluye la cuota; Solo hoy no', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysFromNow(10), // todavía no vence
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });
      // Visita programada que YA se pasó (compromiso perdido).
      await pool.query(
        `INSERT INTO collection_attempts
           (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes)
         VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'visita que se paso')`,
        [inst.id, collector.id, daysAgo(2)],
      );

      const trabajoDiario = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      const soloHoy = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );

      // Antes quedaba fuera de todo filtro diario; ahora el Trabajo Diario la agarra.
      expect(includes(trabajoDiario, inst.id)).toBe(true);
      // "Solo hoy" no la incluye: ni vence hoy ni tiene visita hoy.
      expect(includes(soloHoy, inst.id)).toBe(false);
    });
  });

  describe('Visita pactada para hoy y filtro "solo vencidas" (regla 10)', () => {
    const seedWithVisitToday = async (collector) => {
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 400,
        status: 'PARTIAL',
      });
      await createPendingPaymentFixture({
        installment_id: inst.id,
        collector_id: collector.id,
        amount_received: 400,
        status: 'APPROVED',
        next_visit_date: today(),
      });
      return inst;
    };

    it('NO aparece en "solo vencidas"', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const inst = await seedWithVisitToday(collector);
      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(false);
    });

    it('SÍ aparece en "vencidas + hoy"', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const inst = await seedWithVisitToday(collector);
      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      expect(includes(rows, inst.id)).toBe(true);
    });
  });

  describe('Filtro del día no arrastra mora vieja — PL-05', () => {
    it('TODAY incluye cuotas que vencen hoy', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: today(),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );

      expect(includes(rows, inst.id)).toBe(true);
    });

    it('TODAY no incluye cuotas vencidas sin agenda', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: daysAgo(10),
        original_amount: 1000,
        amount_paid: 0,
        status: 'OVERDUE',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );

      expect(includes(rows, inst.id)).toBe(false);
    });
  });

  // #204 — La visita vigente se calcula por CLIENTE: la más reciente entre
  // todas las cuotas de sus créditos ACTIVE.
  describe('Visita por cliente (#204)', () => {
    // Cliente con 2 créditos y 3 cuotas vencidas (2 en el crédito A, 1 en el B).
    const seedCustomerWithTwoCredits = async (collector) => {
      const customer = await createCustomerFixture();
      await pool.query(`UPDATE customers SET assigned_collector_id = $1 WHERE id = $2`, [
        collector.id,
        customer.id,
      ]);
      const creditA = await createCreditFixture({ customer_id: customer.id });
      const creditB = await createCreditFixture({ customer_id: customer.id });
      const overdue = { original_amount: 1000, amount_paid: 0, status: 'OVERDUE' };
      const a1 = await createInstallmentFixture({
        credit_id: creditA.id,
        installment_number: 1,
        due_date: daysAgo(20),
        ...overdue,
      });
      const a2 = await createInstallmentFixture({
        credit_id: creditA.id,
        installment_number: 2,
        due_date: daysAgo(10),
        ...overdue,
      });
      const b1 = await createInstallmentFixture({
        credit_id: creditB.id,
        installment_number: 1,
        due_date: daysAgo(5),
        ...overdue,
      });
      return { customer, creditA, creditB, insts: [a1, a2, b1] };
    };

    const scheduleVisit = (inst, collector, date) =>
      pool.query(
        `INSERT INTO collection_attempts
           (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes)
         VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'visita del cliente')`,
        [inst.id, collector.id, date],
      );

    it('visita futura en una sola cuota → no entra ninguna cuota del cliente', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      await scheduleVisit(insts[2], collector, daysFromNow(5));

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of insts) expect(includes(rows, inst.id)).toBe(false);
    });

    it('caso A: una cuota que vence el día de la planilla queda cubierta por la visita futura del cliente', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditB, insts } = await seedCustomerWithTwoCredits(collector);
      const dueToday = await createInstallmentFixture({
        credit_id: creditB.id,
        installment_number: 2,
        due_date: today(),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });
      await scheduleVisit(insts[0], collector, daysFromNow(5));

      for (const filter of ['TODAY', 'TODAY_AND_OVERDUE']) {
        const rows = await collectionsQueries.findInstallmentsForSheet(
          collector.id,
          today(),
          filter,
        );
        // Vence mientras hay una visita programada: espera esa visita, como las vencidas.
        expect(includes(rows, dueToday.id)).toBe(false);
        for (const inst of insts) expect(includes(rows, inst.id)).toBe(false);
      }
    });

    it('el día de la visita entran todas sus vencidas, con razón SCHEDULED_VISIT', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      await scheduleVisit(insts[0], collector, today());

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );
      for (const inst of insts) {
        const row = rows.find((r) => r.installment_id === inst.id);
        expect(row).toBeDefined();
        expect(row.inclusion_reason).toBe('SCHEDULED_VISIT');
      }
    });

    it('visita vencida → vuelven a entrar como OVERDUE', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      await scheduleVisit(insts[2], collector, daysAgo(2));

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of insts) {
        const row = rows.find((r) => r.installment_id === inst.id);
        expect(row).toBeDefined();
        expect(row.inclusion_reason).toBe('OVERDUE');
      }
    });

    it('la visita más reciente del cliente pisa a una anterior de otra cuota', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      await scheduleVisit(insts[0], collector, daysFromNow(5));
      // Gestión posterior en otra cuota: la visita del cliente pasa a hoy.
      await pool.query(
        `INSERT INTO collection_attempts
           (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes, created_at)
         VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'reprogramada', NOW() + INTERVAL '1 minute')`,
        [insts[2].id, collector.id, today()],
      );

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );
      for (const inst of insts) expect(includes(rows, inst.id)).toBe(true);
    });

    // ── #218: la visita del cliente solo alcanza a sus cuotas VENCIDAS ─────────
    // Una cuota no vencida sigue su vencimiento, salvo que tenga visita propia.
    const futureInstallment = (credit, number, days) =>
      createInstallmentFixture({
        credit_id: credit.id,
        installment_number: number,
        due_date: daysFromNow(days),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });

    const scheduleVisitLater = (inst, collector, date) =>
      pool.query(
        `INSERT INTO collection_attempts
           (installment_id, collector_id, created_by, attempt_type, next_visit_date, notes, created_at)
         VALUES ($1, $2, $2, 'SCHEDULED_VISIT', $3, 'reprogramada', NOW() + INTERVAL '1 minute')`,
        [inst.id, collector.id, date],
      );

    it('#218 programar la cuota 1: el día de la visita entran solo las vencidas, no las futuras', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditA, insts } = await seedCustomerWithTwoCredits(collector);
      const future = await futureInstallment(creditA, 3, 10);
      await scheduleVisit(insts[0], collector, today());

      for (const filter of ['TODAY', 'TODAY_AND_OVERDUE']) {
        const rows = await collectionsQueries.findInstallmentsForSheet(
          collector.id,
          today(),
          filter,
        );
        for (const inst of insts) {
          const row = rows.find((r) => r.installment_id === inst.id);
          expect(row).toBeDefined();
          // En "vencidas + hoy" la razón de una vencida es OVERDUE (regla 5); la
          // visita de hoy la pone primera en el recorrido (op_priority 1).
          if (filter === 'TODAY') expect(row.inclusion_reason).toBe('SCHEDULED_VISIT');
          expect(row.op_priority).toBe(1);
        }
        expect(includes(rows, future.id)).toBe(false);
      }
    });

    it('#218 programar la cuota 3 (no vencida): entra ella y las vencidas del cliente, no otra futura', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditA, insts } = await seedCustomerWithTwoCredits(collector);
      const cuota3 = await futureInstallment(creditA, 3, 10);
      const cuota4 = await futureInstallment(creditA, 4, 20);
      await scheduleVisit(cuota3, collector, today());

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );
      for (const inst of [...insts, cuota3]) {
        const row = rows.find((r) => r.installment_id === inst.id);
        expect(row).toBeDefined();
        expect(row.inclusion_reason).toBe('SCHEDULED_VISIT');
      }
      expect(includes(rows, cuota4.id)).toBe(false);
    });

    it('#218 programar la cuota 3 para más adelante esconde a las vencidas hasta esa fecha', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditA, insts } = await seedCustomerWithTwoCredits(collector);
      const cuota3 = await futureInstallment(creditA, 3, 10);
      await scheduleVisit(cuota3, collector, daysFromNow(5));

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of [...insts, cuota3]) expect(includes(rows, inst.id)).toBe(false);
    });

    it('#218 visita del cliente vencida: vuelven a mora las vencidas, no una cuota futura sin visita propia', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditB, insts } = await seedCustomerWithTwoCredits(collector);
      const future = await futureInstallment(creditB, 2, 10);
      await scheduleVisit(insts[2], collector, daysAgo(2));

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of insts) {
        const row = rows.find((r) => r.installment_id === inst.id);
        expect(row).toBeDefined();
        expect(row.inclusion_reason).toBe('OVERDUE');
      }
      expect(includes(rows, future.id)).toBe(false);
    });

    it('#218 una cuota que vence hoy con visita propia futura espera su visita', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditB } = await seedCustomerWithTwoCredits(collector);
      const dueToday = await futureInstallment(creditB, 2, 0);
      await scheduleVisit(dueToday, collector, daysFromNow(3));

      for (const filter of ['TODAY', 'TODAY_AND_OVERDUE']) {
        const rows = await collectionsQueries.findInstallmentsForSheet(
          collector.id,
          today(),
          filter,
        );
        expect(includes(rows, dueToday.id)).toBe(false);
      }
    });

    it('#218 una cuota no vencida conserva su visita aunque el cliente tenga otra más nueva', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { creditA, insts } = await seedCustomerWithTwoCredits(collector);
      const cuota3 = await futureInstallment(creditA, 3, 10);
      await scheduleVisit(cuota3, collector, today());
      const later = daysFromNow(5);
      await scheduleVisitLater(insts[0], collector, later);

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );
      const row = rows.find((r) => r.installment_id === cuota3.id);
      expect(row).toBeDefined();
      expect(row.inclusion_reason).toBe('SCHEDULED_VISIT');
      expect(row.next_visit_date).toBe(today());
      // Las vencidas esperan la visita más nueva del cliente.
      for (const inst of insts) expect(includes(rows, inst.id)).toBe(false);
    });

    it('caso B: sin vencidas, la visita de la cuota 3 cubre a la cuota 2 que vence antes', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { credit, inst: cuota2 } = await seedAssignedInstallment(collector, {
        installment_number: 2,
        due_date: today(),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });
      const cuota3 = await futureInstallment(credit, 3, 10);
      const visit = daysFromNow(5);
      await scheduleVisit(cuota3, collector, visit);

      const rowsToday = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      expect(includes(rowsToday, cuota2.id)).toBe(false);
      expect(includes(rowsToday, cuota3.id)).toBe(false);

      // El día de la visita entran las dos.
      const rowsVisit = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        visit,
        'TODAY',
      );
      expect(includes(rowsVisit, cuota2.id)).toBe(true);
      expect(includes(rowsVisit, cuota3.id)).toBe(true);
    });

    it('sin visitas, una cuota que vence el día de la planilla entra como DUE_TODAY', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { inst } = await seedAssignedInstallment(collector, {
        due_date: today(),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY',
      );
      expect(rows.find((r) => r.installment_id === inst.id)?.inclusion_reason).toBe('DUE_TODAY');
    });

    it('la visita de un cobro parcial pendiente cubre a las demás vencidas hasta esa fecha', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      const visit = daysFromNow(4);
      await createPendingPaymentFixture({
        installment_id: insts[0].id,
        collector_id: collector.id,
        amount_received: 300,
        next_visit_date: visit,
        status: 'PENDING',
      });

      const rowsToday = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of insts) expect(includes(rowsToday, inst.id)).toBe(false);

      // El día de la visita entran las otras; la de la pre-carga no, hasta que se resuelva.
      const rowsVisit = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        visit,
        'TODAY',
      );
      expect(includes(rowsVisit, insts[0].id)).toBe(false);
      expect(includes(rowsVisit, insts[1].id)).toBe(true);
      expect(includes(rowsVisit, insts[2].id)).toBe(true);
    });

    it('una pre-carga PENDING sin visita no esconde al resto del cliente', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const { insts } = await seedCustomerWithTwoCredits(collector);
      await createPendingPaymentFixture({
        installment_id: insts[0].id,
        collector_id: collector.id,
        amount_received: 1000,
        status: 'PENDING',
      });

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      expect(includes(rows, insts[0].id)).toBe(false);
      expect(includes(rows, insts[1].id)).toBe(true);
      expect(includes(rows, insts[2].id)).toBe(true);
    });

    it('un cliente sin visita no se ve afectado por la visita futura de otro', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const withVisit = await seedCustomerWithTwoCredits(collector);
      const without = await seedCustomerWithTwoCredits(collector);
      await scheduleVisit(withVisit.insts[0], collector, daysFromNow(5));

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );
      for (const inst of without.insts) expect(includes(rows, inst.id)).toBe(true);
    });

    it('customer_overdue_installments_count cuenta todas las vencidas del cliente, también las que no están en la planilla', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const admin = await createUserFixture({ role: 'ADMIN' });
      const { customer, creditB, insts } = await seedCustomerWithTwoCredits(collector);
      // Vencida con pre-carga PENDING: no entra a la planilla pero cuenta.
      const pendingInst = await createInstallmentFixture({
        credit_id: creditB.id,
        installment_number: 2,
        due_date: daysAgo(3),
        original_amount: 1000,
        amount_paid: 0,
        status: 'OVERDUE',
      });
      await createPendingPaymentFixture({
        installment_id: pendingInst.id,
        collector_id: collector.id,
        amount_received: 1000,
        status: 'PENDING',
      });
      // Crédito no ACTIVE: no cuenta.
      const closed = await createCreditFixture({ customer_id: customer.id, status: 'SETTLED' });
      await createInstallmentFixture({
        credit_id: closed.id,
        installment_number: 1,
        due_date: daysAgo(30),
        original_amount: 1000,
        amount_paid: 0,
        status: 'OVERDUE',
      });

      const { sheet } = await collectionsService.generate(
        { collector_id: collector.id, date: today(), filter: 'TODAY_AND_OVERDUE' },
        admin.id,
      );
      const fresh = await collectionsQueries.findById(sheet.id);
      const items = fresh.items.filter((it) => it.customer_id === customer.id);

      // Una fila por crédito (A y B), las dos con el total del cliente: 3 + 1.
      expect(items).toHaveLength(2);
      for (const it of items) expect(it.customer_overdue_installments_count).toBe(4);
      expect(insts).toHaveLength(3);
    });

    it('un cliente sin vencidas tiene customer_overdue_installments_count = 0', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const admin = await createUserFixture({ role: 'ADMIN' });
      const { customer, inst } = await seedAssignedInstallment(collector, {
        due_date: today(),
        original_amount: 1000,
        amount_paid: 0,
        status: 'PENDING',
      });

      const { sheet } = await collectionsService.generate(
        { collector_id: collector.id, date: today(), filter: 'TODAY' },
        admin.id,
      );
      const fresh = await collectionsQueries.findById(sheet.id);
      const item = fresh.items.find((it) => it.installment_id === inst.id);

      expect(item.customer_id).toBe(customer.id);
      expect(item.customer_overdue_installments_count).toBe(0);
    });

    it('los créditos de un mismo cliente quedan contiguos en la planilla', async () => {
      const collector = await createUserFixture({ role: 'COLLECTOR' });
      const zeta = await createCustomerFixture({ full_name: 'Zeta Cliente' });
      const alfa = await createCustomerFixture({ full_name: 'Alfa Cliente' });
      for (const cu of [zeta, alfa]) {
        await pool.query(`UPDATE customers SET assigned_collector_id = $1 WHERE id = $2`, [
          collector.id,
          cu.id,
        ]);
      }
      // Créditos creados intercalados entre los dos clientes.
      for (const cu of [zeta, alfa, zeta, alfa]) {
        const credit = await createCreditFixture({ customer_id: cu.id });
        await createInstallmentFixture({
          credit_id: credit.id,
          due_date: daysAgo(5),
          original_amount: 1000,
          amount_paid: 0,
          status: 'OVERDUE',
        });
      }

      const rows = await collectionsQueries.findInstallmentsForSheet(
        collector.id,
        today(),
        'TODAY_AND_OVERDUE',
      );

      expect(rows.map((r) => r.customer_id)).toEqual([alfa.id, alfa.id, zeta.id, zeta.id]);
    });
  });
});
