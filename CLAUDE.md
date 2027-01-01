# Contexto del Proyecto — Sistema de Gestión de Préstamos y Créditos

## ⚠️ INSTRUCCIONES DE CONTEXTO — LEER PRIMERO
- Leer **SOLO** los archivos mencionados explícitamente en cada prompt.
- **NO** indexar ni explorar el proyecto completo al iniciar sesión.
- **NO** leer directorios: `node_modules/`, `dist/`, `.angular/`, `coverage/`, `.git/`.
- **NO** leer archivos: `*.lock`, `*.log`, `*.map`, `pnpm-lock.yaml`.
- Ante una tarea nueva: preguntar qué archivos son relevantes antes de explorar.
- Leer un archivo a la vez. No leer carpetas completas salvo que se indique.

---

## Stack tecnológico
- **Backend:** Node.js 22 + Express · **Gestor:** pnpm (`pnpm install --frozen-lockfile`; nunca npm) · **BD:** PostgreSQL · **Auth:** JWT · **Arch:** MVC estricta
- **Frontend:** Angular + PrimeNG + Tailwind CSS

## Regla transversal Frontend (moneda)
- En formularios de monto con PrimeNG `p-inputNumber` y `mode="currency"`, usar siempre `appCurrencyAmountInput`.
- Objetivo: evitar el autocompletado fijo de `,00` que dificulta edición/borrado y mantener UX consistente en toda la app.
- Evitar `minFractionDigits="2"` en inputs monetarios editables por usuario (salvo requisito de negocio explícito).
- Referencia de implementación: `frontend/gestion-creditos-f/src/app/shared/directives/currency-amount-input.directive.ts`.

## Convenciones de código
- Comentarios en **español**. Documentación JSDoc en español justo sobre la firma:
  ```js
  /**
   * Descripción breve.
   * @param {Tipo} nombre - descripción (solo si no es obvio)
   * @returns {Tipo} descripción (solo si no es obvio)
   */
  ```
- **Nunca** descomentar bloques `/* ... */` o `/** ... */` existentes.
- Rutas → Controladores → Servicios → Queries. Sin lógica de negocio en rutas ni controladores.
- Validaciones de entrada solo en middleware. Manejo de errores centralizado.
- Credenciales siempre en `.env`, nunca hardcodeadas.

## Estructura de carpetas
```
src/
├── jobs/               # Cron jobs
├── modules/            # Un módulo por entidad: *.routes, *.controller, *.service, *.queries
├── middlewares/
│   ├── auth.middleware.js      # Verificación JWT + roles
│   └── validate.middleware.js  # express-validator
├── utils/
├── config/
│   └── db.js           # Pool PostgreSQL
└── app.js
```

## Roles del sistema
| Rol | Descripción |
|---|---|
| `ADMIN` | Control total. Único que aprueba operaciones y resetea contraseñas de usuarios del sistema. |
| `SELLER` | Registra pre-ventas y pre-préstamos. |
| `COLLECTOR` | Registra pre-cargas de cobro. |
| `SELLER_COLLECTOR` | Ambos roles combinados. |
| `CLIENT` | Solo portal público (JWT separado, audience `portal-cliente`). |

## Reglas de negocio críticas

### Clientes
- Editan clientes (`PUT /customers/:id`): `ADMIN`, `SELLER` y `SELLER_COLLECTOR`. El cobrador asignado (`assigned_collector_id`) solo lo cambia el Admin.
- En `/customers`, el domicilio lo ven todos menos el `COLLECTOR` puro. Los campos ocultos por rol se definen una sola vez (`HIDDEN_FIELDS_BY_ROLE` en `customers.service`): no se devuelven ni se pueden escribir.

