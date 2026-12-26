const mongoose = require("mongoose");

// One question a student saved with "Save as flashcard". Only the link is kept here: the wording
// always comes from the question itself, so a corrected question corrects every saved card.
const flashcardSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    questionId: { type: mongoose.Schema.Types.ObjectId, ref: "Question", required: true },
    // The wrong option they picked, if any: the trap card is built from it.
    pick: { type: String, default: "" },
    step: { type: Number, default: 0 },
    reviews: { type: Number, default: 0 },
    dueAt: { type: Date, required: true },
  },
  { timestamps: true },
);
flashcardSchema.index({ userId: 1, questionId: 1 }, { unique: true });
flashcardSchema.index({ userId: 1, dueAt: 1 });

module.exports = mongoose.models.Flashcard || mongoose.model("Flashcard", flashcardSchema);
