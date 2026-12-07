import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { internalRoles } from "../domain/roles.js";
import { requireAuth, requireRoles } from "../middleware/auth.js";
import { Ticket } from "../models/Ticket.js";
import { TicketMessage } from "../models/TicketMessage.js";

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth, requireRoles("CLIENT", ...internalRoles));

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

notificationsRouter.get("/", async (request, response) => {
  const parsedQuery = listQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    response.status(400).json({ error: "Los parámetros de paginación no son válidos." });
    return;
  }

  const { page, limit } = parsedQuery.data;
  const user = request.user!;
  const userId = new mongoose.Types.ObjectId(user.id);
  const recipientQuery: Record<string, unknown> = {
    notificationEventType: { $exists: true },
    notificationRecipients: { $elemMatch: { userId } },
  };
  if (user.role === "CLIENT") {
    if (!user.organizationId) {
      response.status(403).json({ error: "La cuenta cliente no tiene una empresa asociada." });
      return;
    }
    recipientQuery.notificationOrganizationId = new mongoose.Types.ObjectId(user.organizationId);
  }
  const [messages, total, unreadCount] = await Promise.all([
    TicketMessage.find(recipientQuery)
      .select("+notificationEventType +notificationRecipients")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    TicketMessage.countDocuments(recipientQuery),
    TicketMessage.countDocuments({
      notificationEventType: { $exists: true },
      notificationRecipients: { $elemMatch: { userId, readAt: null } },
    }),
  ]);
  const tickets = await Ticket.find({ _id: { $in: messages.map(({ ticketId }) => ticketId) } })
    .select("code title organizationId")
    .populate<{ organizationId: { name: string } | null }>("organizationId", "name")
    .lean();
  const ticketsById = new Map(tickets.map((ticket) => [String(ticket._id), ticket]));

  response.json({
    notifications: messages.map((message) => {
      const recipient = message.notificationRecipients?.find(
        (entry) => String(entry.userId) === request.user!.id,
      );
      const ticket = ticketsById.get(String(message.ticketId));
      const organization = ticket?.organizationId;
      return {
        id: String(message._id),
        eventType: message.notificationEventType,
        actorName: message.authorName,
        actorRole: message.authorRole,
        summary: message.content.slice(0, 180),
        occurredAt: message.createdAt,
        readAt: recipient?.readAt ?? null,
        ticket:
          ticket
            ? { code: ticket.code, title: ticket.title }
            : null,
        organizationName:
          organization && typeof organization === "object" ? organization.name : null,
      };
    }),
    page,
    limit,
    total,
    unreadCount,
  });
});

notificationsRouter.patch("/:activityId/read", async (request, response) => {
  const activityId = Array.isArray(request.params.activityId)
    ? request.params.activityId[0]
    : request.params.activityId;
  if (!activityId || !mongoose.Types.ObjectId.isValid(activityId)) {
    response.status(400).json({ error: "La notificación indicada no es válida." });
    return;
  }

  const user = request.user!;
  const userId = new mongoose.Types.ObjectId(user.id);
  if (user.role === "CLIENT" && !user.organizationId) {
    response.status(403).json({ error: "La cuenta cliente no tiene una empresa asociada." });
    return;
  }
  const message = await TicketMessage.findOneAndUpdate(
    {
      _id: activityId,
      notificationEventType: { $exists: true },
      notificationRecipients: { $elemMatch: { userId } },
      ...(user.role === "CLIENT"
        ? { notificationOrganizationId: new mongoose.Types.ObjectId(user.organizationId) }
        : {}),
    },
    { $set: { "notificationRecipients.$.readAt": new Date() } },
    { new: true },
  )
    .select("+notificationRecipients")
    .lean();
  if (!message) {
    response.status(404).json({ error: "No se encontró la notificación." });
    return;
  }

  const unreadCount = await TicketMessage.countDocuments({
    notificationEventType: { $exists: true },
    notificationRecipients: { $elemMatch: { userId, readAt: null } },
  });
  const readAt =
    message.notificationRecipients?.find(
      (entry) => String(entry.userId) === request.user!.id,
    )?.readAt ?? null;

  response.json({ readAt, unreadCount });
});
