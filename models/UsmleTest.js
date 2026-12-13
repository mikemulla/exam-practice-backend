const mongoose = require("mongoose");

// One block of USMLE questions: a practice block (tutor or timed) or one block of a self-assessment.
const itemSchema = new mongoose.Schema(
  {
    q: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleQuestion", required: true },
    qid: String,
    system: String,
    topic: String,
    subject: String,
    answer: { type: Number, default: null }, // option index, null = not answered
    correct: { type: Boolean, default: null },
    marked: { type: Boolean, default: false },
    note: { type: String, default: "" },
    strikes: { type: [Number], default: [] }, // options struck out
    highlights: [{ _id: false, start: Number, end: Number }], // character ranges of questionText
    timeMs: { type: Number, default: 0 },
    answeredAt: { type: Date, default: null },
    firstPick: { type: Number, default: null }, // first option chosen, for the answer-change audit
    changes: { type: Number, default: 0 }, // times the answer was switched to a different option
  },
  { _id: false },
);

const usmleTestSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    step: { type: String, default: "step1" },
    mode: { type: String, enum: ["tutor", "timed"], required: true },
    kind: { type: String, enum: ["practice", "assessment"], default: "practice" },
    label: { type: String, default: "" },
    filters: { type: mongoose.Schema.Types.Mixed, default: {} },
    items: [itemSchema],
    current: { type: Number, default: 0 },
    status: { type: String, enum: ["active", "finished"], default: "active" },
    timeLimitMs: { type: Number, default: null }, // timed blocks only
    timeUsedMs: { type: Number, default: 0 },
    assessment: { type: mongoose.Schema.Types.ObjectId, default: null }, // shared by the blocks of one self-assessment
    block: { type: Number, default: null },
    coCode: { type: String, default: null }, // set when the block is part of a Co-Block
    score: { correct: { type: Number, default: 0 }, total: { type: Number, default: 0 } },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
usmleTestSchema.index({ user: 1, status: 1, createdAt: -1 });
usmleTestSchema.index({ user: 1, assessment: 1 });

module.exports = mongoose.models.UsmleTest || mongoose.model("UsmleTest", usmleTestSchema);
