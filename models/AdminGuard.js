const mongoose = require("mongoose");

// One document (key "admin") that guards the admin login: recent wrong tries from anywhere,
// the lock that follows too many of them, and the last authenticator code used (a code works once).
const adminGuardSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    failures: { type: [{ at: Date, rightPassword: Boolean, _id: false }], default: [] },
    lockedUntil: { type: Date, default: null },
    lastCodeStep: { type: Number, default: 0 },
    wrongCodeAlertAt: { type: Date, default: null },
  },
  { timestamps: true },
);

module.exports = mongoose.models.AdminGuard || mongoose.model("AdminGuard", adminGuardSchema);
