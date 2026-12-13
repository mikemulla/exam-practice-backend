const mongoose = require("mongoose");

// A flashcard with its spaced-review schedule. Cards made from a question show that
// question's smart card; cards a student writes keep their own front and back.
const usmleCardSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    q: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleQuestion", default: null },
    qid: { type: String, default: null },
    step: { type: String, default: "step1" },
    system: { type: String, default: null },
    source: { type: String, enum: ["wrong", "saved", "own"], required: true },
    front: { type: String, default: "" },
    back: { type: String, default: "" },
    due: { type: Date, default: Date.now },
    interval: { type: Number, default: 0 }, // days
    ease: { type: Number, default: 2.5 },
    reps: { type: Number, default: 0 },
    lapses: { type: Number, default: 0 },
    reviews: { type: Number, default: 0 },
    passes: { type: Number, default: 0 }, // reviews graded hard, good or easy (for retention)
    lastReviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
usmleCardSchema.index({ user: 1, due: 1 });
usmleCardSchema.index({ user: 1, q: 1 }, { unique: true, partialFilterExpression: { q: { $type: "objectId" } } });

module.exports = mongoose.models.UsmleCard || mongoose.model("UsmleCard", usmleCardSchema);
