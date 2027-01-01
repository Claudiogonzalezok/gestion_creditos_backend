# Reglas de negocio y decisiones de diseño

## Tipos de crédito

| Aspecto | SALE | LOAN |
|---------|------|------|
| Tipo | Venta de productos | Préstamo en efectivo |
| Tasas | `product_rates` por `product_id` | `interest_rates` por rango de monto |
| `interest_rate` en credits | NULL | Valor del coeficiente |
| `historical_rate` en credit_products | Sí (congelado al aprobar) | N/A |
| Comisión | Sí (8% del total) | No |
| Enganche posible | Sí | No |
| Cuotas prepagadas | Sí | No |

## Modelo de productos

- `products` tiene: `description` (UNIQUE), `current_price`, `available_stock`, `category_id`, `status`.
- `credit_products` guarda `product_id`, `quantity`, `historical_price` y `historical_rate` (congelados al aprobar).
- El precio histórico se congela al **crear** la pre-venta; el `historical_rate` se congela al **aprobar**.
- El stock se descuenta automáticamente al **aprobar** el crédito, no al crearlo.
- No se puede desactivar un producto con créditos activos.

## Fórmula de cuotas

```javascript
// Redondea siempre hacia arriba al millar más cercano
cuota = Math.ceil(capital × (1 + rate) / n / 1000) × 1000
```

Para SALE con múltiples productos: se calcula por producto de forma proporcional
(`getProductInstallmentContribution`) y se suma. El `rate` de cada producto viene de
`product_rates`, buscado por `product_id + payment_frequency + installments_count`.

## Enganche (down_payment)

