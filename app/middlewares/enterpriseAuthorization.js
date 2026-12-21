import jsonwebtoken from "jsonwebtoken";
import dotenv from "dotenv";
import prisma from "../lib/prisma.js";
import { PUBLIC_KEY, JWT_ALGORITHM } from "../utils/jwtKeys.js";
import { authorization } from "./authorization.js";

dotenv.config();

function getBearerToken(req) {
  const header = req.headers?.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  return header.replace("Bearer ", "").trim();
}

/**
 * Motivos por los que no se resuelve una organización:
 * - "unauthenticated": no hay token, es inválido/caducado o no corresponde a ninguna organización
 *   → la sesión debe renovarse (401).
 * - "inactive": la organización existe pero está suspendida o dada de baja (403).
 * - "error": fallo inesperado al verificar.
 */
async function resolveEnterprise(req) {
  try {
    const token =
      req.cookies?.enterprise_access_token ||
      getBearerToken(req) ||
      req.cookies?.access_token;

    if (!token) return { enterprise: null, reason: "unauthenticated" };

    let decoded;
    try {
      decoded = jsonwebtoken.verify(token, PUBLIC_KEY, {
        algorithms: [JWT_ALGORITHM],
      });
    } catch (_err) {
      return { enterprise: null, reason: "unauthenticated" };
    }

    const enterpriseId = decoded?.enterprise_id;
    const userId = decoded?.userId;
    const email = decoded?.email;

    if (!enterpriseId && !userId && !email) {
      return { enterprise: null, reason: "unauthenticated" };
    }

    const enterpriseAuthSelect = {
      id: true,
      name: true,
      email: true,
      password: true,
      phone: true,
      cif: true,
      website: true,
      location: true,
      description: true,
      contact_person: true,
      sector: true,
      employee_count: true,
      address_line1: true,
      address_line2: true,
      city: true,
      province: true,
      postal_code: true,
      country: true,
      verified: true,
      onboarding_ended: true,
      is_active: true,
      is_deleted: true,
      deleted_at: true,
      role_id: true,
      role: true,
      created_at: true,
      updated_at: true,
    };

    let enterprise = null;

    // 1. Si el token tiene enterprise_id explícito
    if (enterpriseId) {
      enterprise = await prisma.enterprise.findUnique({
        where: { id: enterpriseId },
        select: enterpriseAuthSelect,
      });
    }

    // 2. Si no se encontró y hay email directo de empresa
    if (!enterprise && email) {
      enterprise = await prisma.enterprise.findUnique({
        where: { email },
        select: enterpriseAuthSelect,
      });
    }

    // 3. Si no se encontró y hay userId (o el enterpriseId era en realidad un userId de usuario físico)
    const targetUserId = userId || (enterpriseId && !enterprise ? enterpriseId : null);
    if (!enterprise && targetUserId) {
      // Probar si targetUserId existe directamente en enterprises
      enterprise = await prisma.enterprise.findUnique({
        where: { id: targetUserId },
        select: enterpriseAuthSelect,
      });

      // Si no es empresa directa, buscar membresía corporativa activa del usuario
      if (!enterprise) {
        const member = await prisma.enterpriseMember.findFirst({
          where: { user_id: targetUserId, status: "ACTIVE" },
          include: { enterprise: { select: enterpriseAuthSelect } },
        });
        if (member?.enterprise) {
          enterprise = member.enterprise;
          req.enterpriseMember = member;
        }
      }
    }

    if (!enterprise) return { enterprise: null, reason: "unauthenticated" };

    // Si la organización está eliminada o suspendida, no se permite acceso
    if (enterprise.is_deleted || !enterprise.is_active) {
      return { enterprise: null, reason: "inactive" };
    }

    return { enterprise, reason: null };
  } catch (error) {
    console.error("Error al verificar autenticación de empresa:", error);
    return { enterprise: null, reason: "error" };
  }
}

/**
 * Revisa la identidad de una empresa/organización mediante cookie o Bearer token.
 * Valida que la empresa exista, esté activa y no esté eliminada lógicamente.
 * @param {object} req
 * @returns {Promise<object|false>}
 */
async function reviseEnterprise(req) {
  const { enterprise } = await resolveEnterprise(req);
  return enterprise || false;
}

/**
 * Middleware para asegurar que la solicitud proviene de una Organización autenticada y activa.
 * Responde 401 si la sesión falta o ha caducado (el cliente debe volver a iniciar sesión)
 * y 403 si la organización está suspendida o dada de baja.
 */
