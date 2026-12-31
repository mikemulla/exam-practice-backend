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
    // Set when a student moves up a class themselves (Settings), so they can undo a mistake for a week.
    levelChangedAt: { type: Date, default: null },
    previousLevel: { type: Number, default: null },
    // Set when a student changes their course themselves (Settings); allowed once every 365 days.
    courseChangedAt: { type: Date, default: null },
    previousCourseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", default: null },
    // Weekly progress email (students can switch it off; one-click unsubscribe link in each email).
    weeklyDigest: { type: Boolean, default: true },
    // Which version of the in-app intro slideshow the student has seen (0 = none).
    onboardingVersion: { type: Number, default: 0 },
    // Logins issued before this time can't be renewed (set when the password is reset).
    passwordChangedAt: { type: Date, default: null },
    lastDigestAt: { type: Date, default: null },
    // The year of the last New Year card they were sent (utils/yearCard.js), so nobody gets it twice.
    yearCardYear: { type: Number, default: null },
    // Activity tracking for the admin "who's online" views.
    lastSeenAt: { type: Date, default: null, index: true },
    lastSeenEstimated: { type: Boolean, default: false }, // filled in from an old test, before tracking began
    lastArea: { type: String, default: null }, // test | review | tutor | leaderboard | results | app
    lastDevice: { type: String, default: null }, // phone | tablet | computer
    lastInstalled: { type: Boolean, default: false }, // opened from the home-screen app
    lastLoginAt: { type: Date, default: null },
    loginCount: { type: Number, default: 0 },
    // Logins issued before this time stop working ("log out of all devices").
    sessionsRevokedAt: { type: Date, default: null },
    // Invite links (bamboapp.me/join/<inviteCode>). When an invited student finishes their
    // first test, both students get bonus AI tutor questions (see utils/invites.js).
    // No default for inviteCode: the unique index skips students who don't have one yet.
    inviteCode: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    inviteRewardedAt: { type: Date, default: null },
    // Extra AI tutor questions, used after the daily allowance runs out. They don't expire.
    tutorBonus: { type: Number, default: 0, min: 0 },
    // Last personal check-in / reminder email an admin sent.
    lastCheckInAt: { type: Date, default: null },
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
