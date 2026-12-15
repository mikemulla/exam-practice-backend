const mongoose = require("mongoose");

// One question of an essay paper, with its detailed answer (written once by the pipeline, sized to
// the marks) and Bo's explanations, written once on first request and then shared by every student.
const essayQuestionSchema = new mongoose.Schema(
  {
    paper: { type: mongoose.Schema.Types.ObjectId, ref: "EssayPaper", required: true, index: true },
    order: { type: Number, required: true },
    label: { type: String, required: true },
    text: { type: String, required: true },
    marks: { type: Number, default: null },
    topic: { type: String, default: "" },
    // (a), (b)… each with optional sub-parts (i), (ii)… one level down
    parts: {
      type: [{
        _id: false, label: String, title: String, marks: { type: Number, default: null },
        parts: { type: [{ _id: false, label: String, title: String, marks: { type: Number, default: null } }], default: [] },
      }],
      default: [],
    },
    answer: { type: mongoose.Schema.Types.Mixed, required: true }, // { intro, sections: [{ heading, part, marks, body: [blocks] }] }
    answerSource: { type: String, enum: ["uploaded", "written"], default: "uploaded" },
    words: { type: Number, default: 0 },
    hash: { type: String, default: "" }, // of text + marks + answer, so a re-upload knows what changed
    reviewed: { type: Boolean, default: false }, // an admin has checked an answer written without one from the paper
    hidden: { type: Boolean, default: false },
    bo: {
      type: {
        _id: false,
        simple: { type: mongoose.Schema.Types.Mixed, default: null }, // { text, at }
        exam: { type: mongoose.Schema.Types.Mixed, default: null }, // { points: [], at }
        quiz: { type: mongoose.Schema.Types.Mixed, default: null }, // { question, options, answer, explanation, at }
      },
      default: () => ({}),
    },
  },
  { timestamps: true },
);
essayQuestionSchema.index({ paper: 1, label: 1 }, { unique: true });

module.exports = mongoose.models.EssayQuestion || mongoose.model("EssayQuestion", essayQuestionSchema);
