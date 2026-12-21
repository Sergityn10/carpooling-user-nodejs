import prisma from "../../lib/prisma.js";
import AppError from "../../utils/appError.js";
import { EventAlertFactory } from "./eventAlertFactory.js";
import {
  EVENT_ALERT_TYPES,
  MAX_ALERTS_PER_USER,
} from "../../constants/eventAlerts.js";

const toNumber = (v) => (v == null ? null : Number(v));

/**
 * Representación pública de una alerta (sin columnas internas del bbox).
 */
export function toEventAlertDto(alert) {
  if (!alert) return null;
  return {
    id: alert.id,
    type: alert.type,
    active: alert.active,
    label: alert.label,
    ...(alert.type === EVENT_ALERT_TYPES.TAG
      ? {
          tag_id: alert.tag_id,
          tag_name: alert.tag?.name ?? null,
        }
      : {}),
    ...(alert.type === EVENT_ALERT_TYPES.ORGANIZER
      ? { organizer_id: alert.organizer_id }
      : {}),
    ...(alert.type === EVENT_ALERT_TYPES.ZONE
      ? {
          lat: toNumber(alert.center_lat),
          lng: toNumber(alert.center_lng),
          radius_km: alert.radius_km,
        }
      : {}),
    created_at: alert.created_at,
  };
}

const TAG_INCLUDE = { tag: { select: { id: true, name: true } } };

function duplicateWhere(userId, payload) {
  const base = { user_id: userId, type: payload.type };
  switch (payload.type) {
    case EVENT_ALERT_TYPES.TAG:
      return { ...base, tag_id: payload.tag_id };
    case EVENT_ALERT_TYPES.ORGANIZER:
      return { ...base, organizer_id: payload.organizer_id };
    default:
      return {
        ...base,
        center_lat: payload.center_lat,
        center_lng: payload.center_lng,
        radius_km: payload.radius_km,
      };
  }
}

async function assertReferenceExists(payload, prismaClient) {
  if (payload.type === EVENT_ALERT_TYPES.TAG) {
    const tag = await prismaClient.tag.findUnique({
      where: { id: payload.tag_id },
      select: { name: true },
    });
    if (!tag) throw new AppError("La etiqueta no existe.", 404, "TAG_NOT_FOUND");
    return { label: payload.label ?? tag.name };
  }

  if (payload.type === EVENT_ALERT_TYPES.ORGANIZER) {
    const [company, enterprise] = await Promise.all([
      prismaClient.company.findUnique({
        where: { id: payload.organizer_id },
        select: { name: true },
      }),
      prismaClient.enterprise.findUnique({
        where: { id: payload.organizer_id },
        select: { name: true, is_deleted: true },
      }),
    ]);
    const organizer =
      company ?? (enterprise && !enterprise.is_deleted ? enterprise : null);
    if (!organizer) {
      throw new AppError(
        "El organizador no existe.",
        404,
        "ORGANIZER_NOT_FOUND",
      );
    }
    return { label: payload.label ?? organizer.name };
  }

  return { label: payload.label };
}

export async function listUserAlerts(userId, prismaClient = prisma) {
  const alerts = await prismaClient.eventAlert.findMany({
    where: { user_id: userId },
    include: TAG_INCLUDE,
    orderBy: { created_at: "desc" },
  });
  return alerts.map(toEventAlertDto);
}

export async function createUserAlert(userId, input, prismaClient = prisma) {
  const payload = EventAlertFactory.createPayload(input);

  const [count, duplicate] = await Promise.all([
    prismaClient.eventAlert.count({ where: { user_id: userId } }),
    prismaClient.eventAlert.findFirst({
      where: duplicateWhere(userId, payload),
      include: TAG_INCLUDE,
    }),
  ]);

  if (duplicate) {
    // Idempotente: reactivar si estaba desactivada y devolver la existente
    if (!duplicate.active) {
      const reactivated = await prismaClient.eventAlert.update({
        where: { id: duplicate.id },
        data: { active: true },
        include: TAG_INCLUDE,
      });
      return { alert: toEventAlertDto(reactivated), created: false };
    }
    return { alert: toEventAlertDto(duplicate), created: false };
  }

  if (count >= MAX_ALERTS_PER_USER) {
    throw new AppError(
      `Has alcanzado el máximo de ${MAX_ALERTS_PER_USER} alertas de eventos.`,
      409,
      "EVENT_ALERT_LIMIT_REACHED",
    );
  }

  const { label } = await assertReferenceExists(payload, prismaClient);

  const created = await prismaClient.eventAlert.create({
    data: { ...payload, label, user_id: userId },
    include: TAG_INCLUDE,
  });
  return { alert: toEventAlertDto(created), created: true };
}

async function findOwnedAlert(userId, alertId, prismaClient) {
  const alert = await prismaClient.eventAlert.findUnique({
    where: { id: alertId },
    include: TAG_INCLUDE,
  });
  if (!alert || alert.user_id !== userId) {
    throw new AppError("Alerta no encontrada.", 404, "EVENT_ALERT_NOT_FOUND");
  }
  return alert;
}

export async function setUserAlertActive(
  userId,
  alertId,
  active,
  prismaClient = prisma,
) {
  await findOwnedAlert(userId, alertId, prismaClient);
  const updated = await prismaClient.eventAlert.update({
    where: { id: alertId },
    data: { active },
    include: TAG_INCLUDE,
  });
  return toEventAlertDto(updated);
}

export async function deleteUserAlert(userId, alertId, prismaClient = prisma) {
  await findOwnedAlert(userId, alertId, prismaClient);
  await prismaClient.eventAlert.delete({ where: { id: alertId } });
}

export const EventAlertsService = {
  listUserAlerts,
  createUserAlert,
  setUserAlertActive,
  deleteUserAlert,
  toEventAlertDto,
};
