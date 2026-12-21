# Modo invitado (navegación sin sesión)

Un invitado es una petición **sin token**: no hay cuenta, ni tabla, ni token de invitado.
Puede **consultar** información pública, pero no puede guardar nada. Cualquier escritura
o dato personal sigue exigiendo sesión.

## Endpoints disponibles sin sesión

| Endpoint | Qué ve un invitado |
| --- | --- |
| `GET /api/events` | Listado de eventos |
| `GET /api/events/nearby` | Eventos cercanos |
| `GET /api/events/discover` | Feed genérico (proximidad, fecha y popularidad), sin personalizar. `scope=enterprise` devuelve una lista vacía |
| `GET /api/events/trending` | Eventos populares |
| `GET /api/events/:id`, `/:id/details` | Detalle del evento y `total_participants`. **Sin** lista de asistentes ni email/teléfono del organizador |
| `GET /api/events/:id/participants` | Solo `total_participants` |
| `GET /api/tags` | Etiquetas para los filtros |
| `GET /api/users/:id/profile` | Perfil público **sin** fecha de nacimiento, género, ciudad ni provincia |
| `GET /api/users/:id/public`, `POST /api/users/public/batch` | Nombre y foto (máx. 50 por lote) |
| `GET /api/payment/cotizar` | Cálculo de precio |

Todo lo demás responde `401` con `code: "AUTH_REQUIRED"`.

## Implementación (backend)

- Los endpoints públicos usan el middleware `publicRead` (`app/middlewares/publicAccess.js`):
  1. `authorization.tryAuthenticate`: si hay sesión, resuelve `req.user` (y renueva el access token caducado con el refresh token); si no, sigue como anónimo.
  2. `publicReadLimiter`: limita por IP **solo** a los anónimos (60 peticiones/min por defecto, configurable con `PUBLIC_READ_RATE_LIMIT`). Si se supera: `429 PUBLIC_RATE_LIMIT`.
- En los controladores, `isAnonymousRequest(req)` decide qué campos se ocultan.
- Para abrir un endpoint nuevo al modo invitado:
  - Solo `GET`.
  - Usar `publicRead` en lugar de `authorization.isLoged`.
  - No asumir `req.user`: usar `req.user?.id`.
  - Revisar qué datos personales devuelve a un anónimo.
  - Añadirlo a `test/guest/publicAccess.test.js`.
- `GET /api/users/:id/info` mantiene `tryAuthenticate` **sin** límite por IP porque lo consume el microservicio de trayectos de servidor a servidor.

## Integración en el frontend

- Botón "Explorar sin cuenta": entra en la app sin llamar a login y sin token.
- No llamar a `/api/auth/validate` en bucle en modo invitado: un `401` ahí es lo esperado.
- Interceptar respuestas `401`:
  - `AUTH_REQUIRED`: mostrar "Crea una cuenta o inicia sesión para continuar" y guardar la ruta actual para volver a ella tras el registro.
  - `TOKEN_INVALID`: la sesión ha caducado; intentar `POST /api/auth/refresh` y, si falla, volver a login.
- `429 PUBLIC_RATE_LIMIT`: sugerir iniciar sesión.
