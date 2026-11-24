const mongoose = require("mongoose");

const REPORT_REASONS = ["wrong_answer", "unclear", "typo", "explanation", "image", "other"];

const questionReportSchema = new mongoose.Schema(
  {
    questionId: { type: mongoose.Schema.Types.ObjectId, ref: "Question", required: true, index: true },
    subjectId: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true, index: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    message: { type: String, trim: true, maxlength: 1000, default: "" },
    status: { type: String, enum: ["open", "resolved", "dismissed"], default: "open", index: true },
    adminNote: { type: String, trim: true, maxlength: 1000, default: "" },
    closedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One open report per student per question (they can edit it instead of adding more).
questionReportSchema.index(
  { userId: 1, questionId: 1 },
  { unique: true, partialFilterExpression: { status: "open" } },
);
questionReportSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model("QuestionReport", questionReportSchema);
module.exports.REPORT_REASONS = REPORT_REASONS;
