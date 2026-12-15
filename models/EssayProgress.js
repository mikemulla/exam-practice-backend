const mongoose = require("mongoose");

// A student's place on one essay question: read or saved, their own points, which of Bo's
// explanations they have opened (each costs one credit the first time), follow-ups and last check.
const essayProgressSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    question: { type: mongoose.Schema.Types.ObjectId, ref: "EssayQuestion", required: true },
    paper: { type: mongoose.Schema.Types.ObjectId, ref: "EssayPaper", required: true },
    read: { type: Boolean, default: false },
    saved: { type: Boolean, default: false },
    points: { type: String, default: "" },
    opened: { type: [String], default: [] }, // "simple" | "exam" | "quiz"
    followups: { type: [{ _id: false, q: String, a: String, at: Date }], default: [] },
    check: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true },
);
essayProgressSchema.index({ user: 1, question: 1 }, { unique: true });
essayProgressSchema.index({ user: 1, paper: 1 });
essayProgressSchema.index({ user: 1, updatedAt: -1 });

module.exports = mongoose.models.EssayProgress || mongoose.model("EssayProgress", essayProgressSchema);
