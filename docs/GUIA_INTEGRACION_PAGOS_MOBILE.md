# Pagos y monedero: cambios en la app móvil

Guía para **YouConnextApp** (React Native 0.85, Expo 56).

**Requisito:** el backend nuevo de usuarios y trayectos debe estar desplegado. Antes, `accumulatedAmount` no existe y el estado del pago no es fiable.


## Resumen

| #   | Cambio                                                      | Tipo   |
| --- | ----------------------------------------------------------- | ------ |
| 1   | Conexión con los dos servicios, errores y enlaces de la app | Base   |
| 2   | Pagar una reserva                                           | Nuevo  |
| 3   | Reservar por QR                                             | Nuevo  |
| 4   | Mis reservas con estado del pago                            | Nuevo  |
| 5   | Cancelar una reserva                                        | Cambio |
| 6   | Monedero con total ganado                                   | Nuevo  |
| 7   | Aviso de pago pendiente                                     | Nuevo  |

## 1. Base

### Servicios

| Servicio  | Rutas de esta guía |
| --------- | ------------------ |
| Usuarios  | `/api/payment/*`   |
| Trayectos | `/api/reserva/*`   |

Los dos aceptan `Authorization: Bearer <token>`. `src/services/api.js` usa una sola `baseUrl`, así que necesita una por servicio.

### Errores

| HTTP | Código                        | Cuándo                            | Mensaje para el usuario                                 |
| ---- | ----------------------------- | --------------------------------- | ------------------------------------------------------- |
| 403  | `PAYMENTS_BLOCKED`            | Reservar con los pagos bloqueados | No puedes hacer reservas de pago. Contacta con soporte. |
| 409  | `TRIP_ALREADY_FINISHED`       | Cancelar un viaje finalizado      | Este viaje ya ha terminado y no se puede cancelar.      |
| 400  | `STRIPE_BALANCE_INSUFFICIENT` | Retirar más de lo disponible      | No tienes suficiente saldo disponible.                  |
| 404  | `STRIPE_ACCOUNT_NOT_FOUND`    | Usuario sin cuenta de cobros      | Configura tu cuenta para recibir pagos.                 |
| 502  | –                             | Falló el pago o el reembolso      | No se ha podido completar. Inténtalo de nuevo.          |

**El código llega en un campo distinto según el servicio:** `errorCode` en usuarios y `code` en trayectos. Lee siempre `json.errorCode ?? json.code`.

`api.js` lee hoy `data.error`, un campo que estos servicios no envían. Guarda el código y el estado HTTP:

```js
const error = new Error(data.message || "Error en la petición");
error.status = response.status;
error.code = data.errorCode ?? data.code;
throw error;
```

### Enlaces `youconnext://`

Stripe vuelve a la app con `youconnext://`, pero `app.json` no declara ese esquema. Sin él, la app no se abre al terminar el pago.

1. Añade `"scheme": "youconnext"` dentro de `expo` en `app.json`.
2. Como existe la carpeta `android/`, comprueba que el esquema llega a `AndroidManifest.xml`.
3. Configura `linking` en `NavigationContainer` con las rutas `reservas` y `perfil`.
4. Genera una compilación nueva: no basta con recargar JavaScript.

## 2. Pagar una reserva

`POST /api/reserva` (trayectos):

```js
import * as WebBrowser from "expo-web-browser"; // npx expo install expo-web-browser

const returnUrl =
  `${USERS_URL}/api/payment/stripe-redirect?target=` +
  encodeURIComponent("youconnext://reservas");

// post: tu método de petición, contra el servicio de trayectos
const res = await post("/api/reserva", {
  user_id: userId,
  trayecto_id: trayectoId,
  return_url: returnUrl,
});

if (res.stripe_url) {
  await WebBrowser.openAuthSessionAsync(res.stripe_url, "youconnext://reservas");
}
await recargarReservas(); // siempre, haya pagado o no
```

- **Sin `stripe_url` el viaje es gratis** y ya está confirmado.
- Stripe solo admite direcciones web para volver; por eso se pasa por `stripe-redirect`, que abre la app.
- Stripe vuelve igual si se paga que si se cancela. **Volver no demuestra que se haya pagado:** consulta la reserva.
- Si sigue en `pending`, repite cada 2 segundos, 5 veces como máximo. Después muestra «Falta pagar».
- Recarga también cuando la app vuelva a primer plano (`AppState`), por si se cierra el navegador.

