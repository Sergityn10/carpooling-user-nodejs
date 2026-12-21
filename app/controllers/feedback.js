import prisma from "../lib/prisma.js";
import AppError from "../utils/appError.js";
import catchAsync from "../utils/catchAsync.js";
import {
  FEEDBACK_SECTION_META,
  FEEDBACK_STATUS,
} from "../constants/feedback.js";
import { FeedbackDTO } from "../dto/feedbackDto.js";

/**
 * Obtiene los metadatos y catálogo de categorías de la sección de feedback.
 * Público / Accesible para que cualquier cliente (web o móvil) renderice el formulario.
 */
const getMetadata = catchAsync(async (req, res) => {
  res.set("Cache-Control", "public, max-age=3600");
  return res.status(200).json({
    status: "Success",
    data: FEEDBACK_SECTION_META,
  });
});

/**
 * Crea una nueva entrada de feedback con estado inicial 'submitted'.
 * Permite la autoría tanto de usuarios regulares como de organizaciones / empresas.
 */
const createFeedback = catchAsync(async (req, res, next) => {
  const { title, category, message } = req.body;

  // Determinar si el emisor es una Organización / Empresa o un Usuario Particular
  const isEnterprise =
    Boolean(req.isEnterprise) ||
    Boolean(req.enterprise) ||
    Boolean(req.user?.isEnterprise);

  let author_type = "user";
  let user_id = null;
  let enterprise_id = null;
  let author_name = null;
  let author_email = null;

  if (isEnterprise) {
    author_type = "enterprise";
    const enterprise = req.enterprise || req.user;
    enterprise_id = enterprise?.id ?? null;
    author_name = enterprise?.name ?? "Organización";
    author_email = enterprise?.email ?? null;
  } else {
    author_type = "user";
    const user = req.user;
    user_id = user?.id ?? null;
    const fullName = [user?.name, user?.surname].filter(Boolean).join(" ");
    author_name = fullName || user?.email || "Usuario";
    author_email = user?.email ?? null;
  }

  const newFeedback = await prisma.feedback.create({
    data: {
      title,
      category,
      message,
      status: FEEDBACK_STATUS.SUBMITTED,
      author_type,
      author_name,
      author_email,
      user_id,
      enterprise_id,
    },
  });

  return res.status(201).json({
    status: "Success",
    message: "Feedback enviado correctamente. Gracias por ayudarnos a mejorar.",
    data: FeedbackDTO.toCreatedResponse(newFeedback),
  });
});

/**
 * Permite al usuario u organización consultar el historial de sus propios feedbacks y su estado.
 * ACCESO: Usuarios y Organizaciones autenticadas (isLoged).
 */
