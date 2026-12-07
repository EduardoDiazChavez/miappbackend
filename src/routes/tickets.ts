import { Router } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import { requireAuth, requireRoles } from "../middleware/auth.js";
import { Ticket } from "../models/Ticket.js";
import { TicketMessage } from "../models/TicketMessage.js";
import { Organization } from "../models/Organization.js";
import { User } from "../models/User.js";
import { internalRoles } from "../domain/roles.js";
import { parseTicketDateRange } from "../domain/ticket-date-filter.js";
import {
  canAccessTicket,
  canCreateOrganizationTickets,
} from "../domain/permissions.js";
import { createTicketCode, getNextTicketSequence } from "../domain/ticket-code.js";

export const ticketsRouter = Router();
ticketsRouter.use(requireAuth);

const ticketInputSchema = z.object({
  organizationId: z.string().refine(mongoose.Types.ObjectId.isValid),
  process: z.string().trim().min(3).max(160),
  description: z.string().trim().min(5).max(5000),
});
const messageInputSchema = z.object({
  content: z.string().trim().min(1).max(2000),
});
const statusInputSchema = z.object({
  status: z.enum(["OPEN", "IN_PROGRESS", "WAITING", "CLOSED"]),
});
const monthlyDetailsQuerySchema = z.object({
  period: z.string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .refine((value) => Number(value.slice(0, 4)) >= 1000),
  metric: z.enum(["tickets", "hours"]),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
});
const openTicketStatuses = ["OPEN", "IN_PROGRESS", "WAITING"] as const;
const openTicketError = "Este cliente ya tiene un ticket abierto. Cierra el ticket actual antes de crear otro.";

type MonthlyCompanyDetail = {
  organizationId: string;
  name: string;
  value: number;
};

type MonthlyTicketSummary = {
  key: string;
  month: string;
  tickets: number;
  hours: number;
};

type MonthlyDetailsAggregation = {
  companies: MonthlyCompanyDetail[];
  metadata: Array<{ total: number }>;
};

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findOpenTicket(organizationId: unknown, excludeTicketId?: unknown) {
  return Ticket.findOne({
    organizationId,
    status: { $in: openTicketStatuses },
    ...(excludeTicketId ? { _id: { $ne: excludeTicketId } } : {}),
  })
    .select("code title status")
    .sort({ createdAt: -1 })
    .lean();
}

function isDuplicateKeyError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

async function getNotificationRecipients(
  ticketCreatorId: unknown,
  assignedToId: unknown,
  organizationId: unknown,
  actorId: string,
) {
  const [admins, clients] = await Promise.all([
    User.find({ role: "ADMIN", active: true }).select("_id").lean(),
    User.find({ role: "CLIENT", organizationId, active: true }).select("_id").lean(),
  ]);
  const candidateIds = new Set([
    String(ticketCreatorId),
    ...(assignedToId ? [String(assignedToId)] : []),
    ...admins.map((user) => String(user._id)),
    ...clients.map((user) => String(user._id)),
  ]);
  candidateIds.delete(actorId);

  const recipients = await User.find({
    _id: { $in: [...candidateIds] },
    active: true,
    role: { $in: ["CLIENT", ...internalRoles] },
  })
    .select("_id")
    .lean();

  return recipients.map(({ _id }) => ({ userId: _id, readAt: null }));
}

ticketsRouter.get("/", async (request, response) => {
  const user = request.user!;
  const query: Record<string, unknown> = {};

  if (user.role === "CLIENT") {
    if (!user.organizationId) {
      response.json({ tickets: [] });
      return;
    }
    query.organizationId = user.organizationId;
  } else if (user.role !== "ADMIN") {
    query.$or = [{ createdBy: user.id }, { assignedTo: user.id }];
    if (typeof request.query.organizationId === "string") {
      if (!mongoose.Types.ObjectId.isValid(request.query.organizationId)) {
        response.status(400).json({ error: "El cliente indicado no es válido." });
        return;
      }
      query.organizationId = request.query.organizationId;
    }
  }

  if (request.query.userId !== undefined) {
    if (user.role !== "ADMIN" && user.role !== "CLIENT") {
      response.status(403).json({ error: "No tienes permiso para filtrar tickets por usuario." });
      return;
    }
    if (typeof request.query.userId !== "string" || !mongoose.Types.ObjectId.isValid(request.query.userId)) {
      response.status(400).json({ error: "El usuario indicado no es válido." });
      return;
    }
    query.createdBy = request.query.userId;
  }

  if (typeof request.query.status === "string") {
    const statusResult = z.enum(["OPEN", "IN_PROGRESS", "WAITING", "CLOSED"]).safeParse(request.query.status);
    if (!statusResult.success) {
      response.status(400).json({ error: "El estado indicado no es válido." });
      return;
    }
    query.status = statusResult.data;
  }

  const dateRange = parseTicketDateRange(request.query.dateFrom, request.query.dateTo);
  if ("error" in dateRange) {
    response.status(400).json({ error: dateRange.error });
    return;
  }
  if ("createdAt" in dateRange) {
    query.createdAt = dateRange.createdAt;
  }

  const page = Math.max(1, Number(request.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(request.query.limit) || 20));
  const [tickets, total] = await Promise.all([
    Ticket.find(query)
      .populate("organizationId", "name")
      .populate("assignedTo", "name")
      .populate("createdBy", "name")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Ticket.countDocuments(query),
  ]);
  response.json({ tickets, page, limit, total });
});

