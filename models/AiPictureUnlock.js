const mongoose = require("mongoose");

// Which students can open which picture, and what they paid. Opening it again is free.
// Everyone gets one free picture a day: at most one unlock per student has today's freeDay.
// (free: true marks the single free first picture of before 27 December 2026.)
// If the picture fails, its unlocks are refunded and deleted (so the free picture comes back too).
const aiPictureUnlockSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    pictureId: { type: mongoose.Schema.Types.ObjectId, ref: "AiPicture", required: true, index: true },
    credits: { type: Number, default: 0 },
    free: { type: Boolean, default: false },
    freeDay: { type: String, default: undefined }, // "2026-12-27", Nigerian time
  },
  { timestamps: true },
);

aiPictureUnlockSchema.index({ userId: 1, pictureId: 1 }, { unique: true });
aiPictureUnlockSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { free: true } });
aiPictureUnlockSchema.index({ userId: 1, freeDay: 1 }, { unique: true, partialFilterExpression: { freeDay: { $type: "string" } } });

module.exports = mongoose.model("AiPictureUnlock", aiPictureUnlockSchema);
