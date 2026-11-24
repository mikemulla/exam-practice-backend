const mongoose = require("mongoose");

// A log of weekly-email runs, so the admin page can show when it last ran.
const digestRunSchema = new mongoose.Schema(
  {
    trigger: { type: String, enum: ["schedule", "cron", "admin"], required: true },
    dryRun: { type: Boolean, default: false },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    considered: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    note: { type: String, default: "" },
  },
  { timestamps: true },
);
digestRunSchema.index({ startedAt: -1 });

module.exports = mongoose.model("DigestRun", digestRunSchema);
