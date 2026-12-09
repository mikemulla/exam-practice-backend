const mongoose = require("mongoose");

// "Challenge a classmate": one student's finished test, shared as bamboapp.me/c/<code>.
// Anyone who opens the link answers the same questions in the same order, and then both
// see a head-to-head result. The creator's score stays hidden until the other student submits.
const attemptSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: String, // "Chidi O." (first name and initial only)
    score: Number,
    total: Number,
    grid: String, // one character per question: 1 right, 0 wrong, - skipped
    resultId: { type: mongoose.Schema.Types.ObjectId, ref: "TestResult" },
    at: Date,
  },
  { _id: false },
);

const challengeSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true },
    creatorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    creatorName: String,
    // The creator's invite code, so a new student who signs up from the challenge counts as invited.
    inviteCode: String,
    resultId: { type: mongoose.Schema.Types.ObjectId, ref: "TestResult", required: true, unique: true },
    subjectId: { type: mongoose.Schema.Types.ObjectId, ref: "Subject", required: true },
    topicId: { type: mongoose.Schema.Types.ObjectId, ref: "Topic", default: null },
    subjectName: String,
    topicName: String,
    level: Number,
    questionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    duration: { type: Number, default: 300 }, // seconds, the same time the creator had
    score: Number,
    total: Number,
    grid: String,
    attempts: { type: [attemptSchema], default: [] },
    expiresAt: { type: Date, required: true }, // the link stops accepting new answers after this
  },
  { timestamps: true },
);

// Delete challenges 30 days after the link closes (results stay visible until then).
challengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

module.exports = mongoose.model("Challenge", challengeSchema);
