const mongoose = require("mongoose");

// A topic or essay paper a student saved on their phone to use without internet.
// The content itself is on the phone; this only counts what they have, for the free limit.
const offlineSaveSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["topic", "essay"], required: true },
    ref: { type: mongoose.Schema.Types.ObjectId, required: true }, // the topic or essay paper
    name: { type: String, default: "" },
    savedAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);
offlineSaveSchema.index({ user: 1, kind: 1, ref: 1 }, { unique: true });

module.exports = mongoose.models.OfflineSave || mongoose.model("OfflineSave", offlineSaveSchema);
