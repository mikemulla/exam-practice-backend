const mongoose = require("mongoose");

// A past paper a student sent in from "Send a paper". Its files are kept in EssaySubmissionFile.
const essaySubmissionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", default: null },
    level: { type: Number, default: null },
    subject: { type: String, default: "" },
    exam: { type: String, default: "" },
    year: { type: Number, default: null },
    note: { type: String, default: "" },
    files: { type: [{ _id: false, name: String, contentType: String, size: Number }], default: [] },
    status: { type: String, enum: ["new", "used", "not_usable"], default: "new", index: true },
  },
  { timestamps: true },
);

module.exports = mongoose.models.EssaySubmission || mongoose.model("EssaySubmission", essaySubmissionSchema);
