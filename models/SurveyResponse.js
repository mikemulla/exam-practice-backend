const mongoose = require("mongoose");

// In-app survey ("What's the main problem you have with Bambo?"). One row per answer or "Not now".
const surveyResponseSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    answer: { type: String, default: null }, // null = the student chose "Not now"
    note: { type: String, default: "", maxlength: 500 },
    level: { type: Number, default: null },
    at: { type: Date, required: true },
    followUpAt: { type: Date, default: null }, // an admin asked Dr. Bo to message the student about this answer
  },
  { timestamps: true },
);
surveyResponseSchema.index({ userId: 1, at: -1 });
surveyResponseSchema.index({ at: -1 });

module.exports = mongoose.model("SurveyResponse", surveyResponseSchema);
