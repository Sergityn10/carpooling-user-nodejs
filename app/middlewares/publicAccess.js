import { authorization } from "./authorization.js";
import { publicReadLimiter } from "./rateLimiter.js";

/**
 * Cadena de middlewares para endpoints de SOLO LECTURA accesibles sin sesión
 * (modo invitado).
 *
 * - tryAuthenticate: si hay sesión válida resuelve req.user (y renueva el
 *   access token caducado con el refresh token); si no, continúa como anónimo.
 * - publicReadLimiter: limita por IP únicamente las peticiones anónimas.
 *
 * Reglas para los controladores que lo usen:
 * - Nunca asumir req.user: usar req.user?.id.
 * - A un anónimo solo se le devuelven datos públicos: nada de contacto,
 *   ubicación, fecha de nacimiento ni quién asiste a un evento.
 * - Solo para GET: cualquier escritura sigue exigiendo authorization.isLoged.
 */
export const publicRead = [authorization.tryAuthenticate, publicReadLimiter];

/**
 * true si la petición no tiene sesión de usuario ni de organización.
 */
export function isAnonymousRequest(req) {
  return !req.user && !req.enterprise;
}
