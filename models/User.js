const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    password: {
      type: String,
      required: true,
    },
    courseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Course",
      required: true,
      index: true,
    },
    level: {
      type: Number,
      required: true,
      enum: [100, 200, 300, 400, 500, 600],
      index: true,
    },
    // Weekly progress email (students can switch it off; one-click unsubscribe link in each email).
    weeklyDigest: { type: Boolean, default: true },
    // Which version of the in-app intro slideshow the student has seen (0 = none).
    onboardingVersion: { type: Number, default: 0 },
    // Logins issued before this time can't be renewed (set when the password is reset).
    passwordChangedAt: { type: Date, default: null },
    lastDigestAt: { type: Date, default: null },
    resetPasswordToken: {
      type: String,
      default: null,
      index: true,
    },
    resetPasswordExpires: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

module.exports = mongoose.model("User", userSchema);
