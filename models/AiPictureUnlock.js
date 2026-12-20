const mongoose = require("mongoose");

// Which students can open which picture, and what they paid. Opening it again is free.
// A student's first picture is free: at most one unlock per student has free: true.
// If the picture fails, its unlocks are refunded and deleted (so the free picture comes back too).
const aiPictureUnlockSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    pictureId: { type: mongoose.Schema.Types.ObjectId, ref: "AiPicture", required: true, index: true },
    credits: { type: Number, default: 0 },
    free: { type: Boolean, default: false },
  },
  { timestamps: true },
);

aiPictureUnlockSchema.index({ userId: 1, pictureId: 1 }, { unique: true });
aiPictureUnlockSchema.index({ userId: 1 }, { unique: true, partialFilterExpression: { free: true } });

module.exports = mongoose.model("AiPictureUnlock", aiPictureUnlockSchema);
