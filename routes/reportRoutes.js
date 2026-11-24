const express = require("express");
const { verifyAdminToken, verifyUserToken } = require("../middleware/authMiddleware");

const REASONS = ["wrong_answer", "unclear", "typo", "explanation", "image", "other"];
const DAILY_LIMIT = 20;
const MIN_ATTEMPTS = 5;
const TOP_SCORE = 0.8; // "strong students" scored 80%+ on the whole test
const MAX_RESULTS_SCANNED = 3000;

const isObjectId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/**
 * Per-question statistics from saved test results (each with an answers snapshot).
 * Pure function so it is easy to test.
 */
function computeInsights(results, { minAttempts = MIN_ATTEMPTS } = {}) {
  const stats = new Map();
  for (const r of results) {
    const answers = Array.isArray(r.answers) ? r.answers : [];
    if (!answers.length || r.mode === "retry") continue;
    const strong = Number(r.total) > 0 && Number(r.score) / Number(r.total) >= TOP_SCORE;
    for (const a of answers) {
      const id = String(a.questionId);
      if (!stats.has(id)) stats.set(id, { questionId: id, attempts: 0, correct: 0, skipped: 0, topAttempts: 0, topWrong: 0, wrongPicks: {} });
      const s = stats.get(id);
      const right = a.selectedAnswer != null && a.selectedAnswer === a.correctAnswer;
      s.attempts += 1;
      if (right) s.correct += 1;
      else if (a.selectedAnswer == null) s.skipped += 1;
      else s.wrongPicks[a.selectedAnswer] = (s.wrongPicks[a.selectedAnswer] || 0) + 1;
      if (strong) {
        s.topAttempts += 1;
        if (!right) s.topWrong += 1;
      }
    }
  }
  const out = [];
  for (const s of stats.values()) {
    if (s.attempts < minAttempts) continue;
    const correctRate = s.correct / s.attempts;
    const [commonWrong, commonWrongCount] = Object.entries(s.wrongPicks).sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const flags = [];
    if (s.topAttempts >= 3 && s.topWrong / s.topAttempts >= 0.5) flags.push("top_students_miss");
    if (commonWrong && commonWrongCount / s.attempts >= 0.5) flags.push("popular_wrong_answer");
    if (correctRate < 0.3) flags.push("very_hard");
    out.push({
      questionId: s.questionId,
      attempts: s.attempts,
      correctRate: Math.round(correctRate * 100),
      skippedRate: Math.round((s.skipped / s.attempts) * 100),
      topAttempts: s.topAttempts,
      topWrongRate: s.topAttempts ? Math.round((s.topWrong / s.topAttempts) * 100) : null,
      commonWrong,
      commonWrongRate: commonWrong ? Math.round((commonWrongCount / s.attempts) * 100) : 0,
      flags,
    });
  }
  // Most suspicious first: flags, then lowest correct rate.
  return out.sort((a, b) => b.flags.length - a.flags.length || a.correctRate - b.correctRate);
}

