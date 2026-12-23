const mongoose = require("mongoose");

// One row per check-in email, automatic or sent by an admin, so we can see who came back
// and what students answered.
const checkInEmailSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["start", "week", "stopped", "checkin", "reminder", "comeback", "welldone"], required: true },
    auto: { type: Boolean, default: false },
    sentAt: { type: Date, required: true },
    topicName: { type: String, default: "" },
    // Only for "stopped": the button the student tapped, and anything they added.
    answer: { type: String, enum: ["cost", "missing", "exams", null], default: null },
    answeredAt: { type: Date, default: null },
    note: { type: String, default: "", maxlength: 500 },
  },
  { timestamps: true },
);
checkInEmailSchema.index({ userId: 1, sentAt: -1 });
checkInEmailSchema.index({ sentAt: -1 });

module.exports = mongoose.model("CheckInEmail", checkInEmailSchema);
