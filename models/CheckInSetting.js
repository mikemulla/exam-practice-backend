const mongoose = require("mongoose");

// One document (key "auto"): whether automatic check-ins are on, and when they last ran.
const checkInSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    on: { type: Boolean, default: false },
    lastRunDay: { type: String, default: "" }, // Lagos day, so two servers can't both run it
    lastRunAt: { type: Date, default: null },
    lastSent: { type: Number, default: 0 },
    lastFailed: { type: Number, default: 0 },
  },
  { timestamps: true },
);

module.exports = mongoose.model("CheckInSetting", checkInSettingSchema);
