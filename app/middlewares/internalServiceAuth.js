import crypto from "crypto";

/**
 * Solo deja pasar llamadas entre servicios con la clave interna (cabecera
 * X-Service-Api-Key = INTERNAL_SERVICE_API_KEY). Comparación en tiempo constante.
 * Sin clave configurada no se abre nada: responde 503.
 */
export function requireInternalService(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_API_KEY || "";
  if (!expected) {
    return res
      .status(503)
      .send({ status: "Error", message: "Internal API not configured" });
  }

  const received = req.headers["x-service-api-key"];
  if (typeof received !== "string" || !received) {
    return res.status(401).send({ status: "Error", message: "Unauthorized" });
  }

  const a = crypto.createHash("sha256").update(received, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).send({ status: "Error", message: "Unauthorized" });
  }
  return next();
}
