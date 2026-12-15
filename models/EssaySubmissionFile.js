const mongoose = require("mongoose");

// One photo or PDF of a sent-in paper. Read only by admins.
const essaySubmissionFileSchema = new mongoose.Schema(
  {
    submission: { type: mongoose.Schema.Types.ObjectId, ref: "EssaySubmission", required: true, index: true },
    index: { type: Number, required: true },
    contentType: { type: String, required: true },
    data: { type: Buffer, required: true },
  },
  { timestamps: true },
);
essaySubmissionFileSchema.index({ submission: 1, index: 1 }, { unique: true });

module.exports = mongoose.models.EssaySubmissionFile || mongoose.model("EssaySubmissionFile", essaySubmissionFileSchema);
