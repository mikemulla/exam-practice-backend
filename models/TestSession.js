const mongoose = require("mongoose");

// A test session records exactly which questions a student was given, together
// with a server-only snapshot of the answers. Answers never leave the server
// until the session is submitted, and each session can be graded only once.
const sessionQuestionSchema = new mongoose.Schema(
  {
    questionId: { type: mongoose.Schema.Types.ObjectId, required: true },
    questionText: String,
    options: [String],
    correctAnswer: String,
    explanation: String,
    hasImage: Boolean,
    // Same value for questions that share a library picture, so the browser loads it once.
    imageKey: String,
  },
  { _id: false },
);

const testSessionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    subjectId: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", default: null },
    mode: { type: String, enum: ["subject", "topic", "random", "retry", "mistakes", "review", "challenge", "insight", "short"], required: true },
    // PQ insights: the topic whose past-question MCQs this test is made of.
    insight: { type: { _id: false, topicId: mongoose.Schema.Types.ObjectId, name: String }, default: null },
    // Set when the student is answering a classmate's challenge (same questions, same order).
    challengeId: { type: mongoose.Schema.Types.ObjectId, ref: "Challenge", default: null },
    duration: { type: Number, required: true }, // seconds allowed for the test
    // "blind": answers at the end (timed). "tutor": no timer; each answer is checked as you go and then locked.
    study: { type: String, enum: ["blind", "tutor"], default: "blind" },
    // Tutor mode: questions whose answer was revealed. Their saved answer can't change any more.
    checked: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    questions: { type: [sessionQuestionSchema], default: [] },
    startedAt: { type: Date, required: true, default: Date.now },
    // Sessions are deleted automatically one day after they start.
    expiresAt: { type: Date, required: true },
    submittedAt: { type: Date, default: null },
    stopped: { type: Boolean, default: false },
    score: { type: Number, default: null },
    timeTaken: { type: Number, default: null },
    resultId: { type: mongoose.Schema.Types.ObjectId, ref: "TestResult", default: null },
    // Saved while the test is in progress, so it can be resumed.
    progress: {
      answers: {
        type: [new mongoose.Schema({ questionId: mongoose.Schema.Types.ObjectId, selectedAnswer: String }, { _id: false })],
        default: [],
      },
      flagged: { type: [mongoose.Schema.Types.ObjectId], default: [] },
      index: { type: Number, default: 0 },
      savedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

testSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
testSessionSchema.index({ userId: 1, submittedAt: 1, startedAt: -1 });

module.exports = mongoose.model("TestSession", testSessionSchema);