ticketsRouter.get("/next-sequence", requireRoles(...internalRoles), async (request, response) => {
  const organizationId = request.query.organizationId;
  if (typeof organizationId !== "string" || !mongoose.Types.ObjectId.isValid(organizationId)) {
    response.status(400).json({ error: "El cliente indicado no es válido." });
    return;
  }

  const organization = await Organization.findById(organizationId)
    .select("active allowTicketCreation archivedAt")
    .lean();
  if (!organization || !organization.active || organization.archivedAt) {
    response.status(404).json({ error: "No se encontró el cliente seleccionado." });
    return;
  }
  if (!canCreateOrganizationTickets(request.user!.role, organization.allowTicketCreation !== false)) {
    response.status(403).json({ error: "No está permitido crear tickets para este cliente." });
    return;
  }

  const [latestTicket, openTicket] = await Promise.all([
    Ticket.findOne({ organizationId, code: /-\d+$/ })
      .select("code")
      .sort({ createdAt: -1 })
      .lean(),
    findOpenTicket(organizationId),
  ]);
  response.json({
    nextSequence: getNextTicketSequence(latestTicket?.code),
    openTicket: openTicket
      ? { code: openTicket.code, title: openTicket.title, status: openTicket.status }
      : null,
  });
});

ticketsRouter.get("/organizations", async (request, response) => {
  const query =
    request.user!.role === "CLIENT"
      ? { _id: request.user!.organizationId, active: true, archivedAt: null }
      : { active: true, archivedAt: null, allowTicketCreation: { $ne: false } };
  const organizations = await Organization.find(query).sort({ name: 1 }).lean();
  response.json({
    organizations: organizations.map((organization) => ({
      id: String(organization._id),
      name: organization.name,
      code: organization.code ?? "",
    })),
  });
});

ticketsRouter.get("/summary", requireRoles(...internalRoles), async (request, response) => {
  const ticketScope = { createdBy: new mongoose.Types.ObjectId(request.user!.id) };
  const now = new Date();
  const firstMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
  const [total, active, closed, organizations, groupedByOrganization, monthlyCounts, monthlyHours] =
    await Promise.all([
      Ticket.countDocuments(ticketScope),
      Ticket.countDocuments({ ...ticketScope, status: { $in: ["OPEN", "IN_PROGRESS", "WAITING"] } }),
      Ticket.countDocuments({ ...ticketScope, status: "CLOSED" }),
      Organization.countDocuments({ active: true }),
      Ticket.aggregate([
        { $match: ticketScope },
        { $group: { _id: "$organizationId", tickets: { $sum: 1 } } },
        { $sort: { tickets: -1 } },
        { $limit: 8 },
      ]),
      Ticket.aggregate([
        { $match: { ...ticketScope, createdAt: { $gte: firstMonth } } },
        {
          $group: {
            _id: {
              year: { $year: "$createdAt" },
              month: { $month: "$createdAt" },
            },
            tickets: { $sum: 1 },
          },
        },
      ]),
      Ticket.aggregate([
        {
          $match: {
            ...ticketScope,
            status: "CLOSED",
            closedAt: { $gte: firstMonth },
            $expr: { $gte: ["$closedAt", "$createdAt"] },
          },
        },
        {
          $group: {
            _id: {
              year: { $year: "$closedAt" },
              month: { $month: "$closedAt" },
            },
            hours: {
              $sum: {
                $divide: [{ $subtract: ["$closedAt", "$createdAt"] }, 3_600_000],
              },
            },
          },
        },
      ]),
    ]);

  const organizationRecords = await Organization.find({
    _id: { $in: groupedByOrganization.map((item) => item._id) },
  })
    .select("name")
    .lean();
  const namesById = new Map(organizationRecords.map((item) => [String(item._id), item.name]));
  const clientStats = groupedByOrganization.map((item) => ({
    name: namesById.get(String(item._id)) ?? "Organización",
    tickets: item.tickets as number,
  }));
  const monthlyCountsByKey = new Map(
    monthlyCounts.map((item) => [
      `${item._id.year}-${String(item._id.month).padStart(2, "0")}`,
      item.tickets as number,
    ]),
  );
  const monthlyHoursByKey = new Map(
    monthlyHours.map((item) => [
      `${item._id.year}-${String(item._id.month).padStart(2, "0")}`,
      item.hours as number,
    ]),
  );
  const monthly: MonthlyTicketSummary[] = Array.from({ length: 6 }, (_value, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + index, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    return {
      key,
      month: new Intl.DateTimeFormat("es", { month: "short", timeZone: "UTC" }).format(date),
      tickets: monthlyCountsByKey.get(key) ?? 0,
      hours: monthlyHoursByKey.get(key) ?? 0,
    };
  });

  response.json({ total, active, closed, organizations, clientStats, monthly });
});

