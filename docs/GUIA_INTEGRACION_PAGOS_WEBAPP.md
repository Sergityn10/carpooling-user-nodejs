# Pagos y monedero: cambios en la webapp

Guía para `carpooling-webapp/next-webapp`. Las rutas de archivos son relativas a esa carpeta.

**Requisito:** el backend nuevo de usuarios y trayectos debe estar desplegado. Antes, `accumulatedAmount` no existe y el estado del pago no es fiable.

## Resumen

| # | Cambio | Tipo | Archivo |
|---|---|---|---|
| 1 | «Mis reservas» sale siempre vacía | Error | `src/app/profile/reservas/page.js` |
| 2 | Reservar un viaje gratis lleva a una página que no existe | Error | `src/app/trayecto/[id]/page.js` |
| 3 | Los errores de pago muestran un mensaje equivocado | Error | `src/controllers/reservasController.js`, `src/utils/errorMessages.js` |
| 4 | La retirada usa un límite equivocado y no refresca el saldo | Error | `src/app/config/dashboard/wallet/page.js` |
| 5 | Total ganado en el monedero | Nuevo | `src/app/config/dashboard/wallet/page.js` |
| 6 | Estado del pago y botón «Completar pago» | Nuevo | `src/components/Reservas/CardReserva.jsx` |
| 7 | Vuelta desde Stripe | Nuevo | `src/app/trayecto/[id]/page.js`, `src/app/profile/reservas/page.js` |

Empieza por el 1: sin él no se ve nada del 6.

## 1. «Mis reservas» sale vacía

La API devuelve la lista en `data`, pero la página lee `pasajerosList`. Además llega paginada, de 10 en 10.

```js
const list = Array.isArray(response?.data) ? response.data : [];
```

Pide `api/reserva/userId/${userId}?page=1&limit=100` (100 es el máximo) o añade paginación con `response.pagination`.

`pasajerosList` sigue siendo correcto en `obtenerPasagerosPorTrayectoId`; ahí no lo cambies.

## 2. Reservar un viaje gratis

En los viajes gratis la respuesta no trae `stripe_url`, y `window.location.href = undefined` abre `/trayecto/undefined`. En `handleReserve`:

```js
const res = await RESERVASCONTROLLER.crearReserva({
  user_id: userId,
  trayecto_id: id,
  return_url: `${window.location.origin}/profile/reservas?pago=vuelta`,
});
if (res.stripe_url) {
  window.location.href = res.stripe_url;
} else {
  router.push("/profile/reservas"); // gratis: ya está confirmada
}
```

## 3. Mensajes de error

| HTTP | Código | Cuándo | Mensaje para el usuario |
|---|---|---|---|
| 403 | `PAYMENTS_BLOCKED` | Reservar con los pagos bloqueados | No puedes hacer reservas de pago. Contacta con soporte. |
| 409 | `TRIP_ALREADY_FINISHED` | Cancelar un viaje finalizado | Este viaje ya ha terminado y no se puede cancelar. |
| 400 | `STRIPE_BALANCE_INSUFFICIENT` | Retirar más de lo disponible | No tienes suficiente saldo disponible. |
| 404 | `STRIPE_ACCOUNT_NOT_FOUND` | Usuario sin cuenta de cobros | Configura tu cuenta para recibir pagos. |
| 502 | – | Falló el pago o el reembolso | No se ha podido completar. Inténtalo de nuevo. |

**El código llega en un campo distinto según el servicio:** `errorCode` en usuarios y `code` en trayectos. Lee siempre `json.errorCode ?? json.code`.

Hoy `reservasController.js` solo lee `errorCode`, así que un usuario bloqueado ve «No tienes permisos» y quien cancela un viaje terminado ve «Ya existe un registro con estos datos».

- En `crearReserva`, `eliminarReserva` y la confirmación del viaje, pasa el código a `ApiError`. `eliminarReserva` ahora no pasa ninguno: `readErrorFromResponse` tiene que devolver también el código.
- Añade los códigos de la tabla a `ERROR_CODE_MESSAGES`.
- En `paymentController.js`, lanza `ApiError` con `status` y `errorCode` en lugar de `Error`.
- En `CardReserva.jsx`, cambia `alert(e?.message)` por `getErrorMessage(e)`.

## 4. Retirar dinero

`POST /api/payment/payout` recibe el importe en **céntimos** y responde `{ "status": "Success", "payout": { ... } }`. En `handleWithdraw`:

