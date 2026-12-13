const mongoose = require("mongoose");

// A student's notebook entry for one USMLE question: their note, and whether they saved the
// explanation's table or its educational objective.
const usmleNoteSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    q: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleQuestion", required: true },
    qid: { type: String, required: true },
    step: { type: String, default: "step1" },
    system: { type: String, default: null },
    topic: { type: String, default: null },
    note: { type: String, default: "" },
    tableSaved: { type: Boolean, default: false },
    objectiveSaved: { type: Boolean, default: false },
  },
  { timestamps: true },
);
usmleNoteSchema.index({ user: 1, q: 1 }, { unique: true });
usmleNoteSchema.index({ user: 1, updatedAt: -1 });

module.exports = mongoose.models.UsmleNote || mongoose.model("UsmleNote", usmleNoteSchema);