ticketsRouter.get(
  "/summary/monthly-details",
  requireRoles(...internalRoles),
  async (request, response) => {
    const parsedQuery = monthlyDetailsQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      response.status(400).json({
        error: "El periodo, la métrica o la paginación no son válidos.",
        details: parsedQuery.error.issues,
      });
      return;
    }

    const { period, metric, page, limit, search } = parsedQuery.data;
    const year = Number(period.slice(0, 4));
    const month = Number(period.slice(5, 7));
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const ticketScope = { createdBy: new mongoose.Types.ObjectId(request.user!.id) };
    const match =
      metric === "tickets"
        ? { ...ticketScope, createdAt: { $gte: start, $lt: end } }
        : {
            ...ticketScope,
            status: "CLOSED",
            closedAt: { $gte: start, $lt: end },
            $expr: { $gte: ["$closedAt", "$createdAt"] },
          };
    const valueAccumulator =
      metric === "tickets"
        ? { $sum: 1 }
        : {
            $sum: {
              $divide: [{ $subtract: ["$closedAt", "$createdAt"] }, 3_600_000],
            },
          };
    const searchStages = search
      ? [{ $match: { name: { $regex: escapeRegExp(search), $options: "i" } } }]
      : [];
    const [result] = await Ticket.aggregate<MonthlyDetailsAggregation>([
      { $match: match },
      { $group: { _id: "$organizationId", value: valueAccumulator } },
      {
        $lookup: {
          from: Organization.collection.name,
          localField: "_id",
          foreignField: "_id",
          as: "organization",
        },
      },
      { $unwind: { path: "$organization", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          organizationId: { $toString: "$_id" },
          name: { $ifNull: ["$organization.name", "Organización"] },
          value: 1,
        },
      },
      ...searchStages,
      {
        $facet: {
          companies: [
            { $sort: { value: -1, name: 1 } },
            { $skip: (page - 1) * limit },
            { $limit: limit },
          ],
          metadata: [{ $count: "total" }],
        },
      },
    ]);

    response.json({
      period,
      metric,
      page,
      limit,
      total: result?.metadata[0]?.total ?? 0,
      companies: result?.companies ?? [],
    });
  },
);