const getMyFeedbacks = catchAsync(async (req, res) => {
  const isEnterprise =
    Boolean(req.isEnterprise) ||
    Boolean(req.enterprise) ||
    Boolean(req.user?.isEnterprise);

  const callerUserId = req.user?.id;
  const callerEnterpriseId =
    req.enterprise?.id || (req.user?.isEnterprise ? req.user?.id : null);

  const { status, category, page = 1, limit = 20 } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const where = isEnterprise
    ? { enterprise_id: callerEnterpriseId }
    : { user_id: callerUserId };

  if (status) where.status = status;
  if (category) where.category = category;

  const [feedbacks, total] = await Promise.all([
    prisma.feedback.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { created_at: "desc" },
    }),
    prisma.feedback.count({ where }),
  ]);

  return res.status(200).json({
    status: "Success",
    data: FeedbackDTO.toUserList(feedbacks),
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

/**
 * El usuario emisor confirma que el cambio desplegado ha resuelto satisfactoriamente su problema.
 * Pasa de 'pending_verification' a 'resolved'.
 * ACCESO: Usuario autor del feedback (isLoged).
 */
const confirmResolution = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { comment } = req.body || {};

  const feedback = await prisma.feedback.findUnique({
    where: { id },
  });

  if (!feedback) {
    return next(
      new AppError("Feedback no encontrado.", 404, "FEEDBACK_NOT_FOUND")
    );
  }

  const isEnterprise =
    Boolean(req.isEnterprise) ||
    Boolean(req.enterprise) ||
    Boolean(req.user?.isEnterprise);

  const callerUserId = req.user?.id;
  const callerEnterpriseId =
    req.enterprise?.id || (req.user?.isEnterprise ? req.user?.id : null);

  const isAuthor =
    (feedback.author_type === "enterprise" &&
      feedback.enterprise_id === callerEnterpriseId) ||
    (feedback.author_type === "user" && feedback.user_id === callerUserId);

  if (!isAuthor && req.user?.role?.name !== "admin") {
    return next(
      new AppError(
        "Acceso denegado. Solo el usuario u organización que originó este feedback puede confirmar su resolución.",
        403,
        "FORBIDDEN"
      )
    );
  }

  if (feedback.status !== FEEDBACK_STATUS.PENDING_VERIFICATION) {
    return next(
      new AppError(
        "Solo es posible confirmar la resolución cuando el feedback se encuentra en estado 'pending_verification' (cambio realizado).",
        400,
        "FEEDBACK_NOT_PENDING_VERIFICATION"
      )
    );
  }

  const updated = await prisma.feedback.update({
    where: { id },
    data: {
      status: FEEDBACK_STATUS.RESOLVED,
      resolved_at: new Date(),
      user_resolution_comment: comment || null,
    },
  });

  return res.status(200).json({
    status: "Success",
    message: "¡Muchas gracias! Has confirmado que el problema ha quedado resuelto.",
    data: FeedbackDTO.toUserDetail(updated),
  });
});

/**
 * El usuario emisor indica que el cambio probado aún no resuelve el problema.
 * Devuelve el feedback a 'in_progress' con los comentarios correctivos.
 * ACCESO: Usuario autor del feedback (isLoged).
 */
const rejectResolution = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { reason } = req.body;

  const feedback = await prisma.feedback.findUnique({
    where: { id },
  });

  if (!feedback) {
    return next(
      new AppError("Feedback no encontrado.", 404, "FEEDBACK_NOT_FOUND")
    );
  }

  const isEnterprise =
    Boolean(req.isEnterprise) ||
    Boolean(req.enterprise) ||
    Boolean(req.user?.isEnterprise);

  const callerUserId = req.user?.id;
  const callerEnterpriseId =
    req.enterprise?.id || (req.user?.isEnterprise ? req.user?.id : null);

  const isAuthor =
    (feedback.author_type === "enterprise" &&
      feedback.enterprise_id === callerEnterpriseId) ||
    (feedback.author_type === "user" && feedback.user_id === callerUserId);

  if (!isAuthor && req.user?.role?.name !== "admin") {
    return next(
      new AppError(
        "Acceso denegado. Solo el usuario u organización que originó este feedback puede responder a la verificación.",
        403,
        "FORBIDDEN"
      )
    );
  }

  if (feedback.status !== FEEDBACK_STATUS.PENDING_VERIFICATION) {
    return next(
      new AppError(
        "Solo es posible responder a la verificación cuando el feedback se encuentra en estado 'pending_verification'.",
        400,
        "FEEDBACK_NOT_PENDING_VERIFICATION"
      )
    );
  }

  const updated = await prisma.feedback.update({
    where: { id },
    data: {
      status: FEEDBACK_STATUS.IN_PROGRESS,
      user_resolution_comment: reason,
    },
  });

  return res.status(200).json({
    status: "Success",
    message:
      "Hemos registrado tus observaciones. El feedback ha vuelto al estado 'en progreso' para revisión técnica.",
    data: FeedbackDTO.toUserDetail(updated),
  });
});

/**
 * Lista todos los feedbacks con paginación y filtros.
 * ACCESO EXCLUSIVO: Administradores (onlyAdmin).
 */
