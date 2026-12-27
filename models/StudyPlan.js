const mongoose = require("mongoose");

// A student's study planner: the exams they're preparing for and topics they added by hand.
// One per student. Each day's plan is saved separately (StudyPlanDay).
const examSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    date: { type: String, required: true }, // Lagos calendar day, "YYYY-MM-DD"
    subjectIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Subject" }],
    minutesPerDay: { type: Number, default: 45 },
    // Essay papers it covers, as "level|subject|exam". Unset on exams saved before this choice existed:
    // those use the papers whose subject matches the exam's subjects.
    essays: { type: [String], default: undefined },
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: "ClassEvent", default: null }, // added from a class event
  },
  { timestamps: true },
);

const studyPlanSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    exams: { type: [examSchema], default: [] },
    pinned: { type: [String], default: [] }, // topic ids
    // Study plan emails: "countdown" (7, 3 and 1 day before the exam), "daily" (also an evening
    // email when today's plan isn't finished) or "off".
    emails: { type: String, enum: ["countdown", "daily", "off"], default: "countdown" },
    lastEmailDay: { type: String, default: null },
    countdownSent: { type: [String], default: [] }, // "<examId>:<days before>"
  },
  { timestamps: true },
);

module.exports = mongoose.models.StudyPlan || mongoose.model("StudyPlan", studyPlanSchema);
