const mongoose = require("mongoose");

// An essay past-question paper (Study ▾ → Essay past questions). Uploaded by the paper pipeline
// as a draft; students see it only once an admin publishes it.
const essayPaperSchema = new mongoose.Schema(
  {
    pid: { type: String, required: true, unique: true }, // the pipeline's id, e.g. MBBS-200-ANATOMY-2MB-2023
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true, index: true },
    level: { type: Number, required: true, enum: [100, 200, 300, 400, 500, 600] },
    subject: { type: String, required: true, trim: true },
    exam: { type: String, required: true, trim: true },
    year: { type: Number, required: true },
    credit: { type: String, default: "" },
    status: { type: String, enum: ["draft", "published", "hidden"], default: "draft", index: true },
    questionCount: { type: Number, default: 0 },
    totalMarks: { type: Number, default: null },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
essayPaperSchema.index({ courseId: 1, status: 1, level: 1, year: -1 });

module.exports = mongoose.models.EssayPaper || mongoose.model("EssayPaper", essayPaperSchema);
