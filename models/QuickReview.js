const mongoose = require("mongoose");

const quickReviewSectionSchema = new mongoose.Schema(
  {
    heading: {
      type: String,
      required: true,
      trim: true,
    },
    points: {
      type: [String],
      default: [],
    },
  },
  { _id: false },
);

const quickReviewSchema = new mongoose.Schema(
  {
    subjectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Subject",
      required: true,
      index: true,
    },
    topicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Topic",
      required: true,
      unique: true,
      index: true,
    },
    summary: {
      type: String,
      default: "",
      trim: true,
    },
    sections: {
      type: [quickReviewSectionSchema],
      default: [],
    },
    extraNotes: {
      type: String,
      default: "",
      trim: true,
    },
    isPublished: {
      type: Boolean,
      default: true,
      index: true,
    },
  },
  { timestamps: true },
);

quickReviewSchema.index({ subjectId: 1, isPublished: 1 });

module.exports = mongoose.model("QuickReview", quickReviewSchema);
