const mongoose = require("mongoose");

// Co-Block: one practice block shared by code. Friends who join within 24 hours get the same
// questions in the same order, and everyone's answers can be compared once each has finished.
const memberSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    test: { type: mongoose.Schema.Types.ObjectId, ref: "UsmleTest", required: true }, // this member's own block
    joinedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const usmleCoBlockSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true }, // 6 letters and digits, e.g. K7M2QX
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    step: { type: String, default: "step1" },
    mode: { type: String, enum: ["tutor", "timed"], required: true },
    label: { type: String, default: "" },
    total: { type: Number, default: 0 },
    timeLimitMs: { type: Number, default: null },
    expiresAt: { type: Date, required: true }, // no new members after this
    members: { type: [memberSchema], default: [] }, // the owner first
  },
  { timestamps: true },
);
usmleCoBlockSchema.index({ "members.user": 1, createdAt: -1 });

module.exports = mongoose.models.UsmleCoBlock || mongoose.model("UsmleCoBlock", usmleCoBlockSchema);