### Créditos
- Todo crédito nace en `PENDING_APPROVAL`. Solo el Admin aprueba.
- Tipos: `SALE` (venta producto) y `LOAN` (efectivo). Solo SALE genera comisión.
- Al aprobar SALE: buscar tasa en `product_rates` (por `product_id + frequency + installments_count`).
- Al aprobar LOAN: buscar tasa en `interest_rates` (por `frequency + installments_count + monto`).
- El préstamo se entrega en efectivo, transferencia o mixto (#214): el vendedor lo declara al crear (`disbursement_*`) y el admin puede cambiarlo al aprobar. Sale de la caja del día, y cada parte se valida contra el saldo de la caja en ese medio. Sin desglose, todo en efectivo.
- Vista previa antes de aprobar (`GET /credits/:id/approval-preview`, solo ADMIN, #216): sale de `buildLoanApprovalPlan` / `buildSaleApprovalPlan`, las mismas funciones que usa `approve()`. Si cambia el cálculo de la aprobación, la vista previa lo sigue sola.
- La tasa se congela en `credit_products.historical_rate` e `installments.original_amount` al aprobar.
- Stock: se descuenta al aprobar (no al crear). Unidades van `AVAILABLE → RESERVED → SOLD`.
- `down_payment` reduce el capital financiado. La comisión es sobre el total de la venta, enganche incluido (#206).

### Pagos y cobros
- Flujo doble control: Cobrador registra pre-carga (`PENDING`) → Admin aprueba → cuota pasa a `PAID`/`PARTIAL`.
- Si el cobrador cargó mal el monto, anula su propia pre-carga `PENDING` (`PATCH /payments/:id/cancel`, #208) y la vuelve a cargar: es el mismo rechazo del admin, con `approved_by` = el cobrador. No se edita un cobro.
- Si `amount_received` supera la cuota actual, el excedente se aplica a cuotas siguientes (adelanto).
- Al adelantar cuotas: marcarlas `PAID` con nota "Pago adelantado" y correr fechas de las restantes (guardar `original_due_date`).
- Si era la última cuota pendiente: crédito pasa a `SETTLED` automáticamente.
- Mora y pre-cargas: el cron no cobra mora sobre la parte del saldo cubierta por pre-cargas `PENDING`, y una renovación `PENDING` congela la mora de la cuota (#170). La demora en aprobar es de la empresa, no del cliente.
- Visita y pre-cargas: no se puede programar una visita (`SCHEDULED_VISIT`) sobre una cuota cuyas pre-cargas `PENDING` cubren todo su saldo (409, #220). Ese cobro ya está en camino; la visita se programa cuando el admin lo aprueba o lo rechaza. Con una pre-carga parcial la cuota sigue debiendo, y la visita se puede programar o cambiar aunque el cobro ya traiga una fecha. El front oculta el botón solo en el caso total, y la planilla del cobrador ya bloquea "No pagó" / "No encontrado" con cualquier pre-carga pendiente.

### Próxima visita (#204, #218)
- La visita se guarda por cuota: `collection_attempts.next_visit_date` (visita programada, "no pagó", "no encontrado") o `payments.next_visit_date` de un cobro `PENDING`/`APPROVED`. La que manda es la del **cliente**: la más reciente (`created_at`) entre las cuotas de todos sus créditos `ACTIVE`.
- La visita del cliente alcanza **solo a las cuotas que vencen hasta la fecha de referencia**, ese día incluido (en la planilla, su fecha; en el detalle del crédito, hoy), de cualquiera de sus créditos. Así, lo que vence mientras hay una visita programada espera esa visita. Una cuota que vence después sigue su vencimiento, salvo que tenga visita propia: entonces manda esa fecha, sea antes o después del vencimiento. Una cuota cuyas pre-cargas `PENDING` cubren todo su saldo conserva su propia visita; con una pre-carga parcial sigue debiendo y recibe la visita del cliente. Con cualquier pre-carga pendiente, la cuota no entra en la planilla hasta que el admin resuelva el cobro: si lo aprueba y queda saldo, entra con las reglas normales. Una sola regla para la planilla y el detalle: `visitDateFor` en `collections.queries`.
- Planilla con "Trabajo diario" o "Solo vencidas": una visita futura saca de la planilla las cuotas vencidas del cliente y las que vencen el día de la planilla; el día de la visita entran; si la visita pasa sin cobro, vuelven a mora. La fecha que carga el cobrador con un cobro parcial es una visita más y alcanza a las demás vencidas. Sin visitas, una cuota que vence el día de la planilla entra como "vence hoy". "Todas las pendientes" no mira las visitas.
- Programan visitas (`SCHEDULED_VISIT`) el admin, el vendedor y el mixto, sobre cuotas `PENDING`/`PARTIAL`/`OVERDUE`, con fecha desde hoy y observación obligatoria. Se imputa al cobrador asignado del cliente. Programarla sobre una cuota no vencida también cubre las vencidas del cliente.

### Rentabilidad de préstamos (Reportes, rama vpsClaudio)
- `GET /reports/loans-profitability?date_from&date_to&group_by` (solo ADMIN, solo lectura, solo `LOAN`). Queries en `reports/loansProfitability.queries.js`.
- **Prorrateo:** el total pactado de un préstamo es Σ `original_amount` de sus cuotas sin las `PLAN_CHANGE_CANCELLED` (el mismo "total a devolver" del detalle). Cada peso cobrado cubre primero el importe original de la cuota y se reparte capital/interés en la proporción capital / total pactado. Lo que excede el importe original de la cuota es **mora**: ganancia, informada aparte. Las renovaciones (`RENEWAL`) son ganancia completa y no bajan el capital.
- Las reversiones restan; el excedente de un cobro se imputa a cada cuota hija (`ADVANCE_DISTRIBUTION`, que toma la jornada del padre) y el padre imputa a su cuota solo el resto. La fecha de un cobro es su jornada (caja → `business_days`) o `legacy_register_date`.
- Prestado en el período = préstamos aprobados en esa jornada, sin refinanciaciones (no sale dinero). Castigos: capital perdido = capital − capital recuperado.
- La cartera (capital en la calle, ganancia esperada/cobrada/por cobrar, mora pendiente, antigüedad del atraso) es de los préstamos `ACTIVE` a hoy y sale de `amount_paid` de las cuotas.

### Comisiones
- Solo ventas tipo SALE generan comisión: **total de la venta × `commission_rate`** (default 8%), donde total = enganche + suma de las cuotas generadas al aprobar (`original_amount`, el plan con interés). En contado el total es el precio. Se fija al aprobar: un cambio de plan posterior no la recalcula (#206). Las comisiones anteriores a #206 quedaron calculadas sobre `total_amount` (precio de contado) y no se recalcularon. La base queda guardada en `commissions.sale_amount` (migración 061; las anteriores con `total_amount`), y es lo que las pantallas muestran como "Venta".
- Se registra en la misma transacción atómica que aprueba el crédito.
- Las comisiones conservan su semana lunes-sábado. El Admin arma las liquidaciones con las comisiones que elija, cuando lo decida, con sueldo opcional.
- Liquidaciones (#228): `PENDING` (armada, editable) → `PAID` o `CANCELLED` (baja lógica con motivo). `commissions.liquidation_id` dice qué comisiones incluye; las liquidaciones anteriores a la migración 063 no lo tienen. Un solo camino de pago (`payLiquidation`), con egreso de Caja General. Orden de bloqueo: liquidación → comisiones por id → Caja General. `POST /commissions/liquidate` queda solo como transición.
- Sueldo (#228): uno por empleado y semana (lunes a domingo). El Admin elige la semana al armar, editar o pagar (`salary_week_start`, un lunes no futuro; por defecto la actual). Una liquidación pendiente la reserva y anularla la libera. La semana se calcula solo en `commissions/salaryWeek.js`, en hora de Argentina.
- La falta de pago de un crédito (mora, castigo) **no afecta** las comisiones: la venta genera la comisión, se liquida y listo. El cliente no definió otra regla; si la pide, se implementa aparte (#149). `REVERSED` queda en el CHECK de `commissions.status` reservado y sin uso (el filtro de `GET /commissions` lo sigue aceptando por compatibilidad y devuelve vacío).

### Caja — Modelo Operativo V4
**Fuente de verdad arquitectónica:** `docs/cash-model-v4.md`. Resumen:

- **Jornada (`business_days`)** = día contable del negocio. Estados: `OPEN → READY_TO_CLOSE → CLOSED → AUDITED`. `READY_TO_CLOSE` es reversible (vuelve a OPEN si se abre una nueva caja). El cierre formal a CLOSED es manual. El cierre forzado pasa las cajas OPEN a `PENDING_RECONCILIATION`, y una caja de una jornada CLOSED/AUDITED no acepta movimientos de dinero (`409 BUSINESS_DAY_CLOSED`); solo se concilia a posteriori (#171).
- **Caja operativa (`cash_sessions`)** = la caja de la jornada. **Cada jornada tiene una sola caja, siempre** (índice único total sobre `business_day_id`, migración 037) — sin importar su status (OPEN, PENDING_RECONCILIATION o CLOSED). No existen turnos secuenciales ni reapertura: una vez cerrada la caja de la jornada, no se puede abrir otra para esa misma jornada. `owner_user_id` representa al cajero responsable del turno, NO al dueño del dinero.
- **Cobradores NO administran cajas.** No abren, no cierran, no arquean. Solo registran pre-cargas. La pre-carga NO requiere caja abierta.
- **Imputación de movimientos:** todo cobro aprobado, gasto, conversión, enganche y reversión se imputa a la **caja activa de la jornada** (vía `cashSessions.queries.lockActiveSessionForCurrentJornada`). Si no hay caja activa → `409 NO_ACTIVE_SESSION`.
- **Aprobación = recepción del dinero.** No existe entidad de rendición ni `settled_at` — al aprobar una pre-carga, el dinero ya está en la empresa.
- **Caja General (`cash_accounts`)** = tesorería consolidada. Recibe drops, paga sueldos/comisiones/proveedores. `current_balance` cacheado con CHECK `>= 0` en DB.
- **Fondeo de la caja del día desde Caja General** (`POST /cash-sessions/:id/funding`, #128): baja Caja General (`SESSION_FUNDING` OUT, en efectivo o transferencia) y suma a la caja como ingreso con `source = 'GENERAL_CASH'`, en una transacción. No es capital nuevo, a diferencia de `opening_amount` y del ingreso manual (`source = 'MANUAL'`). Sin saldo en el medio → `409 INSUFFICIENT_CASH`/`INSUFFICIENT_TRANSFER`; idempotente por `client_request_id`.
- **Sueldos, comisiones, proveedores → SOLO Caja General** (vía endpoint público de `cash-accounts/:id/movements` o pago de liquidaciones). Nunca caja operativa.
- **Caja vieja dada de baja (#150):** el módulo `cashRegister`, las rutas `/api/cash-register` y las tablas `cash_registers` / `cash_movements` quedaron archivadas en el schema `archive` (migración 060; la app no las usa). La jornada de un cobro sale de `payments.cash_session_id` (o de `payments.legacy_register_date` si es anterior a las cajas, nunca de `approved_at`); el desglose por medio, de `payments.amount_cash` / `amount_transfer`.

### Configuración
- Parámetros del sistema en tabla `system_config` (leer siempre desde BD, no hardcodear).
- Función helper: `getValue(key)` en `systemConfig.queries.js`.

## Entidades principales
**Núcleo:** `users`, `customers`, `credits`, `products`, `product_variants`, `product_units`,
`credit_products`, `installments`, `payments`, `credit_down_payments`,
`collection_sheets`, `collection_sheet_details`, `customer_portal_events`, `customer_dni_changes`,
`commissions`, `commission_liquidations`, `salaries`,
`interest_rates`, `product_rates`, `system_config`, `token_blacklist`.

**Caja V4:** `branches`, `business_days`, `cash_sessions`, `cash_session_drops`,
`cash_session_closure_details`, `cash_accounts`, `cash_account_movements`.

## Módulos actuales en `src/modules/`
`auth` · `users` · `customers` · `products` · `productBrands` · `productCategories` ·
`productVariants` · `productUnits` · `productRates` · `interestRates` · `credits` ·
`installments` · `payments` · `collections` · `commissions` · `businessDays` ·
`cashSessions` · `cashAccounts` ·
`expenses` · `expenseCategories` · `reports` · `systemConfig` · `portal`

## Lo que NO hacer
- No mezclar lógica de negocio en rutas o controladores.
- No aprobar pagos sin el flujo de doble validación.
- No permitir que roles distintos de Admin accedan a aprobaciones o recuperación de contraseñas de usuarios del sistema. El portal del cliente (habilitar, deshabilitar, resetear contraseña, desbloquear) lo gestionan `ADMIN`, `SELLER`, `COLLECTOR` y `SELLER_COLLECTOR`; un `COLLECTOR` puro solo con sus clientes asignados (404 si no). Cada una de esas acciones queda en `customer_portal_events` con el usuario y la fecha (#227).
- No exponer datos sensibles innecesariamente en respuestas de API.
- No eliminar registros físicamente (siempre baja lógica: `status = 'INACTIVE'`/`'REJECTED'`; gastos: `status = 'CANCELLED'` con motivo, #172).
- **No leer el proyecto completo al iniciar. Leer solo lo necesario.**

## Referencia completa
- Casos de uso: `docs/claude-casos-de-uso.md`.
- **Modelo de Caja V4 (fuente de verdad arquitectónica):** `docs/cash-model-v4.md`.