## 3. Reservar por QR

`POST /api/reserva/qr` (trayectos), con `trayecto_id`, `lat` y `lng` obligatorios.

- Sin `requires_payment`: reserva confirmada.
- Con `requires_payment: true` y `stripe_url`: abre el pago como en el apartado 2.
- Con `requires_payment: true` **sin `stripe_url`**: pide el enlace con `POST /api/reserva` y el mismo `trayecto_id`. **Ahora mismo ocurre en todos los viajes de pago por QR**, por un fallo conocido del backend.

El QR actual contiene `youconnext://unirse/<id>`. Ese `<id>` tiene que ser el del trayecto en el servicio de trayectos.

## 4. Mis reservas

`GET /api/reserva/userId/:userId?page=1&limit=20` (trayectos). La lista está en `data` y la paginación en `pagination`. Cada reserva incluye su `trayecto`.

`status: "completed"` significa **reserva confirmada, no pago cobrado**. El cobro está en `stripe_payment_intent_status`:

| Valor        | Significado                                                  |
| ------------ | ------------------------------------------------------------ |
| `null`       | Sin pago todavía, viaje gratis o reserva antigua             |
| `authorized` | Dinero retenido en la tarjeta. Se cobra al terminar el viaje |
| `captured`   | Cobrado                                                      |
| `canceled`   | No se cobró: la retención se anuló o caducó                  |
| `refunded`   | Se cobró y se devolvió                                       |

En los viajes a menos de 6 días el dinero se retiene y se cobra al terminar. En los más lejanos se cobra al reservar y el conductor lo recibe cuando acaba el viaje.

```js
export function getReservaPago(reserva) {
  const { status, stripe_payment_intent_status: pago, trayecto } = reserva;
  const gratis = Number(trayecto?.precio_conductor) === 0;
  const finalizado = trayecto?.status === "finalizado";

  if (status === "canceled") {
    if (pago === "refunded") return { key: "refunded", label: "Cancelada · Dinero devuelto" };
    return { key: "canceled", label: "Cancelada" };
  }
  if (status === "pending") return { key: "to_pay", label: "Falta pagar" };
  if (gratis) return { key: "free", label: "Confirmada · Gratis" };

  switch (pago) {
    case "authorized":
      return { key: "held", label: "Confirmada · Pago retenido" };
    case "captured":
      return { key: "paid", label: "Pagada" };
    case "refunded":
      return { key: "refunded", label: "Dinero devuelto" };
    case "canceled":
      return finalizado
        ? { key: "debt", label: "Viaje sin pagar" }
        : { key: "confirmed", label: "Confirmada" };
    default:
      return { key: "confirmed", label: "Confirmada" };
  }
}
```

### Completar pago (`to_pay`)

1. Si `status` es `pending` y hay `stripe_url`, abre ese enlace. Caduca a las 24 horas; entonces la reserva se cancela sola y hay que reservar otra vez.
2. Si es `pending` y `stripe_url` es `null`, repite `POST /api/reserva` con el mismo `trayecto_id`: reutiliza la reserva y devuelve un enlace nuevo. Si el viaje está lleno, responde 404.
3. Desactiva el botón mientras se abre, para no crear dos enlaces.

El `stripe_url` guardado vuelve a la dirección indicada al crear la reserva, por eso conviene enviar siempre `return_url`.

### Viaje sin pagar (`debt`)

Un viaje hecho cuyo cobro falló aparece como «Viaje sin pagar» (`debt`). Un administrador envía entonces un enlace de pago válido 24 horas.

- Muestra: «No pudimos cobrar este viaje. Te enviaremos un enlace de pago por email».
- **No pongas un botón de pagar:** no hay ningún endpoint que devuelva ese enlace al usuario, y `stripe_url` es el enlace antiguo.
- Cuando se paga, la reserva pasa sola a `captured`.

## 5. Cancelar una reserva

`DELETE /api/reserva/:id` libera la retención o devuelve el dinero, según el caso. La app no tiene que hacer nada más.

- Antes de confirmar, avisa: «Si ya has pagado, te devolveremos el dinero».
- No muestres el botón si el viaje está `finalizado`: responde `409 TRIP_ALREADY_FINISHED`.
- Con un `502` la reserva **no** se ha cancelado. Deja la tarjeta como estaba y permite reintentar.
- Al terminar, vuelve a pedir las reservas en lugar de quitar la tarjeta.

