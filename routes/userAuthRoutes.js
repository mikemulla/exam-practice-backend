const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { sendEmail } = require("../utils/emailClient");
const User = require("../models/User");
const Course = require("../models/Course");
const TestResult = require("../models/TestResult");
const Flashcard = require("../models/Flashcard");
const { bumpResultsVersion } = require("../utils/resultsVersion");
const {
  verifyAdminToken,
  verifyUserToken,
} = require("../middleware/authMiddleware");
const {
  studentLoginLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
} = require("../middleware/rateLimiter");
const {
  signupValidation,
  loginValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
  validObjectId,
  paginationValidation,
} = require("../middleware/validators");

const router = express.Router();
const UserLogin = require("../models/UserLogin");
const { levelChangeCheck } = require("../utils/levelAccess");
const { deviceFrom } = require("../utils/activity");
const { cleanCode } = require("../utils/invites");

// Remember each sign-in for the admin Students page. Never blocks the login.
async function recordLogin(userId, req) {
  try {
    const now = new Date();
    const device = deviceFrom(req.headers["user-agent"]);
    await Promise.all([
      User.updateOne({ _id: userId }, { $set: { lastLoginAt: now, lastSeenAt: now, lastSeenEstimated: false, ...(device ? { lastDevice: device } : {}) }, $inc: { loginCount: 1 } }),
      UserLogin.create({ userId, at: now, device }),
    ]);
  } catch (error) {
    console.error("Could not record login:", error.message);
  }
}

const FALLBACK_DUMMY_HASH =
  "$2a$12$Cj6UzMDM.H6dfI/f/IKcFei6dn9BpqyF3u6SX0plfDx2bUp7sXcXK";

function getPagination(req) {
  const page = Math.max(Number(req.query.page || 1), 1);
  const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 100);
  return { page, limit, skip: (page - 1) * limit };
}