function createReportRouter({ User, Subject, Question, QuestionReport, TestResult, now = () => new Date() }) {
  const router = express.Router();

  /* ── students ── */
  router.post("/", verifyUserToken, async (req, res) => {
    try {
      const { questionId } = req.body || {};
      const reason = req.body?.reason;
      const message = String(req.body?.message || "").trim().slice(0, 1000);
      if (!isObjectId(questionId)) throw httpError(400, "Invalid question");
      if (!REASONS.includes(reason)) throw httpError(400, "Please choose what's wrong with the question.");
      if (reason === "other" && message.length < 5) throw httpError(400, "Please describe the problem in a few words.");

      const [user, question] = await Promise.all([User.findById(req.userId), Question.findById(questionId)]);
      if (!user) throw httpError(404, "User not found");
      if (!question) throw httpError(404, "That question no longer exists.");
      const subject = await Subject.findById(question.subjectId);
      const allowed = subject && String(subject.courseId) === String(user.courseId) && Number(subject.level) === Number(user.level);
      if (!allowed) throw httpError(404, "That question no longer exists.");

      const existing = await QuestionReport.findOne({ userId: req.userId, questionId, status: "open" });
      if (existing) {
        await QuestionReport.updateOne({ _id: existing._id }, { $set: { reason, message } });
        return res.json({ ok: true, updated: true });
      }

      const since = new Date(now().getTime() - 24 * 60 * 60 * 1000);
      const today = await QuestionReport.countDocuments({ userId: req.userId, createdAt: { $gte: since } });
      if (today >= DAILY_LIMIT) throw httpError(429, "You've sent a lot of reports today. Thank you! Please try again tomorrow.");

      await QuestionReport.create({
        questionId,
        subjectId: question.subjectId,
        topicId: question.topicId || null,
        userId: req.userId,
        reason,
        message,
      });
      res.status(201).json({ ok: true });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      if (error.code === 11000) return res.json({ ok: true, updated: true });
      console.error("Report question error:", error);
      res.status(500).json({ message: "Couldn't send the report" });
    }
  });

  /* ── admin ── */
  router.get("/admin", verifyAdminToken, async (req, res) => {
    try {
      const status = ["open", "resolved", "dismissed"].includes(req.query.status) ? req.query.status : "open";
      const reports = await QuestionReport.find({ status }).sort({ createdAt: -1 }).limit(1000).lean();
      const openCount = status === "open" ? reports.length : await QuestionReport.countDocuments({ status: "open" });

      const groups = new Map();
      for (const r of reports) {
        const id = String(r.questionId);
        if (!groups.has(id)) groups.set(id, { questionId: id, count: 0, reasons: {}, messages: [], latest: r.createdAt, closedAt: r.closedAt, adminNote: r.adminNote });
        const g = groups.get(id);
        g.count += 1;
        g.reasons[r.reason] = (g.reasons[r.reason] || 0) + 1;
        if (r.message) g.messages.push({ reason: r.reason, message: r.message, at: r.createdAt });
      }

      const ids = [...groups.keys()];
      const questions = ids.length
        ? await Question.find({ _id: { $in: ids } })
            .select("questionText options correctAnswer explanation subjectId topicId imageSize imageContentType")
            .populate("subjectId", "name level")
            .populate("topicId", "name")
            .lean()
        : [];
      const byId = new Map(questions.map((q) => [String(q._id), q]));
      const items = [...groups.values()]
        .map((g) => ({ ...g, question: byId.get(g.questionId) || null }))
        .sort((a, b) => b.count - a.count || new Date(b.latest) - new Date(a.latest));

      res.json({ status, openCount, items });
    } catch (error) {
      console.error("List reports error:", error);
      res.status(500).json({ message: "Couldn't load reports" });
    }
  });

  router.patch("/admin/question/:questionId", verifyAdminToken, async (req, res) => {
    try {
      const { questionId } = req.params;
      if (!isObjectId(questionId)) throw httpError(400, "Invalid question");
      const status = req.body?.status;
      if (!["resolved", "dismissed", "open"].includes(status)) throw httpError(400, "Invalid status");
      const adminNote = String(req.body?.note || "").trim().slice(0, 1000);
      const from = status === "open" ? { $in: ["resolved", "dismissed"] } : "open";
      const result = await QuestionReport.updateMany(
        { questionId, status: from },
        { $set: { status, adminNote, closedAt: status === "open" ? null : now() } },
      );
      res.json({ ok: true, updated: result?.modifiedCount ?? result?.nModified ?? 0 });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      if (error.code === 11000) return res.status(409).json({ message: "A student already has a new open report for this question." });
      console.error("Update reports error:", error);
      res.status(500).json({ message: "Couldn't update reports" });
    }
  });

  router.get("/admin/insights", verifyAdminToken, async (req, res) => {
    try {
      const { subjectId } = req.query;
      if (!isObjectId(subjectId)) throw httpError(400, "Choose a subject");
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 365, 7), 3650);
      const since = new Date(now().getTime() - days * 24 * 60 * 60 * 1000);

      const results = await TestResult.find({ subjectId, createdAt: { $gte: since }, "answers.0": { $exists: true } })
        .select("+answers score total mode")
        .sort({ createdAt: -1 })
        .limit(MAX_RESULTS_SCANNED)
        .lean();
      const rows = computeInsights(results).slice(0, 150);

      const questions = rows.length
        ? await Question.find({ _id: { $in: rows.map((r) => r.questionId) } })
            .select("questionText options correctAnswer explanation subjectId topicId")
            .populate("topicId", "name")
            .lean()
        : [];
      const byId = new Map(questions.map((q) => [String(q._id), q]));
      const openReports = rows.length
        ? await QuestionReport.find({ questionId: { $in: rows.map((r) => r.questionId) }, status: "open" }).select("questionId").lean()
        : [];
      const reportCount = {};
      for (const r of openReports) reportCount[String(r.questionId)] = (reportCount[String(r.questionId)] || 0) + 1;

      res.json({
        subjectId,
        days,
        testsScanned: results.length,
        items: rows
          .filter((r) => byId.has(r.questionId))
          .map((r) => ({ ...r, openReports: reportCount[r.questionId] || 0, question: byId.get(r.questionId) })),
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Question insights error:", error);
      res.status(500).json({ message: "Couldn't work out question insights" });
    }
  });

  return router;
}

function createDefaultReportRouter() {
  return createReportRouter({
    User: require("../models/User"),
    Subject: require("../models/Subject"),
    Question: require("../models/Question"),
    QuestionReport: require("../models/QuestionReport"),
    TestResult: require("../models/TestResult"),
  });
}

module.exports = { createReportRouter, createDefaultReportRouter, computeInsights };
