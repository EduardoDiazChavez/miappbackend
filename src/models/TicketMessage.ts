import { Schema, model } from "mongoose";

const notificationRecipientSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    readAt: { type: Date, default: null },
  },
  { _id: false },
);

const ticketMessageSchema = new Schema(
  {
    ticketId: { type: Schema.Types.ObjectId, ref: "Ticket", required: true, index: true },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    authorName: { type: String, required: true },
    authorRole: { type: String, enum: ["CLIENT", "TEAM"], required: true },
    content: { type: String, required: true, trim: true, maxlength: 2000 },
    visibility: { type: String, enum: ["CLIENT", "INTERNAL"], default: "CLIENT", required: true },
    notificationEventType: {
      type: String,
      enum: ["TICKET_CREATED", "CLIENT_MESSAGE", "TEAM_MESSAGE", "TICKET_CLOSED"],
      select: false,
    },
    notificationOrganizationId: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      select: false,
    },
    notificationRecipients: {
      type: [notificationRecipientSchema],
      default: undefined,
      select: false,
    },
  },
  { timestamps: true },
);

ticketMessageSchema.index({ ticketId: 1, createdAt: 1 });
ticketMessageSchema.index({ "notificationRecipients.userId": 1, createdAt: -1 });

export const TicketMessage = model("TicketMessage", ticketMessageSchema);
