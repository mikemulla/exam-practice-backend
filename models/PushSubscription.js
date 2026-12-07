const mongoose = require("mongoose");

// One row per browser or phone that turned on the daily reminder.
// The endpoint is unique to that browser; the keys encrypt the message for it.
const pushSubscriptionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    // Lagos calendar day ("YYYY-MM-DD") of the last reminder sent to this browser.
    lastSentDay: { type: String, default: null },
    failures: { type: Number, default: 0 },
  },
  { timestamps: true },
);

module.exports = mongoose.model("PushSubscription", pushSubscriptionSchema);