## 6. Monedero

`GET /api/payment/cash-balance` (servicio de usuarios) devuelve ahora un campo más:

```json
{
  "status": "Success",
  "availableAmount": "0.00",
  "pendingAmount": "3.15",
  "accumulatedAmount": "7.94"
}
```

Los tres importes son **texto en euros**; conviértelos con `Number()`.

| Campo               | Texto en pantalla            | Qué es                                                                          |
| ------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| `accumulatedAmount` | **Total ganado** (en grande) | Lo ganado como conductor, sin comisiones y menos reembolsos. No baja al retirar |
| `pendingAmount`     | En camino                    | Cobrado, pero Stripe tarda unos días en liberarlo                               |
| `availableAmount`   | Disponible para retirar      | Lo único que se puede retirar                                                   |

- El botón de retirar depende solo de `availableAmount`.
- Con `accumulatedAmount > 0` y los otros dos a 0, muestra: «Tus ganancias ya se han enviado a tu banco».
- Añade `?force=true` al refrescar a mano o después de una retirada; sin él, el saldo de Stripe puede tener hasta 60 segundos.
- No uses `economia.total_ganado` de las estadísticas como dinero recibido: también suma viajes sin cobrar todavía.

**Retirar:** `POST /api/payment/payout` con `{ "amount": 1250, "currency": "eur" }`. El importe va en **céntimos**. Si va bien, responde `status: "Success"`.

**Movimientos:** `GET /api/payment/movements` devuelve `movements`. Pinta `amounts.formatted_eur` y usa `amounts.is_negative` para el signo. Contempla dos tipos que ahora aparecen con los reembolsos:

| `type`            | Texto                     |
| ----------------- | ------------------------- |
| `refund`          | Reembolso recibido        |
| `refund_reversal` | Pago devuelto al pasajero |

## 7. Aviso de pago pendiente

Cuando un administrador reclama un cobro fallido, el pasajero recibe un email y una notificación push:

```json
{
  "title": "Tienes un pago pendiente",
  "body": "Completa el pago de 11,93 € de tu último viaje.",
  "data": { "type": "payment_recovery", "url": "https://checkout.stripe.com/..." }
}
```

Al tocarla, abre `data.url` en el navegador:

```js
function abrirPagoPendiente(data) {
  if (data?.type !== "payment_recovery") return;
  // Solo se abren enlaces de Stripe, venga de donde venga la notificación.
  if (!String(data.url).startsWith("https://checkout.stripe.com/")) return;
  WebBrowser.openBrowserAsync(data.url);
}
```

- Contempla los dos casos: app abierta o en segundo plano, y app cerrada que se abre desde la notificación.
- El enlace dura 24 horas. Al pagar, vuelve a `youconnext://perfil`.
- La copia revisada no incluye `expo-notifications`. El registro del dispositivo depende del servicio de notificaciones, que no se ha revisado para esta guía.

## No uses

- **`POST /api/reserva/resume`:** falla con las reservas que nunca se llegaron a pagar. Usa `stripe_url`.
- **`POST /api/payment/payment-intent/capture`, `/cancel` y `/trayecto/capture`:** los llama el backend. Desde la app se usan las rutas de reservas.
- **`/api/admin/payments/*`:** solo para el panel de administración.

## Comprobación

Tarjetas de prueba, con cualquier fecha futura y CVC: `4242 4242 4242 4242` (correcta) y `4000 0000 0000 0002` (rechazada). Pruébalo en Android y en iOS.

- [ ] Al pagar, la app se abre sola en las reservas.
- [ ] Cerrar el navegador sin pagar muestra «Falta pagar», y el botón abre el pago.
- [ ] Un viaje gratis queda confirmado sin pasar por Stripe.
- [ ] Un viaje de pago por QR permite pagar.
- [ ] Pagar un viaje a menos de 6 días muestra «Pago retenido»; al finalizarlo, «Pagada».
- [ ] Cancelar una reserva pagada muestra «Dinero devuelto» o «Cancelada».
- [ ] Un usuario bloqueado ve el mensaje de soporte.
- [ ] La notificación de pago pendiente abre Stripe con la app abierta y cerrada.
- [ ] El monedero muestra los tres importes y no deja retirar más de lo disponible.
