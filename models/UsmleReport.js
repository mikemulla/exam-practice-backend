const mongoose = require("mongoose");

// A student's report of a problem with a USMLE question ("Report a problem" under the explanation).
const usmleReportSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    q: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleQuestion", required: true },
    qid: { type: String, required: true },
    reason: { type: String, enum: ["wrong_answer", "unclear", "explanation", "labs", "typo", "other"], required: true },
    message: { type: String, default: "" },
    status: { type: String, enum: ["open", "resolved", "dismissed"], default: "open" },
    adminNote: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
usmleReportSchema.index({ status: 1, createdAt: -1 });
usmleReportSchema.index({ user: 1, q: 1 });

module.exports = mongoose.models.UsmleReport || mongoose.model("UsmleReport", usmleReportSchema);
