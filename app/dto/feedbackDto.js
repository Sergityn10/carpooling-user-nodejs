import { FEEDBACK_STATUS_META } from "../constants/feedback.js";

/**
 * DTO para la serialización y presentación segura de feedbacks.
 */
export class FeedbackDTO {
  /**
   * Proyección estándar devuelta tras la creación exitosa
   * @param {object} feedback
   * @returns {object}
   */
  static toCreatedResponse(feedback) {
    if (!feedback) return null;
    return {
      id: feedback.id,
      title: feedback.title,
      category: feedback.category,
      message: feedback.message,
      status: feedback.status,
      status_label: FEEDBACK_STATUS_META[feedback.status]?.label || feedback.status,
      author_type: feedback.author_type,
      created_at: feedback.created_at,
    };
  }

  /**
   * Proyección segura para el usuario u organización emisor de sus propios feedbacks
   * @param {object} feedback
   * @returns {object}
   */
  static toUserDetail(feedback) {
    if (!feedback) return null;
    const statusMeta = FEEDBACK_STATUS_META[feedback.status] || {};

    return {
      id: feedback.id,
      title: feedback.title,
      category: feedback.category,
      message: feedback.message,
      status: feedback.status,
      status_label: statusMeta.label || feedback.status,
      status_description: statusMeta.description || "",
      admin_notes: feedback.admin_notes ?? null,
      resolved_at: feedback.resolved_at ?? null,
      user_resolution_comment: feedback.user_resolution_comment ?? null,
      requires_user_action: feedback.status === "pending_verification",
      created_at: feedback.created_at,
      updated_at: feedback.updated_at,
    };
  }

  /**
   * Listado de feedbacks propios para el usuario
   * @param {Array<object>} feedbacks
   * @returns {Array<object>}
   */
  static toUserList(feedbacks) {
    if (!Array.isArray(feedbacks)) return [];
    return feedbacks.map((fb) => FeedbackDTO.toUserDetail(fb));
  }

  /**
   * Proyección administrativa detallada para la lectura exclusiva de admins
   * @param {object} feedback
   * @returns {object}
   */
  static toAdminDetail(feedback) {
    if (!feedback) return null;

    const author =
      feedback.author_type === "enterprise"
        ? {
            type: "enterprise",
            id: feedback.enterprise_id ?? feedback.enterprise?.id ?? null,
            name:
              feedback.enterprise?.name ??
              feedback.author_name ??
              "Organización desconocida",
            email:
              feedback.enterprise?.email ??
              feedback.author_email ??
              "Sin email",
            verified: feedback.enterprise?.verified ?? null,
            cif: feedback.enterprise?.cif ?? null,
          }
        : {
            type: "user",
            id: feedback.user_id ?? feedback.user?.id ?? null,
            name:
              feedback.user?.name ??
              feedback.author_name ??
              "Usuario desconocido",
            email:
              feedback.user?.email ?? feedback.author_email ?? "Sin email",
            role: feedback.user?.role?.name ?? "user",
            img_perfil: feedback.user?.img_perfil ?? null,
          };

    const statusMeta = FEEDBACK_STATUS_META[feedback.status] || {};

    return {
      id: feedback.id,
      title: feedback.title,
      category: feedback.category,
      message: feedback.message,
      status: feedback.status,
      status_label: statusMeta.label || feedback.status,
      status_description: statusMeta.description || "",
      admin_notes: feedback.admin_notes ?? null,
      resolved_at: feedback.resolved_at ?? null,
      user_resolution_comment: feedback.user_resolution_comment ?? null,
      author_type: feedback.author_type,
      author,
      created_at: feedback.created_at,
      updated_at: feedback.updated_at,
    };
  }

  /**
   * Proyección para listados administrativos con paginación
   * @param {Array<object>} feedbacks
   * @returns {Array<object>}
   */
  static toAdminList(feedbacks) {
    if (!Array.isArray(feedbacks)) return [];
    return feedbacks.map((fb) => FeedbackDTO.toAdminDetail(fb));
  }
}
