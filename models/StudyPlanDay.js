const mongoose = require("mongoose");

// One day of a student's study plan. Built the first time they (or the 7pm reminder) look at
// that day, then kept, so ticks and the calendar stay stable.
const taskSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    type: { type: String, enum: ["mcq", "review", "mistakes", "mock", "essay"], required: true },
    title: { type: String, default: "" },
    detail: { type: String, default: "" },
    minutes: { type: Number, default: 10 },
    topicId: { type: String, default: null },
    subjectId: { type: String, default: null },
    link: { type: String, default: "" },
    auto: { type: Boolean, default: false }, // ticks itself when they finish a matching test
    carried: { type: String, default: null }, // the day it was moved from
    added: { type: Boolean, default: false }, // an essay question the student added to today by hand
  },
  { _id: false },
);

const studyPlanDaySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    day: { type: String, required: true }, // Lagos calendar day
    examId: { type: String, required: true },
    examName: { type: String, default: "" },
    stamp: { type: String, default: "" },
    tasks: { type: [taskSchema], default: [] },
    done: { type: [String], default: [] }, // keys ticked by hand
    autoDone: { type: [String], default: [] }, // keys finished by a test (last seen)
    completedAt: { type: Date, default: null },
    carriedAt: { type: Date, default: null }, // unfinished tasks were moved to a later day
  },
  { timestamps: true },
);
studyPlanDaySchema.index({ userId: 1, day: 1 }, { unique: true });

module.exports = mongoose.models.StudyPlanDay || mongoose.model("StudyPlanDay", studyPlanDaySchema);
