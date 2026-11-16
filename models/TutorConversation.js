const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  resultId: { type: mongoose.Schema.Types.ObjectId, required: true },
  questionId: { type: mongoose.Schema.Types.ObjectId, required: true },
  // Practice answers are private. Only publicConversation may serialize turns.
  turns: { type: [mongoose.Schema.Types.Mixed], default: [] },
  version: { type: Number, default: 0 },
  calls: { type: Number, default: 0 },
  lastRequestId: String,
  busyUntil: { type: Date, default: () => new Date(0) },
}, { timestamps: true });
schema.index({ userId: 1, resultId: 1, questionId: 1 }, { unique: true });
module.exports = mongoose.model("TutorConversation", schema);
