/**
 * Utilidad de sanitización para texto libre.
 * Protege contra XSS (Cross-Site Scripting), inyección de scripts, tags HTML y caracteres de control no válidos.
 */

/**
 * Sanitiza una cadena de texto para evitar ataques y caracteres peligrosos.
 * @param {unknown} input - Texto de entrada a sanitizar
 * @param {object} [options]
 * @param {number} [options.maxLength=1024] - Longitud máxima permitida
 * @param {boolean} [options.allowNewlines=true] - Si permite saltos de línea (\n, \r)
 * @returns {string} Texto limpio y sanitizado
 */
export function sanitizeText(
  input,
  { maxLength = 1024, allowNewlines = true } = {}
) {
  if (typeof input !== "string") {
    return "";
  }

  // 1. Eliminar caracteres nulos (\0) y caracteres de control ASCII invisibles
  let clean = allowNewlines
    ? input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    : input.replace(/[\x00-\x1F\x7F]/g, " ");

  // 2. Eliminar tags HTML explícitos (<script>...</script>, <img>, <iframe>, etc.)
  clean = clean.replace(/<[^>]*>?/gm, "");

  // 3. Neutralizar pseudoprotocolos maliciosos y handlers de eventos inline (onerror=, onclick=, etc.)
  clean = clean
    .replace(/javascript\s*:/gi, "")
    .replace(/data\s*:/gi, "")
    .replace(/vbscript\s*:/gi, "")
    .replace(/\bon\w+\s*=/gi, "");

  // 4. Codificar caracteres HTML sensibles para evitar inyección en renderizado web posterior
  clean = clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

  // 5. Trimming de espacios y truncado seguro
  clean = clean.trim();
  if (clean.length > maxLength) {
    clean = clean.slice(0, maxLength);
  }

  return clean;
}
