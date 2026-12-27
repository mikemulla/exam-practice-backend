const mongoose = require("mongoose");

const testResultSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subject",
      required: true,
      index: true,
    },
    topicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Topic",
      default: null,
      index: true,
    },
    score: {
      type: Number,
      required: true,
      min: 0,
    },
    total: {
      type: Number,
      required: true,
      min: 1,
    },
    timeTaken: {
      type: Number,
      required: true,
      min: 0,
      max: 86400,
    },
    mode: {
      type: String,
      enum: ["subject", "topic", "random", "retry", "mistakes", "review", "challenge", "insight", "short"],
      default: "subject",
    },
    // "tutor" results are practice: saved like any result, but never on the leaderboard.
    study: { type: String, enum: ["blind", "tutor"], default: "blind" },
    // Taken from a topic saved on the phone (routes/offlineRoutes.js): never on the leaderboard.
    offline: { type: Boolean, default: undefined },
    submissionId: { type: String },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: "TestSession", default: null },
    submittedAt: { type: Date },
    answers: {
      type: [new mongoose.Schema({
        questionId: { type: mongoose.Schema.Types.ObjectId, required: true },
        questionText: String,
        options: [String],
        correctAnswer: String,
        explanation: String,
        selectedAnswer: { type: String, default: null },
        hasImage: Boolean,
      }, { _id: false })],
      default: undefined,
      select: false,
    },
  },
  { timestamps: true },
);

testResultSchema.index({ userId: 1, createdAt: -1 });
testResultSchema.index({ userId: 1, subjectId: 1 });
testResultSchema.index({ userId: 1, submissionId: 1 }, {
  unique: true, partialFilterExpression: { submissionId: { $type: "string" } },
});

module.exports = mongoose.model("TestResult", testResultSchema);
