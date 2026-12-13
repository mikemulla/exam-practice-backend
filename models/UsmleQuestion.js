const mongoose = require("mongoose");

// One USMLE practice question. Written by the question pipeline and uploaded through
// POST /api/usmle/admin/questions/bulk, which checks it with usmle/validate.cjs first.
const usmleQuestionSchema = new mongoose.Schema(
  {
    qid: { type: String, required: true, unique: true }, // e.g. S1-GEN-0002
    step: { type: String, default: "step1", index: true },
    system: { type: String, required: true, index: true },
    topic: { type: String, required: true, index: true },
    subject: { type: String, required: true, index: true },
    difficulty: { type: String, enum: ["easy", "medium", "hard"], default: "medium" },
    coverageConcept: { type: String, default: "" },
    questionText: { type: String, required: true },
    table: { type: mongoose.Schema.Types.Mixed, default: null },
    labs: [{ _id: false, test: String, value: Number }],
    options: { type: [String], required: true },
    correctAnswer: { type: String, required: true },
    // Wrong-option explanations are a list, because option text can contain dots, which map keys can't.
    explanation: {
      correct: { type: String, default: "" },
      wrong: [{ _id: false, option: String, text: String }],
      table: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    educationalObjective: { type: String, default: "" },
    smartCard: { front: { type: String, default: "" }, back: { type: String, default: "" } },
    distractorNotes: [String],
    calc: { type: mongoose.Schema.Types.Mixed, default: null },
    qc: { type: mongoose.Schema.Types.Mixed, default: null }, // pipeline record; never sent to students
    active: { type: Boolean, default: true, index: true },
    // First attempts by students, for "what other students chose".
    stats: {
      answered: { type: Number, default: 0 },
      correct: { type: Number, default: 0 },
      choices: { type: [Number], default: () => [0, 0, 0, 0, 0] },
      timeMs: { type: Number, default: 0 }, // total time on first attempts, for the average pace
    },
  },
  { timestamps: true },
);

module.exports = mongoose.models.UsmleQuestion || mongoose.model("UsmleQuestion", usmleQuestionSchema);
