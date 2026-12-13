const mongoose = require("mongoose");

// Where one student stands with one question: unused questions have no record.
// Performance uses the first attempt; the question pools (incorrect, omitted, marked) use the latest.
const STATUS = ["pending", "correct", "incorrect", "omitted"];
const usmleAnswerSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    q: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleQuestion", required: true },
    qid: String,
    step: { type: String, default: "step1" },
    system: String,
    topic: String,
    subject: String,
    status: { type: String, enum: STATUS, default: "pending" },
    firstStatus: { type: String, enum: STATUS, default: "pending" },
    attempts: { type: Number, default: 0 },
    marked: { type: Boolean, default: false },
    firstTimeMs: { type: Number, default: null },
    lastAt: { type: Date, default: null },
  },
  { timestamps: true },
);
usmleAnswerSchema.index({ user: 1, q: 1 }, { unique: true });
usmleAnswerSchema.index({ user: 1, step: 1 });

module.exports = mongoose.models.UsmleAnswer || mongoose.model("UsmleAnswer", usmleAnswerSchema);