const listAllFeedback = catchAsync(async (req, res) => {
  const { category, status, author_type, page = 1, limit = 20 } = req.query;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;

  const where = {};
  if (category) where.category = category;
  if (status) where.status = status;
  if (author_type) where.author_type = author_type;

  const [feedbacks, total] = await Promise.all([
    prisma.feedback.findMany({
      where,
      skip,
      take: limitNum,
      orderBy: { created_at: "desc" },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            surname: true,
            email: true,
            img_perfil: true,
            role: { select: { name: true } },
          },
        },
        enterprise: {
          select: {
            id: true,
            name: true,
            email: true,
            verified: true,
            cif: true,
          },
        },
      },
    }),
    prisma.feedback.count({ where }),
  ]);

  return res.status(200).json({
    status: "Success",
    data: FeedbackDTO.toAdminList(feedbacks),
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
    },
  });
});

/**
 * Obtiene el detalle de un feedback por su ID.
 * ACCESO EXCLUSIVO: Administradores (onlyAdmin).
 */
const getFeedbackById = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const feedback = await prisma.feedback.findUnique({
    where: { id },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          surname: true,
          email: true,
          img_perfil: true,
          role: { select: { name: true } },
        },
      },
      enterprise: {
        select: {
          id: true,
          name: true,
          email: true,
          verified: true,
          cif: true,
        },
      },
    },
  });

  if (!feedback) {
    return next(
      new AppError("Feedback no encontrado.", 404, "FEEDBACK_NOT_FOUND")
    );
  }

  return res.status(200).json({
    status: "Success",
    data: FeedbackDTO.toAdminDetail(feedback),
  });
});

/**
 * Actualiza el estado y notas de un feedback para seguimiento del equipo de producto.
 * ACCESO EXCLUSIVO: Administradores (onlyAdmin).
 * Regla de negocio: El admin no puede forzar directamente 'resolved'; requiere confirmación del usuario.
 */
const updateFeedbackStatus = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { status, admin_notes } = req.body;

  if (status === FEEDBACK_STATUS.RESOLVED) {
    return next(
      new AppError(
        "El estado 'resuelto' requiere obligatoriamente la confirmación del usuario emisor tras verificar el cambio realizado.",
        400,
        "FEEDBACK_RESOLVED_REQUIRES_USER_CONFIRMATION"
      )
    );
  }

  const existing = await prisma.feedback.findUnique({
    where: { id },
  });

  if (!existing) {
    return next(
      new AppError("Feedback no encontrado.", 404, "FEEDBACK_NOT_FOUND")
    );
  }

  const updateData = { status };
  if (admin_notes !== undefined) {
    updateData.admin_notes = admin_notes;
  }

  const updated = await prisma.feedback.update({
    where: { id },
    data: updateData,
    include: {
      user: {
        select: {
          id: true,
          name: true,
          surname: true,
          email: true,
          img_perfil: true,
          role: { select: { name: true } },
        },
      },
      enterprise: {
        select: {
          id: true,
          name: true,
          email: true,
          verified: true,
          cif: true,
        },
      },
    },
  });

  return res.status(200).json({
    status: "Success",
    message: "Estado de feedback actualizado correctamente.",
    data: FeedbackDTO.toAdminDetail(updated),
  });
});

/**
 * Elimina un registro de feedback.
 * ACCESO EXCLUSIVO: Administradores (onlyAdmin).
 */
const deleteFeedback = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const existing = await prisma.feedback.findUnique({
    where: { id },
  });

  if (!existing) {
    return next(
      new AppError("Feedback no encontrado.", 404, "FEEDBACK_NOT_FOUND")
    );
  }

  await prisma.feedback.delete({
    where: { id },
  });

  return res.status(200).json({
    status: "Success",
    message: "Feedback eliminado correctamente.",
  });
});

export const methods = {
  getMetadata,
  createFeedback,
  getMyFeedbacks,
  confirmResolution,
  rejectResolution,
  listAllFeedback,
  getFeedbackById,
  updateFeedbackStatus,
  deleteFeedback,
};
