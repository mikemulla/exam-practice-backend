const mongoose = require("mongoose");

// The written side of a flashcard, shared by every student who saves the same question, so each one is
// written once. _id includes a fingerprint of the question: editing the question gives it a new card.
const flashcardContentSchema = new mongoose.Schema(
  {
    _id: String,
    questionId: { type: mongoose.Schema.Types.ObjectId, ref: "Question", required: true, index: true },
    kind: { type: String, enum: ["peel", "trap"], required: true },
    // ready: use data. none: this question can't make this kind of card. writing: being written, or a try failed.
    status: { type: String, enum: ["writing", "ready", "none"], default: "writing" },
    data: { type: mongoose.Schema.Types.Mixed, default: null },
    tries: { type: Number, default: 0 },
    triedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

module.exports = mongoose.models.FlashcardContent || mongoose.model("FlashcardContent", flashcardContentSchema);