ticketsRouter.post("/", requireRoles(...internalRoles), async (request, response) => {
  const input = ticketInputSchema.parse(request.body);
  const organization = await Organization.findById(input.organizationId)
    .select("name code active allowTicketCreation archivedAt")
    .lean();
  if (!organization || !organization.active || organization.archivedAt) {
    response.status(404).json({ error: "No se encontró el cliente seleccionado." });
    return;
  }
  if (!canCreateOrganizationTickets(request.user!.role, organization.allowTicketCreation !== false)) {
    response.status(403).json({ error: "No está permitido crear tickets para este cliente." });
    return;
  }
  const existingOpenTicket = await findOpenTicket(input.organizationId);
  if (existingOpenTicket) {
    response.status(409).json({
      error: openTicketError,
      openTicket: {
        code: existingOpenTicket.code,
        title: existingOpenTicket.title,
        status: existingOpenTicket.status,
      },
    });
    return;
  }

  const notificationRecipients = await getNotificationRecipients(
    request.user!.id,
    undefined,
    organization._id,
    request.user!.id,
  );
  const ticket = await (async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const latestTicket = await Ticket.findOne({
        organizationId: input.organizationId,
        code: /-\d+$/,
      })
        .select("code")
        .sort({ createdAt: -1 })
        .lean();
      const code = createTicketCode(
        request.user!.name,
        organization.code,
        organization.name,
        new Date(),
        getNextTicketSequence(latestTicket?.code),
      );
      try {
        return await Ticket.create({
          organizationId: input.organizationId,
          title: input.process,
          description: input.description,
          code,
          isOpen: true,
          createdBy: request.user!.id,
        });
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        if (await findOpenTicket(input.organizationId)) return null;
      }
    }
    return null;
  })();
  if (!ticket) {
    const openTicket = await findOpenTicket(input.organizationId);
    response.status(409).json({
      error: openTicket
        ? openTicketError
        : "No se pudo asignar un correlativo único. Intenta crear el ticket nuevamente.",
      ...(openTicket
        ? { openTicket: { code: openTicket.code, title: openTicket.title, status: openTicket.status } }
        : {}),
    });
    return;
  }
  const initialMessage = await TicketMessage.create({
    ticketId: ticket._id,
    authorId: request.user!.id,
    authorName: request.user!.name,
    authorRole: "TEAM",
    content: `Ticket creado: ${ticket.title}`,
    visibility: "CLIENT",
    notificationEventType: "TICKET_CREATED",
    notificationOrganizationId: ticket.organizationId,
    notificationRecipients,
  });
  const messageResponse = initialMessage.toObject();
  delete messageResponse.notificationEventType;
  delete messageResponse.notificationOrganizationId;
  delete messageResponse.notificationRecipients;
  response.status(201).json({ ticket, message: messageResponse });
});

ticketsRouter.get("/filter-options", async (request, response) => {
  const user = request.user!;
  const query: Record<string, unknown> = {};
  if (user.role === "CLIENT") {
    if (!user.organizationId) {
      response.json({ users: [] });
      return;
    }
    query.organizationId = user.organizationId;
  } else if (user.role !== "ADMIN") {
    query.$or = [{ createdBy: user.id }, { assignedTo: user.id }];
  }

  const creatorIds = await Ticket.distinct("createdBy", query);
  const users = await User.find({ _id: { $in: creatorIds } })
    .select("name")
    .sort({ name: 1 })
    .lean();
  response.json({
    users: users.map((filterUser) => ({ id: String(filterUser._id), name: filterUser.name })),
  });
});

ticketsRouter.get("/:ticketId", async (request, response) => {
  const ticketId = Array.isArray(request.params.ticketId)
    ? request.params.ticketId[0]
    : request.params.ticketId;
  if (!ticketId) {
    response.status(404).json({ error: "No se encontró el ticket." });
    return;
  }
  const ticket = mongoose.Types.ObjectId.isValid(ticketId)
    ? await Ticket.findById(ticketId).lean()
    : await Ticket.findOne({ code: ticketId }).lean();
  if (
    !ticket ||
    !canAccessTicket(
      request.user!.role,
      request.user!.id,
      String(ticket.createdBy),
      request.user!.organizationId,
      String(ticket.organizationId),
      ticket.assignedTo ? String(ticket.assignedTo) : undefined,
    )
  ) {
    response.status(404).json({ error: "No se encontró el ticket." });
    return;
  }

  const messageQuery: Record<string, unknown> = { ticketId: ticket._id };
  if (request.user!.role === "CLIENT") {
    messageQuery.visibility = "CLIENT";
  }
  const messages = await TicketMessage.find(messageQuery).sort({ createdAt: 1 }).lean();
  response.json({ ticket, messages });
});

