const mongoose = require("mongoose");

// PQ insights: which topic a past question is about. One row per (question, topic).
// The topic belongs to a "main" subject (e.g. Medicine 500L OBGYN) whose topics are the shared list.
//   mcq:   a past-question MCQ (Question), kept in its own past-question subject (sourceSubjectId)
//   essay: a question of an essay past paper (EssayQuestion), in paperId
const pqTagSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["mcq", "essay"], required: true },
    itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", required: true, index: true },
    subjectId: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true, index: true },
    sourceSubjectId: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", default: null },
    paperId: { type: mongoose.Schema.Types.ObjectId, ref: "EssayPaper", default: null },
    by: { type: String, enum: ["ai", "admin"], default: "ai" },
  },
  { timestamps: true },
);
pqTagSchema.index({ kind: 1, itemId: 1, topicId: 1 }, { unique: true });

module.exports = mongoose.models.PqTag || mongoose.model("PqTag", pqTagSchema);
