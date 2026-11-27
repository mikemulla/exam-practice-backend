const mongoose = require("mongoose");

// One row per student per day they used the app (Lagos calendar day, "YYYY-MM-DD").
const userActivityDaySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    day: { type: String, required: true, index: true },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", default: null },
    level: { type: Number, default: null },
  },
  { timestamps: true },
);
userActivityDaySchema.index({ userId: 1, day: 1 }, { unique: true });

module.exports = mongoose.model("UserActivityDay", userActivityDaySchema);