- El Vendedor lo ingresa al crear la pre-venta (opcional, solo SALE).
- `capital = total_amount - down_payment`.
- Se puede declarar con `down_payment_method` (legacy) o con el split `down_payment_cash` / `down_payment_transfer`; con ambos montos > 0 el método queda `MIXED`.
- Al aprobar → registra en `credit_down_payments` tipo `DOWN_PAYMENT`.
- El enganche **reduce el capital**. La comisión es sobre el **total de la venta**: (enganche + suma de las cuotas generadas al aprobar) × `commission_rate`, default 8%. En contado, precio × tasa. Fija al aprobar (#206).
- Impacta en caja directamente (no pasa por doble control de cobrador).

## Cuotas adelantadas al firmar (prepaid_installments)

- El Vendedor indica cuántas cuotas paga el cliente al momento de la venta (solo SALE).
- Al aprobar → marca esas cuotas como PAID, registra en `credit_down_payments` tipo `PREPAID_INSTALLMENT`.
- Corre las fechas restantes con `shiftInstallmentDates`.
- `original_due_date` guarda la fecha original para auditoría.

## Cobranzas: TODO va a pre-carga + aprobación del Admin (regla de negocio)

**Regla del dueño:** toda cobranza de cuotas se registra como *pre-carga* en estado
`PENDING` y recién impacta la caja cuando un **Admin la aprueba**
(`PATCH /payments/:id/approve`). No hay excepción por rol ni por tipo de cobro.

Aplica a **todas** las formas de cobrar una cuota:
- **Cobrador** cobra en la calle → crea pre-carga (`POST /payments`).
- **Admin** cobra una cuota → también crea pre-carga (`POST /payments`); **no** cobra directo.
- **Cancelación anticipada de crédito** (`PATCH /credits/:id/early-settlement`) → genera
  pre-carga(s) `PENDING` por el saldo a cancelar; el Admin las aprueba.

Consecuencias del diseño:
- Crear una pre-carga **no** mueve la caja y **no** requiere caja abierta (el cobrador es
  un actor de campo).
- El dinero entra a la caja **solo al aprobar**: ahí se exige caja operativa abierta y se
  imputa con desglose por medio (efectivo / transferencia).
- Mientras las pre-cargas `PENDING` de una cuota cubren todo su saldo, la cuota no admite
  una visita programada (`SCHEDULED_VISIT` → 409, #220): ese cobro ya está en camino. Al
  aprobarlas o rechazarlas, la visita se puede volver a programar. Con una pre-carga parcial
  la cuota sigue debiendo y la visita se puede programar o cambiar. El bloqueo es por cuota:
  una pre-carga en otra cuota no lo activa.

> **Excepción — enganche y cuotas prepagas al firmar:** es la única "cobranza" que no pasa
> por pre-carga, porque se cobra *dentro de la aprobación del crédito por el Admin* (esa
> aprobación ya es el control). Va a `credit_down_payments`, no a `payments`. Ver secciones
> "Enganche" y "Cuotas adelantadas al firmar".

> **Pendiente (a definir con el equipo):** hoy la cancelación anticipada con N cuotas crea
> N pre-cargas (N aprobaciones). Está en evaluación unificarla en **una sola pre-carga** que,
> al aprobarse, salde todas las cuotas en una operación atómica (reutilizando la distribución
> de `_applyPaymentToInstallments`).

### Pago directo (existe pero NO se usa)

El backend tiene un camino de **cobro directo** que inserta el pago ya `APPROVED`,
**salteando** la pre-carga y la aprobación:
- `POST /payments/admin-direct` → `adminDirect` → `createApproved` (`admin_direct = TRUE`).
- `PATCH /installments/:id/early-pay` → delega en `adminDirect`.

**Estado actual: NO se usan.** El frontend cobra siempre por pre-carga + aprobación, en línea
con la regla de negocio. Se conservan a propósito como mecanismo disponible **por si en el
futuro se decide que el Admin —y solo el Admin— pueda cobrar de forma directa** (sin la doble
aprobación). Si esa decisión no se toma, lo recomendable es deprecar ambos endpoints para que
la regla quede impuesta por diseño y nadie pueda cobrar sin aprobación ni siquiera por API.

## Flujo de cobro con adelanto automático

Al aprobar un pago (`PATCH /payments/:id/approve`):
1. Aplica el monto a la cuota principal.
2. Si `amount_received` supera el saldo y la cuota quedó PAID, aplica el excedente a cuotas siguientes en orden.
3. Cuota cubierta completa → PAID con nota "Pago adelantado".
4. Cuota cubierta parcial → PARTIAL.
5. Si se pagaron cuotas adicionales completas (`paidCount > 0`) → corre fechas con `shiftInstallmentDates`.
6. Verifica si el crédito quedó totalmente liquidado → SETTLED.

## Diferencia entre tablas de tasas

| Aspecto | `interest_rates` | `product_rates` |
|---------|-----------------|-----------------|
| Aplica a | LOAN | SALE |
| Filtro de monto | Sí (min/max_amount) | No |
| Lookup al aprobar | Por frecuencia + cuotas + monto | Por product_id + frecuencia + cuotas |

## `credit_down_payments` — separado de `payments`

Los enganches y las cuotas prepagadas **no van a la tabla `payments`**.
Van a `credit_down_payments` con `payment_type`:
- `DOWN_PAYMENT` — enganche al crear la venta
- `PREPAID_INSTALLMENT` — cuotas adelantadas al crear la venta

Ambos impactan en caja directamente sin necesitar aprobación del Admin.

## Cierre de caja

```
Total recaudado = cobros APPROVED + enganches + cuotas prepagadas (credit_down_payments)
Total egresos   = liquidaciones de comisiones + gastos del día (expenses)
Diferencia      = declared_cash - cash_amount (efectivo)
```

- Solo un cierre por día; es inmutable.
- Si hay pre-cargas PENDING → devuelve 409. Se puede forzar con `force: true`.
- El cierre vincula automáticamente las liquidaciones del día.

## Comisiones

- Solo para créditos SALE, al aprobar.
- Monto: total de la venta × `commission_rate` (configurable en `system_config`, default 8%). Total = enganche + suma de las cuotas generadas al aprobar; en contado, el precio (#206). Se guarda en `commissions.sale_amount`.
- Se acumulan en la tabla `commissions` con estado PENDING.
- Ciclo semanal: lunes a sábado. Cron job cierra el ciclo los sábados a las 23:59.
- Liquidación: el Admin la arma con las comisiones que elija, cuando lo decida, con sueldo fijo opcional.
- Una liquidación se arma (PENDING), se paga (PAID) o se anula (CANCELLED), y guarda qué comisiones incluye (#228). Sale de Caja General.
- Sueldo: uno por empleado y semana (lunes a domingo). El Admin elige la semana al armar, editar o pagar (`salary_week_start`, un lunes no futuro; por defecto la actual). Una liquidación pendiente la reserva y anularla la libera. No depende de las semanas de las comisiones.
- Nunca se eliminan registros de comisión; las reversiones son registros negativos.

## Mora

- Cron job diario (02:00 hs): PENDING → OVERDUE cuando venció + días de gracia configurados.
- Tasa diaria configurable (`penalty_rate_daily`, default 0.5%).
- Tope máximo configurable (`penalty_max_rate`, default 50% del monto original).
- El Admin puede aplicar o condonar mora manualmente.
- `penalty_amount` y `amount_due` se actualizan en `installments`.

## Autenticación JWT doble

- Sistema interno: `JWT_SECRET_INTERNAL`, audiencia `sistema-interno`, expira 8 hs.
- Portal cliente: `JWT_SECRET_PORTAL`, audiencia `portal-cliente`, expira 30 min.
- Blacklist en `token_blacklist` — cron job limpia tokens expirados (04:00 hs).
- `force_relogin_at` en `users` invalida tokens emitidos antes del cambio de rol.
- Contraseña temporal: `is_temp_password = true` bloquea todos los endpoints salvo `/me/change-password`.

## Reglas de seguridad de acceso

- Admin es el único que puede resetear contraseñas y desbloquear cuentas de usuarios del sistema.
- El portal del cliente (habilitar, deshabilitar, resetear contraseña, desbloquear) lo gestionan `ADMIN`, `SELLER`, `COLLECTOR` y `SELLER_COLLECTOR`; un `COLLECTOR` puro solo con sus clientes asignados (404 si no). Cada una de esas acciones queda en `customer_portal_events` con el usuario y la fecha (#227).
- El DNI del cliente es su usuario del portal. Lo cambian `ADMIN`, `SELLER` y `SELLER_COLLECTOR` desde la edición del cliente (#229), y cada cambio real queda en `customer_dni_changes` con el DNI anterior, el nuevo, el usuario y la fecha, en la misma sentencia que el cambio (#235). Por ahora solo en la base, sin endpoint ni pantalla.
- Bloqueo tras 3 intentos fallidos (configurable en `system_config`).
- No existe recuperación automática por email — los usuarios del sistema pasan por el Admin y los clientes del portal, por el personal interno.
- El Admin no puede desactivarse si es el único Admin activo.
- Un Cobrador con clientes asignados no puede cambiar de rol.

## Planillas de cobro

- El Admin genera la planilla para un Cobrador y una fecha.
- La planilla incluye cuotas PENDING, OVERDUE y PARTIAL según el filtro elegido (default `ALL_PENDING`).
- Si el filtro no devuelve cuotas → 409 y no se genera planilla.
- No modifica estados — es informativa (snapshot del momento).
- Si se regenera para el mismo cobrador y fecha, la anterior pasa a `REGENERATED` (baja lógica, se conserva el historial). Con `skip_if_exists` no se regenera: se devuelve la existente.
- Cobradores y no-admins no ven las planillas `REGENERATED`.
- Cada cobrador solo ve su propia planilla.

## Próxima visita (#204, #218)

- **Dónde se guarda:** por cuota. Sale de `collection_attempts.next_visit_date` (visita programada, "no pagó", "no encontrado"; las anuladas no cuentan) o de `payments.next_visit_date` de un cobro `PENDING` o `APPROVED` (los rechazados no cuentan). Por cuota manda la más reciente por `created_at` (CTE `latest_next_visit`).
- **Visita del cliente:** la más reciente entre las cuotas de todos sus créditos `ACTIVE` (CTE `customer_next_visit`). La visita es del cliente, no del crédito.
- **A qué cuotas alcanza** (`visitDateFor` en `collections.queries`, la misma regla en la planilla y en el detalle):
  - Cuota que **vence hasta la fecha de referencia**, ese día incluido (en la planilla, su fecha; en el detalle, hoy), de cualquier crédito del cliente: manda la visita del cliente. Así, una cuota que vence mientras hay una visita programada queda cubierta, aunque el cliente no tuviera vencidas al programarla.
  - Cuota que **vence después**: sigue su vencimiento. Si tiene visita propia, manda esa fecha, sea antes o después del vencimiento.
  - Cuota con **pre-carga `PENDING` por todo su saldo** (sola o sumando varias): conserva su propia visita; la visita programada en otra cuota no la cambia.
  - Cuota con **pre-carga `PENDING` parcial**: sigue debiendo, así que recibe la visita del cliente como cualquier otra, y se le puede programar o cambiar la visita.
  - En los dos casos la cuota no entra en la planilla hasta que el admin resuelva el cobro. Si lo rechaza, vuelve a entrar; si lo aprueba y queda saldo, entra con las reglas normales y la visita que tenga.
  - La fecha que carga el cobrador con un cobro parcial cuenta como visita del cliente aunque el cobro esté pendiente, y alcanza a sus demás cuotas vencidas.
- **En la planilla** (filtros "Trabajo diario" y "Solo vencidas"):
  - visita futura → las cuotas vencidas del cliente no entran;
  - el día de la visita → entran;
  - visita pasada sin cobro → vuelven como mora;
  - una cuota que vence el día de la planilla también espera la visita futura del cliente; sin visitas, entra como "vence hoy".
  - "Todas las pendientes" trae todas las cuotas con saldo y no mira las visitas.
- **En el detalle del crédito:** las cuotas con saldo vencidas o que vencen hoy muestran la visita del cliente y quién la programó; las que vencen después y las que tienen pre-cargas pendientes por todo su saldo, solo la propia. Una cuota pagada no muestra visita.
- **Quién programa** (`SCHEDULED_VISIT`): admin, vendedor y mixto, sobre cuotas `PENDING`, `PARTIAL` u `OVERDUE`, con fecha desde hoy y observación obligatoria. Queda imputada al cobrador asignado del cliente, para que caiga en su planilla. Programarla sobre una cuota no vencida también cubre las vencidas del cliente.
