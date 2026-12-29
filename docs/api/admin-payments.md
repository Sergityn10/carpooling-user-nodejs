# Gestión de pagos (admin) (`/api/admin/payments`)

Pagos de reservas, cobros fallidos y deudas. Todos los endpoints exigen rol `admin`.

**Stripe manda:** ninguna acción marca un pago como cobrado a mano. Cada una relee el pago en Stripe, comprueba que es posible, actúa allí y guarda el resultado.

| Endpoint | Uso |
|---|---|
| `GET /` | Lista paginada. Filtros: `scope` (`attention` \| `all`), `user_id`, `trip_id`, `reservation_ids` (separados por comas), `state` (`pending`, `held`, `charged`, `canceled`, `refunded`), `incident_type`, `from`, `to`, `page`, `limit` (máx. 100) |
| `GET /summary?user_id=` | Incidencias abiertas, deuda y retenciones por caducar. Con `user_id`, también si tiene los pagos bloqueados |
| `GET /:id` | Detalle, estado real en Stripe, reserva, viaje, historial y `allowed_actions` |
| `POST /:id/:action` | Ejecuta una acción. Body: `{ "reason": "..." }` |
| `POST /api/admin/payment-incidents/:id/dismiss` | Cierra una incidencia sin mover dinero. Body: `{ "reason": "..." }` |
| `PATCH /api/admin/users/:id/payment-block` | Bloquea o desbloquea las reservas de pago. Body: `{ "blocked": true, "reason": "..." }` |

## Acciones

| Estado en Stripe | Acciones |
|---|---|
| Retenido (`requires_capture`) | `capture` (salvo reserva cancelada o pago duplicado), `release` |
| Cobrado (`succeeded`) | `refund` (total); `transfer` si está en custodia y el viaje ha finalizado |
| Cancelado (`canceled`) con el viaje hecho | `recovery-link` |
| Cualquiera | `sync` |

`recovery-link` crea un Checkout de 24 h por el importe original, con cobro inmediato y transferencia al conductor, y avisa al pasajero por email y push. Antes caduca el enlace anterior, y responde `409 ALREADY_PAID` si ya se pagó.

**Errores:** `404 PAYMENT_NOT_FOUND`, `409 ACTION_NOT_ALLOWED`, `409 ALREADY_PAID`, `409 INCIDENT_CLOSED`, `502 STRIPE_ERROR`.

Si `reason` falta o tiene menos de 3 caracteres se responde `400`. Todas las acciones quedan en `payment_admin_actions`, también las que fallan.

## Incidencias (`payment_incidents`)

| Tipo | Significado | Se cierra sola cuando |
|---|---|---|
| `authorization_expired` | Viaje hecho sin cobrar: es una deuda del pasajero | Se paga el enlace de recobro |
| `capture_failed` | Falló el cobro de una retención | Se cobra, se cancela o se reembolsa |
| `payment_failed` | Tarjeta rechazada | El pasajero paga o el pago se cancela |
| `charged_reservation_canceled` | Hay dinero de una reserva cancelada | Se libera o reembolsa |
| `duplicate_payment` | La reserva ya tenía otro pago activo | Se libera o reembolsa |
| `driver_transfer_failed` | Cobrado, pero sin transferir al conductor | Se transfiere o reembolsa |

Las que cierra un admin (`dismissed`) no se vuelven a abrir.

## Bloqueo

Usa `wallet_configs.payments_enabled`. Un usuario bloqueado recibe `403 PAYMENTS_BLOCKED` al reservar, pero puede pagar sus enlaces de recobro. No hay bloqueo automático.

## Conciliación

`paymentReconciliationService` compara los pagos de los últimos 35 días con Stripe y repite el tratamiento del webhook perdido. En Stripe solo lee. ms-trayectos hace lo mismo con sus reservas.

| Variable | Servicio | Descripción | Default |
|---|---|---|---|
| `PAYMENT_RECONCILE_ENABLED` | user | `false` la desactiva | activada |
| `PAYMENT_RECONCILE_INTERVAL_MS` | user | Intervalo | `1800000` (30 min) |
| `RESERVA_PAYMENT_RECONCILE_CRON_SCHEDULE` | trayectos | Cron de reservas | `*/15 * * * *` |
| `STRIPE_EXTENDED_AUTHORIZATION` | user | `true` solo si Stripe ha habilitado las autorizaciones extendidas. Si no, el checkout falla | desactivada |
| `INTERNAL_SERVICE_API_KEY` | user, trayectos, notificaciones | Misma clave en los tres. Sin ella no salen emails ni push | – |
