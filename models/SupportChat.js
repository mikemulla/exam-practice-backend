const mongoose = require("mongoose");

// One support conversation per student. The Bambo assistant (AI) answers while status is "ai";
// "waiting" means the student asked for a person or the assistant handed over; "human" means
// an admin is replying. Admins can hand the chat back to the assistant or mark it solved.
const actionSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, maxlength: 80 },
    sub: { type: String, default: "", maxlength: 120 },
    to: { type: String, required: true, maxlength: 160 },
  },
  { _id: false },
);

const messageSchema = new mongoose.Schema(
  {
    from: { type: String, enum: ["student", "ai", "admin", "system"], required: true },
    text: { type: String, required: true, maxlength: 4000 },
    pose: { type: String, enum: ["wave", "think", "explain", "celebrate", "envelope"], default: undefined },
    actions: { type: [actionSchema], default: undefined },
    at: { type: Date, default: Date.now },
  },
  { _id: true },
);

const supportChatSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    status: { type: String, enum: ["ai", "waiting", "human"], default: "ai" },
    messages: { type: [messageSchema], default: [] }, // the newest 300 are kept
    lastMessageAt: { type: Date, default: Date.now },
    lastFrom: { type: String, default: "" },
    adminUnread: { type: Number, default: 0 },
    studentUnread: { type: Number, default: 0 },
    handoffReason: { type: String, default: "" },
    handoffAt: { type: Date, default: null },
    alertedAt: { type: Date, default: null }, // alert email sent; cleared when an admin replies
    resolvedAt: { type: Date, default: null },
    aiDay: { type: String, default: "" }, // YYYY-MM-DD the counter below belongs to
    aiToday: { type: Number, default: 0 },
    aiTotal: { type: Number, default: 0 },
    aiBusyUntil: { type: Date, default: () => new Date(0) },
    lastRequestId: { type: String, default: "" },
    lastPage: { type: String, default: "" },
    topicResetAt: { type: Date, default: null },
  },
  { timestamps: true },
);
supportChatSchema.index({ status: 1, lastMessageAt: -1 });
supportChatSchema.index({ lastMessageAt: -1 });

module.exports = mongoose.models.SupportChat || mongoose.model("SupportChat", supportChatSchema);