- La condición de éxito busca `"ok"`, `transfer` o `id`, y nunca se cumple. Usa `res?.status === "Success"`.
- El límite se compara con `instant_available`, pero la retirada es normal. Compara con `availableAmount`.
- Al terminar, vuelve a pedir el saldo con `?force=true` en lugar de recargar la página.

## 5. Monedero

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

| Campo | Texto en pantalla | Qué es |
|---|---|---|
| `accumulatedAmount` | **Total ganado** (en grande) | Lo ganado como conductor, sin comisiones y menos reembolsos. No baja al retirar |
| `pendingAmount` | En camino | Cobrado, pero Stripe tarda unos días en liberarlo |
| `availableAmount` | Disponible para retirar | Lo único que se puede retirar |

- El botón de retirar depende solo de `availableAmount`.
- Con `accumulatedAmount > 0` y los otros dos a 0, muestra: «Tus ganancias ya se han enviado a tu banco».
- Añade `?force=true` al refrescar a mano o después de una retirada; sin él, el saldo de Stripe puede tener hasta 60 segundos.
- No uses `economia.total_ganado` de las estadísticas como dinero recibido: también suma viajes sin cobrar todavía.

## 6. Tarjeta de reserva

`status: "completed"` significa **reserva confirmada, no pago cobrado**. El cobro está en `stripe_payment_intent_status`:

| Valor | Significado |
|---|---|
| `null` | Sin pago todavía, viaje gratis o reserva antigua |
| `authorized` | Dinero retenido en la tarjeta. Se cobra al terminar el viaje |
| `captured` | Cobrado |
| `canceled` | No se cobró: la retención se anuló o caducó |
| `refunded` | Se cobró y se devolvió |

En los viajes a menos de 6 días el dinero se retiene y se cobra al terminar. En los más lejanos se cobra al reservar y el conductor lo recibe cuando acaba el viaje.

Función para obtener la etiqueta (por ejemplo, en `src/utils/reservaPago.js`):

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

### Cancelar

`DELETE /api/reserva/:id` libera la retención o devuelve el dinero, según el caso. La app no tiene que hacer nada más.

- Antes de confirmar, avisa: «Si ya has pagado, te devolveremos el dinero».
- No muestres el botón si el viaje está `finalizado`: responde `409 TRIP_ALREADY_FINISHED`.
- Con un `502` la reserva **no** se ha cancelado. Deja la tarjeta como estaba y permite reintentar.
- Al terminar, vuelve a pedir las reservas en lugar de quitar la tarjeta.

### Viaje sin pagar (`debt`)

Un viaje hecho cuyo cobro falló aparece como «Viaje sin pagar» (`debt`). Un administrador envía entonces un enlace de pago válido 24 horas.

- Muestra: «No pudimos cobrar este viaje. Te enviaremos un enlace de pago por email».
- **No pongas un botón de pagar:** no hay ningún endpoint que devuelva ese enlace al usuario, y `stripe_url` es el enlace antiguo.
- Cuando se paga, la reserva pasa sola a `captured`.

## 7. Vuelta desde Stripe

Stripe vuelve a `return_url` **tanto si se paga como si se cancela**, así que volver no demuestra que se haya pagado.

Al entrar en `/profile/reservas?pago=vuelta`:

1. Pide las reservas.
2. Si la reserva sigue en `pending`, repite cada 2 segundos, 5 veces como máximo: la confirmación puede tardar un poco.
3. Si continúa en `pending`, muestra «Falta pagar» con el botón «Completar pago», no un error.

## No uses

- **`POST /api/reserva/resume`:** falla con las reservas que nunca se llegaron a pagar. Usa `stripe_url`.
- **`POST /api/payment/payment-intent/capture`, `/cancel` y `/trayecto/capture`:** los llama el backend. Desde la app se usan las rutas de reservas.
- **`/api/admin/payments/*`:** solo para el panel de administración.

## Comprobación

Tarjetas de prueba, con cualquier fecha futura y CVC: `4242 4242 4242 4242` (correcta) y `4000 0000 0000 0002` (rechazada).

- [ ] «Mis reservas» muestra las reservas del usuario.
- [ ] Un viaje gratis queda confirmado sin pasar por Stripe.
- [ ] Pagar un viaje a menos de 6 días muestra «Pago retenido»; al finalizarlo, «Pagada».
- [ ] Volver de Stripe sin pagar muestra «Falta pagar», y el botón abre el pago.
- [ ] Tras una tarjeta rechazada se puede pagar con otra.
- [ ] Cancelar una reserva pagada muestra «Dinero devuelto» o «Cancelada».
- [ ] Un usuario bloqueado ve el mensaje de soporte.
- [ ] El monedero muestra los tres importes y no deja retirar más de lo disponible.
