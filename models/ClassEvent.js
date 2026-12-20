const mongoose = require("mongoose");

// An upcoming exam, test or deadline that admin sets for a department (course) and one or more
// levels. Students in that class see it in their study planner and can add it to their plan.
const classEventSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 80 },
    kind: { type: String, enum: ["exam", "test", "deadline", "other"], default: "exam" },
    date: { type: String, required: true }, // Lagos calendar day, "YYYY-MM-DD"
    endDate: { type: String, default: null }, // last day, for an exam that runs over several days
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true },
    levels: { type: [Number], required: true },
    subjectIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Subject" }],
    note: { type: String, default: "", maxlength: 300 },
  },
  { timestamps: true },
);
classEventSchema.index({ courseId: 1, date: 1 });

module.exports = mongoose.models.ClassEvent || mongoose.model("ClassEvent", classEventSchema);