async function isEnterpriseLoged(req, res, next) {
  const { enterprise, reason } = await resolveEnterprise(req);
  if (!enterprise) {
    if (reason === "inactive") {
      return res.status(403).json({
        status: "Error",
        message: "Acceso denegado. Se requiere cuenta de organización activa.",
      });
    }
    if (reason === "error") {
      return res.status(500).json({
        status: "Error",
        message: "No se pudo verificar la sesión de la organización.",
      });
    }
    return res.status(401).json({
      status: "Error",
      message: "Sesión de organización no válida o caducada. Vuelve a iniciar sesión.",
    });
  }

  req.enterprise = enterprise;
  next();
}

/**
 * Middleware híbrido: Permite el acceso si el solicitante es Administrador o la propia Organización.
 * Previene IDOR validando que una organización solo pueda operar sobre su propio recurso :id.
 */
async function isEnterpriseOrAdmin(req, res, next) {
  // 1. Probar autenticación de Administrador
  try {
    const adminUser =
      (await authorization.reviseBearer(req)) ||
      (await authorization.reviseCookie(req));

    if (adminUser && adminUser.role?.name === "admin") {
      req.user = adminUser;
      req.isAdmin = true;
      return next();
    }
  } catch (_e) {
    // Si no es admin, intentamos autenticación de empresa
  }

  // 2. Probar autenticación de Organización
  const enterprise = await reviseEnterprise(req);
  if (enterprise) {
    req.enterprise = enterprise;
    req.isEnterprise = true;

    // Validación de propiedad sobre :id si aplica
    const targetId = req.params?.id;
    if (targetId && targetId !== enterprise.id) {
      return res.status(403).json({
        status: "Error",
        message: "No tienes permisos para acceder o modificar los datos de otra organización.",
      });
    }

    return next();
  }

  return res.status(401).json({
    status: "Error",
    message: "No autorizado. Se requiere rol de Administrador o de la propia Organización.",
  });
}

const ROLE_HIERARCHY = {
  ADMIN: 3,
  MANAGER: 2,
  EMPLOYEE: 1,
};

/**
 * Middleware RBAC granular para miembros de la organización.
 * Soporta SuperAdmin, credenciales corporativas directas y usuarios con membresía activa.
 * @param {"ADMIN" | "MANAGER" | "EMPLOYEE"} requiredRole 
 */
function requireEnterpriseRole(requiredRole = "EMPLOYEE") {
  const minWeight = ROLE_HIERARCHY[requiredRole.toUpperCase()] || 1;

  return async function (req, res, next) {
    const targetEnterpriseId =
      req.params?.enterpriseId ||
      req.params?.id ||
      req.body?.enterprise_id ||
      req.query?.enterpriseId;

    // 1. Super Admin de la plataforma
    try {
      const adminUser =
        (await authorization.reviseBearer(req)) ||
        (await authorization.reviseCookie(req));

      if (adminUser && adminUser.role?.name === "admin") {
        req.user = adminUser;
        req.isAdmin = true;
        req.effectiveEnterpriseRole = "ADMIN";
        return next();
      }
    } catch (_e) {}

    // 2. Token directo de Empresa (cuenta institucional)
    const enterprise = await reviseEnterprise(req);
    if (enterprise) {
      if (targetEnterpriseId && enterprise.id !== targetEnterpriseId) {
        return res.status(403).json({
          status: "Error",
          message: "No tienes permiso para operar sobre otra organización.",
        });
      }
      req.enterprise = enterprise;
      req.isEnterprise = true;
      req.effectiveEnterpriseRole = "ADMIN";
      return next();
    }

    // 3. Usuario particular con membresía activa en la empresa
    try {
      const normalUser =
        (await authorization.reviseBearer(req)) ||
        (await authorization.reviseCookie(req));

      if (normalUser && targetEnterpriseId) {
        const membership = await prisma.enterpriseMember.findFirst({
          where: {
            enterprise_id: targetEnterpriseId,
            user_id: normalUser.id,
            status: "ACTIVE",
          },
          include: { enterprise: true },
        });

        if (membership) {
          const userWeight = ROLE_HIERARCHY[membership.role] || 0;
          if (userWeight >= minWeight) {
            req.user = normalUser;
            req.enterprise = membership.enterprise;
            req.enterpriseMember = membership;
            req.effectiveEnterpriseRole = membership.role;
            return next();
          }

          return res.status(403).json({
            status: "Error",
            message: `Permisos insuficientes en la organización. Se requiere rol ${requiredRole}.`,
          });
        }
      }
    } catch (_e) {}

    return res.status(401).json({
      status: "Error",
      message:
        "No autorizado. Se requiere acceso con rol suficiente en la organización.",
    });
  };
}

export const enterpriseAuthorization = {
  reviseEnterprise,
  reviseEnterpriseCookie: reviseEnterprise,
  isEnterpriseLoged,
  isEnterpriseOrAdmin,
  requireEnterpriseRole,
};