function escapeHtml(value = "") {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

async function sendResetEmail(user, resetUrl) {
  console.log("Sending reset email to:", user.email);

  return sendEmail({
    to: user.email,
    subject: "Password Reset Request",
    text: `Hi ${user.fullName},\n\nUse this link to reset your password. It expires in 1 hour:\n${resetUrl}\n\nIf you did not request this, ignore this email.`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <h2 style="color: #0f172a;">Reset your password</h2>
        <p style="color: #475569;">Hi ${escapeHtml(user.fullName)},</p>
        <p style="color: #475569;">You requested a password reset. Click the button below to set a new password. This link expires in <strong>1 hour</strong>.</p>
        <a href="${resetUrl}" style="display:inline-block;margin:20px 0;padding:12px 24px;background:#185FA5;color:white;border-radius:8px;text-decoration:none;font-weight:600;">Reset Password</a>
        <p style="color:#94a3b8;font-size:13px;">If you did not request this, you can safely ignore this email.</p>
      </div>
    `,
  });
}

router.get(
  "/admin/all",
  verifyAdminToken,
  paginationValidation,
  async (req, res) => {
    try {
      const { page, limit, skip } = getPagination(req);

      const [users, total] = await Promise.all([
        User.find()
          .populate("courseId", "name")
          .select("-password -resetPasswordToken -resetPasswordExpires")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit),
        User.countDocuments(),
      ]);

      res.json({
        data: users,
        users,
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      });
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  },
);

router.get("/me", verifyUserToken, async (req, res) => {
  try {
    const user = await User.findById(req.userId)
      .populate("courseId", "name")
      .select("-password -resetPasswordToken -resetPasswordExpires");

    if (!user) return res.status(404).json({ message: "User not found" });

    res.json(user);
  } catch (error) {
    console.error("Fetch profile error:", error);
    res.status(500).json({ message: "Failed to fetch profile" });
  }
});

// Move up a class (or undo a move made by mistake within a week).
router.post("/me/level", verifyUserToken, async (req, res) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    const check = levelChangeCheck(user, req.body?.level, new Date());
    if (!check.ok) return res.status(400).json({ message: check.message });

    const from = user.level;
    user.level = Number(req.body.level);
    if (check.undo) {
      user.previousLevel = null;
      user.levelChangedAt = null;
    } else {
      user.previousLevel = from;
      user.levelChangedAt = new Date();
    }
    await user.save();
    bumpResultsVersion(); // both class leaderboards change size, so drop the cached copies

    const fresh = await User.findById(user._id)
      .populate("courseId", "name")
      .select("-password -resetPasswordToken -resetPasswordExpires");
    res.json({ message: check.undo ? `Moved back to ${user.level} Level.` : `You're now in ${user.level} Level.`, user: fresh });
  } catch (error) {
    console.error("Change level error:", error);
    res.status(500).json({ message: "Couldn't change your level. Please try again." });
  }
});

// Change course once every 365 days; after that, students must contact admin.
const COURSE_CHANGE_DAYS = 365;
const COURSE_CHANGE_MS = COURSE_CHANGE_DAYS * 24 * 60 * 60 * 1000;

router.post("/me/course", verifyUserToken, async (req, res) => {
  try {
    const rawId = String(req.body?.courseId || "").trim();
    if (!/^[a-f\d]{24}$/i.test(rawId)) {
      return res.status(400).json({ message: "Please choose a valid course." });
    }

    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    if (String(user.courseId) === rawId) {
      return res.status(400).json({ message: "You are already enrolled in that course." });
    }

    const now = Date.now();
    if (user.courseChangedAt) {
      const changedMs = new Date(user.courseChangedAt).getTime();
      const nextMs = changedMs + COURSE_CHANGE_MS;
      if (now < nextMs) {
        const nextDate = new Date(nextMs).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        });
        return res.status(400).json({
          message: `You can only change your course once a year. Your next self-service change is on ${nextDate}. Please contact admin if you need help.`,
          nextAllowedAt: new Date(nextMs).toISOString(),
        });
      }
    }

    const targetCourse = await Course.findById(rawId).select("name");
    if (!targetCourse) {
      return res.status(404).json({ message: "That course could not be found." });
    }

    user.previousCourseId = user.courseId;
    user.courseId = targetCourse._id;
    user.courseChangedAt = new Date(now);
    await user.save();
    bumpResultsVersion();

    const fresh = await User.findById(user._id)
      .populate("courseId", "name")
      .select("-password -resetPasswordToken -resetPasswordExpires");

    res.json({
      message: `Your course has been changed to ${targetCourse.name}.`,
      nextAllowedAt: new Date(now + COURSE_CHANGE_MS).toISOString(),
      user: fresh,
    });
  } catch (error) {
    console.error("Change course error:", error);
    res.status(500).json({ message: "Couldn't change your course. Please try again." });
  }
});

router.delete(
  "/:id",
  verifyAdminToken,
  validObjectId("id"),
  async (req, res) => {
    try {
      const user = await User.findByIdAndDelete(req.params.id);

      if (!user) return res.status(404).json({ message: "User not found" });

      await TestResult.deleteMany({ userId: req.params.id });
      await Flashcard.deleteMany({ userId: req.params.id });

      res.json({ message: "User and related results deleted successfully" });
    } catch (error) {
      console.error("Error deleting user:", error);
      res.status(500).json({ message: "Failed to delete user" });
    }
  },
);

router.post("/signup", studentLoginLimiter, signupValidation, async (req, res) => {
  try {
    const { fullName, email, password, courseId, level } = req.body;

    const course = await Course.findById(courseId);
    if (!course) {
      return res.status(400).json({ message: "Invalid course selected" });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "Email already in use" });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    // Signed up from a classmate's invite or challenge link? Remember who invited them.
    // A wrong or unknown code never stops the signup.
    let invitedBy = null;
    const inviteCode = cleanCode(req.body.inviteCode);
    if (inviteCode) {
      const inviter = await User.findOne({ inviteCode }).select("_id").catch(() => null);
      if (inviter) invitedBy = inviter._id;
    }

    const user = await User.create({
      fullName: fullName.trim(),
      email,
      password: hashedPassword,
      courseId,
      level: Number(level),
      invitedBy,
    });

    const token = jwt.sign(
      { userId: user._id, role: "user" },
      process.env.JWT_SECRET,
      { expiresIn: "7d" },
    );

    await recordLogin(user._id, req);

    res.status(201).json({
      message: "Signup successful",
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        course: { _id: course._id, name: course.name },
        level: user.level,
      },
    });
  } catch (error) {
    console.error("Signup error:", error);
    res.status(500).json({ message: "Signup failed" });
  }
});

