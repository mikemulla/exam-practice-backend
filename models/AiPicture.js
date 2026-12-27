const mongoose = require("mongoose");

// A teaching picture Dr. Bo drew for a student (quick review, missed question, or a custom request).
// Pictures with a `key` are shared: the next student who asks about the same review or question
// gets the saved picture instead of a new drawing. Custom requests have no key.
const aiPictureSchema = new mongoose.Schema(
  {
    // "review:<quickReviewId>", "question:<questionId>" or "essay:<questionId>:…" (a diagram in an essay answer). Removed when a picture fails or is hidden,
    // so the next request draws a fresh one.
    key: { type: String, default: undefined },
    kind: { type: String, enum: ["review", "question", "essay", "custom"], required: true },
    title: { type: String, default: "", maxlength: 200 },
    request: { type: String, default: "", maxlength: 300 }, // what the student typed, if anything
    sourceRef: { type: String, default: "" }, // e.g. "topic:<id>" or "result:<id>/<questionId>", for admin
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // expired: nobody opened it for PICTURE_KEEP_DAYS (default 30), so the image was deleted to save space.
    status: { type: String, enum: ["drawing", "ready", "failed", "expired"], default: "drawing", index: true },
    stage: { type: String, default: "planning" }, // planning | drawing | checking | redrawing | done
    failReason: { type: String, default: "" }, // refused | blocked | inaccurate | error | stuck
    failMessage: { type: String, default: "" },
    errorDetail: { type: String, default: "" }, // for admin only: what the AI service said (keys redacted)
    data: { type: String, select: false }, // base64
    contentType: { type: String, default: "" },
    size: { type: Number, default: 0 },
    brief: {
      title: String,
      layout: String,
      prompt: String,
      labels: [String],
    },
    check: {
      verdict: String,
      problems: [String],
      minor: [String],
    },
    attempts: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    approved: { type: Boolean, default: false }, // "Checked by Bambo"
    hidden: { type: Boolean, default: false, index: true },
    reports: {
      type: [new mongoose.Schema({
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        note: { type: String, maxlength: 500 },
        at: { type: Date, default: Date.now },
      }, { _id: false })],
      default: [],
    },
    reportCount: { type: Number, default: 0, index: true },
    unlocks: { type: Number, default: 0 },
    lastOpenedAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true },
);

aiPictureSchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: "string" } } });
aiPictureSchema.index({ createdAt: -1 });

module.exports = mongoose.model("AiPicture", aiPictureSchema);