ticketsRouter.post("/:ticketId/messages", async (request, response) => {
  const input = messageInputSchema.parse(request.body);
  const ticketId = Array.isArray(request.params.ticketId)
    ? request.params.ticketId[0]
    : request.params.ticketId;
  if (!ticketId) {
    response.status(404).json({ error: "No se encontró el ticket." });
    return;
  }
  const ticket = mongoose.Types.ObjectId.isValid(ticketId)
    ? await Ticket.findById(ticketId).select("_id organizationId createdBy assignedTo")
    : await Ticket.findOne({ code: ticketId }).select("_id organizationId createdBy assignedTo");
  if (
    !ticket ||
    !canAccessTicket(
      request.user!.role,
      request.user!.id,
      String(ticket.createdBy),
      request.user!.organizationId,
      String(ticket.organizationId),
      ticket.assignedTo ? String(ticket.assignedTo) : undefined,
    )
  ) {
    response.status(404).json({ error: "No se encontró el ticket." });
    return;
  }

  const notificationRecipients = await getNotificationRecipients(
    ticket.createdBy,
    ticket.assignedTo,
    ticket.organizationId,
    request.user!.id,
  );
  const message = await TicketMessage.create({
    ticketId: ticket._id,
    authorId: request.user!.id,
    authorName: request.user!.name,
    authorRole: request.user!.role === "CLIENT" ? "CLIENT" : "TEAM",
    content: input.content,
    visibility: "CLIENT",
    notificationEventType: request.user!.role === "CLIENT" ? "CLIENT_MESSAGE" : "TEAM_MESSAGE",
    notificationOrganizationId: ticket.organizationId,
    notificationRecipients,
  });
  const messageResponse = message.toObject();
  delete messageResponse.notificationEventType;
  delete messageResponse.notificationOrganizationId;
  delete messageResponse.notificationRecipients;
  response.status(201).json({ message: messageResponse });
});

ticketsRouter.patch(
  "/:ticketId/status",
  requireRoles(...internalRoles),
  async (request, response) => {
    const input = statusInputSchema.parse(request.body);
    const ticketId = Array.isArray(request.params.ticketId)
      ? request.params.ticketId[0]
      : request.params.ticketId;
    if (!ticketId) {
      response.status(404).json({ error: "No se encontró el ticket." });
      return;
    }
    const ticketIdQuery = mongoose.Types.ObjectId.isValid(ticketId)
      ? { _id: ticketId }
      : { code: ticketId };
    const currentTicket = await Ticket.findOne(ticketIdQuery)
      .select("_id organizationId createdBy assignedTo status");
    if (
      !currentTicket ||
      !canAccessTicket(
        request.user!.role,
        request.user!.id,
        String(currentTicket.createdBy),
        request.user!.organizationId,
        String(currentTicket.organizationId),
        currentTicket.assignedTo ? String(currentTicket.assignedTo) : undefined,
      )
    ) {
      response.status(404).json({ error: "No se encontró el ticket." });
      return;
    }
    if (currentTicket.status === input.status) {
      const ticket = await Ticket.findOne(ticketIdQuery);
      response.json({ ticket });
      return;
    }
    const notificationRecipients =
      input.status === "CLOSED"
        ? await getNotificationRecipients(
            currentTicket.createdBy,
            currentTicket.assignedTo,
            currentTicket.organizationId,
            request.user!.id,
          )
        : undefined;
    if (input.status !== "CLOSED") {
      const openTicket = await findOpenTicket(currentTicket.organizationId, currentTicket._id);
      if (openTicket) {
        response.status(409).json({ error: openTicketError });
        return;
      }
    }

    let ticket;
    try {
      ticket = await Ticket.findOneAndUpdate(
        { ...ticketIdQuery, status: currentTicket.status },
        {
          status: input.status,
          isOpen: input.status !== "CLOSED",
          closedAt: input.status === "CLOSED" ? new Date() : null,
        },
        { new: true, runValidators: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      response.status(409).json({ error: openTicketError });
      return;
    }
    if (!ticket) {
      const latestTicket = await Ticket.findOne(ticketIdQuery);
      if (!latestTicket) {
        response.status(404).json({ error: "No se encontró el ticket." });
        return;
      }
      response.json({ ticket: latestTicket });
      return;
    }
    await TicketMessage.create({
      ticketId: ticket._id,
      authorId: request.user!.id,
      authorName: request.user!.name,
      authorRole: "TEAM",
      content: `El estado del ticket cambió a ${ticket.status}.`,
      visibility: "CLIENT",
      ...(ticket.status === "CLOSED"
        ? {
            notificationEventType: "TICKET_CLOSED",
            notificationOrganizationId: ticket.organizationId,
            notificationRecipients,
          }
        : {}),
    });
    response.json({ ticket });
  },
);
