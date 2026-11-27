const mongoose = require("mongoose");

// A record of each sign-in, kept for 180 days.
const userLoginSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  at: { type: Date, default: Date.now },
  device: { type: String, default: null },
});
userLoginSchema.index({ userId: 1, at: -1 });
userLoginSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

module.exports = mongoose.model("UserLogin", userLoginSchema);
