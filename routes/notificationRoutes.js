const express = require("express");
const mongoose = require("mongoose");

const Course = require("../models/Course");
const Subject = require("../models/Subject");
const Topic = require("../models/Topic");
const User = require("../models/User");
const Question = require("../models/Question");

const { verifyAdminToken } = require("../middleware/authMiddleware");
const { sendEmail } = require("../utils/emailClient");

const router = express.Router();

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

function normalizeIdArray(value) {
  if (!Array.isArray(value)) return [];

  return [...new Set(value.map((id) => String(id).trim()).filter(Boolean))];
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function getNotificationData({ courseId, level, subjectIds, topicIds }) {
  if (!isValidObjectId(courseId)) {
    return { error: { status: 400, message: "Invalid course ID" } };
  }

  const numericLevel = Number(level);
  if (![100, 200, 300, 400, 500, 600].includes(numericLevel)) {
    return { error: { status: 400, message: "Invalid level" } };
  }

  const cleanSubjectIds = normalizeIdArray(subjectIds);
  const cleanTopicIds = normalizeIdArray(topicIds);

  const invalidSubjectId = cleanSubjectIds.find((id) => !isValidObjectId(id));
  const invalidTopicId = cleanTopicIds.find((id) => !isValidObjectId(id));

  if (invalidSubjectId) {
    return { error: { status: 400, message: "Invalid subject ID selected" } };
  }

  if (invalidTopicId) {
    return { error: { status: 400, message: "Invalid topic ID selected" } };
  }

  if (cleanSubjectIds.length === 0 && cleanTopicIds.length === 0) {
    return {
      error: {
        status: 400,
        message: "Select at least one subject or one topic",
      },
    };
  }

  const course = await Course.findById(courseId).lean();
  if (!course) {
    return { error: { status: 404, message: "Course not found" } };
  }

  const subjectQuery = {
    courseId,
    level: numericLevel,
  };

  if (cleanSubjectIds.length > 0) {
    subjectQuery._id = { $in: cleanSubjectIds };
  }

  let subjects = await Subject.find(subjectQuery).sort({ name: 1 }).lean();

  if (
    cleanSubjectIds.length > 0 &&
    subjects.length !== cleanSubjectIds.length
  ) {
    return {
      error: {
        status: 400,
        message:
          "One or more selected subjects do not match this course and level",
      },
    };
  }

  let topics = [];

  if (cleanTopicIds.length > 0) {
    topics = await Topic.find({ _id: { $in: cleanTopicIds } })
      .populate("subjectId", "name courseId level")
      .sort({ name: 1 })
      .lean();

    if (topics.length !== cleanTopicIds.length) {
      return {
        error: {
          status: 400,
          message: "One or more selected topics could not be found",
        },
      };
    }

    const invalidTopic = topics.find((topic) => {
      const subject = topic.subjectId;
      return (
        !subject ||
        subject.courseId.toString() !== courseId.toString() ||
        Number(subject.level) !== numericLevel
      );
    });

    if (invalidTopic) {
      return {
        error: {
          status: 400,
          message:
            "One or more selected topics do not match this course and level",
        },
      };
    }

    const topicSubjectIds = [
      ...new Set(topics.map((topic) => topic.subjectId._id.toString())),
    ];

    const existingSubjectIds = new Set(
      subjects.map((subject) => subject._id.toString()),
    );

    const missingTopicSubjectIds = topicSubjectIds.filter(
      (id) => !existingSubjectIds.has(id),
    );

    if (missingTopicSubjectIds.length > 0) {
      const topicSubjects = await Subject.find({
        _id: { $in: missingTopicSubjectIds },
        courseId,
        level: numericLevel,
      })
        .sort({ name: 1 })
        .lean();

      subjects = [...subjects, ...topicSubjects];
    }
  }

  // Whole subjects picked: the email lists each subject with its size, not every topic in it.
  if (cleanTopicIds.length === 0 && subjects.length > 0) {
    const ids = subjects.map((subject) => subject._id);
    const group = (Model) => Model.aggregate([{ $match: { subjectId: { $in: ids } } }, { $group: { _id: "$subjectId", n: { $sum: 1 } } }]);
    const [topicCounts, questionCounts] = await Promise.all([group(Topic), group(Question)]);
    const countOf = (rows, id) => rows.find((r) => String(r._id) === String(id))?.n || 0;
    subjects = subjects.map((subject) => ({ ...subject, topicCount: countOf(topicCounts, subject._id), questionCount: countOf(questionCounts, subject._id) }));
  }

  const users = await User.find({
    courseId,
    level: numericLevel,
  })
    .select("fullName email")
    .sort({ fullName: 1 })
    .lean();

  return {
    course,
    level: numericLevel,
    subjects,
    topics,
    users,
    cleanSubjectIds,
    cleanTopicIds,
  };
}

function buildEmailContent({
  course,
  level,
  subjects,
  topics,
  customMessage,
  frontendUrl,
}) {
  const site = frontendUrl.replace(/\/$/, "");
  const loginUrl = `${site}/user-login`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const sizeOf = (s) => [s.topicCount ? plural(s.topicCount, "topic") : "", s.questionCount ? plural(s.questionCount, "question") : ""].filter(Boolean).join(" · ");
  const items = topics.length > 0
    ? topics.map((t) => ({ name: t.name, sub: t.subjectId?.name || "" }))
    : subjects.map((s) => ({ name: s.name, sub: sizeOf(s) }));
  const practice = subjects.some((s) => s.source === "practice");
  const what = topics.length > 0 ? "topics" : subjects.length === 1 ? "subject" : "subjects";

  const subject = `New on Bambo: practice questions for ${course.name} ${level}L`;
  const itemHtml = items
    .map((i) => `<tr><td style="padding:12px 14px;border-bottom:1px solid #e2e8f0;"><div style="font-weight:600;color:#0f172a;">${escapeHtml(i.name)}</div>${i.sub ? `<div style="font-size:13px;color:#64748b;margin-top:2px;">${escapeHtml(i.sub)}</div>` : ""}</td></tr>`)
    .join("");
  const practiceHtml = practice
    ? `<p style="margin:16px 0 0;font-size:13px;color:#475569;">Subjects marked <strong>Bambo practice set</strong> are written from the national curriculum (NUC CCMAS), not your school's past questions. Each question has a full explanation, and every topic has a quick review.</p>`
    : "";
  const customMessageHtml = customMessage
    ? `<div style="margin:20px 0 0;padding:14px 16px;border-left:4px solid #185FA5;background:#E6F1FB;border-radius:6px;color:#0e3d6e;">${escapeHtml(customMessage)}</div>`
    : "";

  const html = `
    <div style="font-family:'Segoe UI',Arial,sans-serif;line-height:1.6;color:#0f172a;max-width:600px;margin:0 auto;">
      <div style="background:#185FA5;padding:28px 24px;border-radius:12px 12px 0 0;">
        <p style="margin:0;color:#cfe3f7;font-size:13px;font-weight:600;letter-spacing:.04em;">BAMBO · ${escapeHtml(course.name)} ${level}L</p>
        <h1 style="margin:6px 0 0;color:#ffffff;font-size:24px;font-weight:700;">New practice questions for your class</h1>
      </div>
      <div style="background:#ffffff;padding:24px;border:1px solid #e2e8f0;border-top:none;">
        <p style="margin:0 0 16px;font-size:15px;color:#334155;">These ${what} are now on Bambo for ${escapeHtml(course.name)} ${level}L:</p>
        <table role="presentation" style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:8px;">${itemHtml}</table>
        ${practiceHtml}
        ${customMessageHtml}
        <div style="margin:28px 0 8px;text-align:center;">
          <a href="${loginUrl}" style="background:#185FA5;color:#ffffff;text-decoration:none;padding:13px 30px;border-radius:8px;display:inline-block;font-weight:700;font-size:15px;">Start practising</a>
        </div>
      </div>
      <div style="background:#f1f5f9;padding:16px 24px;border-radius:0 0 12px 12px;border:1px solid #e2e8f0;border-top:none;text-align:center;">
        <p style="margin:0;font-size:12px;color:#64748b;">You're getting this because your Bambo account is for ${escapeHtml(course.name)}, ${level}L.</p>
        <p style="margin:6px 0 0;font-size:11px;color:#94a3b8;">© ${new Date().getFullYear()} Bambo · ${escapeHtml(site.replace(/^https?:\/\//, ""))}</p>
      </div>
    </div>
  `;

  const text = [
    `New practice questions for ${course.name} ${level}L on Bambo`,
    "",
    `These ${what} are now on Bambo:`,
    ...items.map((i) => `- ${i.name}${i.sub ? ` (${i.sub})` : ""}`),
    "",
    ...(practice ? ["Subjects marked \"Bambo practice set\" are written from the national curriculum (NUC CCMAS), not your school's past questions.", ""] : []),
    ...(customMessage ? [customMessage, ""] : []),
    `Start practising: ${loginUrl}`,
    "",
    `You're getting this because your Bambo account is for ${course.name}, ${level}L.`,
  ].join("\n");

  return { subject, html, text };
}

router.post(
  "/questions-available/preview",
  verifyAdminToken,
  async (req, res) => {
    try {
      const { courseId, level } = req.body;

      if (!isValidObjectId(courseId)) {
        return res.status(400).json({ message: "Invalid course ID" });
      }

      const numericLevel = Number(level);

      if (![100, 200, 300, 400, 500, 600].includes(numericLevel)) {
        return res.status(400).json({ message: "Invalid level" });
      }

      const users = await User.find({
        courseId,
        level: numericLevel,
      })
        .select("_id")
        .lean();

      res.json({
        recipientCount: users.length,
      });
    } catch (error) {
      console.error("Preview notification recipients error:", error);
      res.status(500).json({ message: "Failed to preview recipients" });
    }
  },
);

router.post("/questions-available", verifyAdminToken, async (req, res) => {
  try {
    const {
      courseId,
      level,
      subjectIds = [],
      topicIds = [],
      customMessage = "",
    } = req.body;

    const data = await getNotificationData({
      courseId,
      level,
      subjectIds,
      topicIds,
    });

    if (data.error) {
      return res
        .status(data.error.status)
        .json({ message: data.error.message });
    }

    const { course, users, subjects, topics } = data;

    if (users.length === 0) {
      return res.status(400).json({
        message: "No users found for this course and level",
        recipientCount: 0,
        sentCount: 0,
      });
    }

    const selectedSubjectIds = subjects.map((subject) => subject._id);
    const selectedTopicIds = topics.map((topic) => topic._id);

    const questionCount = await Question.countDocuments({
      subjectId: { $in: selectedSubjectIds },
      ...(selectedTopicIds.length > 0
        ? { topicId: { $in: selectedTopicIds } }
        : {}),
    });

    if (questionCount === 0) {
      return res.status(400).json({
        message:
          "No questions found for the selected subjects/topics. Add questions before notifying users.",
      });
    }

    const frontendUrl =
      process.env.FRONTEND_URL ||
      process.env.ALLOWED_ORIGINS?.split(",")?.[0]?.trim() ||
      "http://localhost:5173";

    const emailContent = buildEmailContent({
      course,
      level: data.level,
      subjects,
      topics,
      customMessage: String(customMessage || "").trim(),
      frontendUrl,
    });

    let sentCount = 0;
    const failed = [];

    for (const user of users) {
      try {
        await sendEmail({
          to: user.email,
          subject: emailContent.subject,
          html: emailContent.html,
          text: emailContent.text,
        });

        sentCount += 1;
      } catch (error) {
        console.error("Notification email failed:", user.email, error);
        failed.push(user.email);
      }
    }

    res.json({
      message: `Notification sent to ${sentCount} of ${users.length} user(s).`,
      recipientCount: users.length,
      sentCount,
      failedCount: failed.length,
      failed,
    });
  } catch (error) {
    console.error("Send questions available notification error:", error);
    res.status(500).json({ message: "Failed to send notification" });
  }
});

module.exports = router;
module.exports.buildEmailContent = buildEmailContent;