router.post("/login", studentLoginLimiter, loginValidation, async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).populate("courseId", "name");
    if (!user) {
      await bcrypt.compare(
        password,
        process.env.DUMMY_HASH || FALLBACK_DUMMY_HASH,
      );
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const passwordMatches = await bcrypt.compare(password, user.password);

    if (!passwordMatches) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const token = jwt.sign(
      { userId: user._id, role: "user" },
      process.env.JWT_SECRET,
      { expiresIn: "7d" },
    );

    await recordLogin(user._id, req);

    res.json({
      message: "Login successful",
      token,
      user: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        course: user.courseId,
        level: user.level,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Login failed" });
  }
});

router.post(
  "/forgot-password",
  forgotPasswordLimiter,
  forgotPasswordValidation,
  async (req, res) => {
    try {
      const { email } = req.body;
      const user = await User.findOne({ email });

      if (!user) {
        return res.json({
          message: "If that email exists, a reset link has been sent.",
        });
      }

      const resetToken = crypto.randomBytes(32).toString("hex");
      const hashedToken = crypto
        .createHash("sha256")
        .update(resetToken)
        .digest("hex");

      user.resetPasswordToken = hashedToken;
      user.resetPasswordExpires = Date.now() + 60 * 60 * 1000;
      await user.save();

      res.json({
        message: "If that email exists, a reset link has been sent.",
      });

      const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;

      sendResetEmail(user, resetUrl)
        .then(() => {
          console.log(`Reset email sent to ${user.email}`);
        })
        .catch((mailError) => {
          console.error("Brevo reset email failed:", mailError);
        });
    } catch (error) {
      console.error("Forgot password error:", error);
      res.status(500).json({
        message: "Something went wrong. Please try again.",
      });
    }
  },
);

router.post(
  "/reset-password/:token",
  resetPasswordLimiter,
  resetPasswordValidation,
  async (req, res) => {
    try {
      const { token } = req.params;
      const { password } = req.body;

      const hashedToken = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

      const user = await User.findOne({
        resetPasswordToken: hashedToken,
        resetPasswordExpires: { $gt: Date.now() },
      });

      if (!user) {
        return res.status(400).json({
          message:
            "Reset link is invalid or has expired. Please request a new one.",
        });
      }

      user.password = await bcrypt.hash(password, 12);
      user.passwordChangedAt = new Date();
      user.resetPasswordToken = null;
      user.resetPasswordExpires = null;
      await user.save();

      res.json({ message: "Password reset successfully. You can now log in." });
    } catch (error) {
      console.error("Reset password error:", error);
      res.status(500).json({
        message: "Something went wrong. Please try again.",
      });
    }
  },
);

router.patch("/admin/bulk-update", verifyAdminToken, async (req, res) => {
  try {
    const { userIds, courseId, level } = req.body;

    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({
        message: "Select at least one user",
      });
    }

    const updateData = {};

    if (courseId) {
      const course = await Course.findById(courseId);

      if (!course) {
        return res.status(400).json({
          message: "Invalid course selected",
        });
      }

      updateData.courseId = courseId;
    }

    if (level) {
      updateData.level = Number(level);
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        message: "No update data provided",
      });
    }

    const result = await User.updateMany(
      {
        _id: {
          $in: userIds,
        },
      },
      {
        $set: updateData,
      },
    );
    if (updateData.level || updateData.courseId) bumpResultsVersion();

    res.json({
      message: `${result.modifiedCount} users updated successfully`,
    });
  } catch (error) {
    console.error("Bulk update users error:", error);

    res.status(500).json({
      message: "Failed to update users",
    });
  }
});

module.exports = router;
