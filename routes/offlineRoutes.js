const express = require("express");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { canAccessSubject } = require("../utils/levelAccess");
const { bumpResultsVersion } = require("../utils/resultsVersion");
const { sessionQuestions, QUESTION_FIELDS } = require("./testRoutes");

// Study without internet: a student saves a topic (questions, answers, pictures, quick review) or an
// essay paper on their phone, and tests taken from it are sent here once they are back online.
// Free: 3 topics and 3 essay papers at a time. No limit while they have paid to remove ads.
// Offline tests are marked again here, count towards scores and Review, and never count on the
// leaderboard: the answers were on the phone.

const FREE_LIMIT = 3;
const NEW_SAVES_PER_DAY = 40; // nobody studies this many new ones a day; it slows down copying the question bank
const MAX_ANSWERS = 2000;
const MAX_TIME_TAKEN = 86400;
const DAY = 24 * 60 * 60 * 1000;
const OLDEST_RESULT = 60 * DAY;

const isId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const isClientId = (v) => typeof v === "string" && /^local-[A-Za-z0-9-]{8,60}$/.test(v);
// Never 401 or 403 here: the site logs the student out on those.
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (!e.status) console.error("Offline route error:", e);
    res.status(e.status || 500).json({ message: e.status ? e.message : "Something went wrong. Please try again.", ...(e.extra || {}) });
  }
};
const visible = (q) => !q.hidden && (q.answerSource !== "written" || q.reviewed);

function createOfflineRouter({
  User, Subject, Topic, Question, QuestionImage, QuickReview, TestResult, EssayPaper, EssayQuestion, EssayProgress, OfflineSave,
  adFreeUntil, unlockBadges = async () => [], afterResult = null,
  authenticate = verifyUserToken, now = () => new Date(),
}) {
  const router = express.Router();
  router.use(authenticate);

  async function student(req) {
    const user = await User.findById(req.userId).select("_id courseId level").lean();
    if (!user) throw httpError(404, "Student not found.");
    return user;
  }

  async function status(userId) {
    const [until, saves] = await Promise.all([
      adFreeUntil(userId, now()),
      OfflineSave.find({ user: userId }).sort({ savedAt: 1 }).lean(),
    ]);
    return {
      limit: FREE_LIMIT, unlimited: Boolean(until), unlimitedUntil: until,
      saves: saves.map((s) => ({ kind: s.kind, id: String(s.ref), name: s.name, savedAt: s.savedAt })),
    };
  }

  async function loadTopic(user, id) {
    const topic = isId(id) ? await Topic.findById(id).lean() : null;
    const subject = topic ? await Subject.findById(topic.subjectId).lean() : null;
    if (!topic || !subject || !canAccessSubject(subject, user)) throw httpError(404, "This topic isn't available.");
    const [questions, review] = await Promise.all([
      Question.find({ topicId: topic._id }).select(QUESTION_FIELDS).lean(),
      QuickReview.findOne({ topicId: topic._id, isPublished: true }).select("summary sections extraNotes").lean(),
    ]);
    if (!questions.length) throw httpError(404, "This topic has no questions yet.");
    return { topic, subject, questions, review };
  }

  async function loadPaper(user, id) {
    const paper = isId(id) ? await EssayPaper.findById(id).lean() : null;
    if (!paper || paper.status !== "published" || String(paper.courseId) !== String(user.courseId)) throw httpError(404, "This paper isn't available.");
    const questions = (await EssayQuestion.find({ paper: paper._id }).lean()).filter(visible).sort((a, b) => a.order - b.order);
    if (!questions.length) throw httpError(404, "This paper has no questions yet.");
    return { paper, questions };
  }

  // Saving again what they already have (a new phone, or an updated topic) is always allowed.
  async function remember(user, kind, ref, name) {
    const at = now();
    const mine = await OfflineSave.findOne({ user: user._id, kind, ref }).lean();
    if (!mine) {
      const s = await status(user._id);
      const used = s.saves.filter((x) => x.kind === kind).length;
      if (!s.unlimited && used >= FREE_LIMIT) {
        throw httpError(409, `You already have ${FREE_LIMIT} ${kind === "topic" ? "topics" : "essay papers"} saved. Take one off, or remove ads to save more.`, { reason: "limit", ...s });
      }
      const today = await OfflineSave.countDocuments({ user: user._id, createdAt: { $gte: new Date(at.getTime() - DAY) } });
      if (today >= NEW_SAVES_PER_DAY) throw httpError(429, "That's a lot of saving for one day. Please try again tomorrow.");
    }
    await OfflineSave.updateOne({ user: user._id, kind, ref }, { $set: { name, savedAt: at } }, { upsert: true });
  }

  router.get("/", wrap(async (req, res) => res.json(await status(req.userId))));

  // How big it is, shown before saving.
  router.get("/topics/:id/size", wrap(async (req, res) => {
    const { questions, review } = await loadTopic(await student(req), req.params.id);
    const names = [...new Set(questions.filter((q) => !q.imageSize && !q.imageContentType && q.imageName).map((q) => q.imageName))];
    const library = names.length ? await QuestionImage.find({ name: { $in: names } }).select("size").lean() : [];
    const own = questions.filter((q) => q.imageSize || q.imageContentType);
    const pictureBytes = [...library.map((x) => x.size), ...own.map((q) => q.imageSize)].reduce((s, n) => s + (Number(n) || 0), 0);
    res.json({
      questions: questions.length, pictures: library.length + own.length, review: Boolean(review),
      bytes: Buffer.byteLength(JSON.stringify([questions, review])) + Math.round(pictureBytes * 1.34), // pictures travel as base64
    });
  }));

  router.get("/essays/:id/size", wrap(async (req, res) => {
    const { questions } = await loadPaper(await student(req), req.params.id);
    res.json({ questions: questions.length, bytes: Buffer.byteLength(JSON.stringify(questions.map((q) => [q.text, q.parts, q.answer]))) });
  }));

  router.post("/topics/:id", wrap(async (req, res) => {
    const user = await student(req);
    const { topic, subject, questions, review } = await loadTopic(user, req.params.id);
    const list = await sessionQuestions(questions, { QuestionImage });
    await remember(user, "topic", topic._id, topic.name);
    const subjectView = { _id: String(subject._id), name: subject.name, level: subject.level, source: subject.source || "", duration: subject.duration };
    const topicView = { _id: String(topic._id), name: topic.name };
    res.json({
      kind: "topic", id: topicView._id, name: topic.name, subject: subjectView, topic: topicView,
      questions: list.map(({ questionId, ...q }) => ({ _id: String(questionId), ...q })),
      review: review ? { ...review, topicId: topicView, subjectId: subjectView } : null,
      savedAt: now(), status: await status(user._id),
    });
  }));

  router.post("/essays/:id", wrap(async (req, res) => {
    const user = await student(req);
    const { paper, questions } = await loadPaper(user, req.params.id);
    const progress = new Map((await EssayProgress.find({ user: user._id, paper: paper._id }).lean()).map((p) => [String(p.question), p]));
    const name = `${paper.subject} ${paper.year}`;
    await remember(user, "essay", paper._id, name);
    res.json({
      kind: "essay", id: String(paper._id), name,
      paper: { id: String(paper._id), subject: paper.subject, exam: paper.exam, year: paper.year, level: paper.level, credit: paper.credit || "" },
      questions: questions.map((q) => {
        const p = progress.get(String(q._id));
        const opened = (p?.opened || []).filter((k) => q.bo && q.bo[k]); // Bo's explanations they already paid for
        return {
          id: String(q._id), label: q.label, text: q.text, marks: q.marks, topic: q.topic, parts: q.parts, answer: q.answer,
          progress: { read: Boolean(p?.read), saved: Boolean(p?.saved), points: p?.points || "", bo: Object.fromEntries(opened.map((k) => [k, q.bo[k]])), followups: p?.followups || [], check: p?.check || null },
        };
      }),
      savedAt: now(), status: await status(user._id),
    });
  }));

  for (const [path, kind] of [["topics", "topic"], ["essays", "essay"]]) {
    router.delete(`/${path}/:id`, wrap(async (req, res) => {
      if (!isId(req.params.id)) throw httpError(400, "Invalid id.");
      await OfflineSave.deleteOne({ user: req.userId, kind, ref: req.params.id });
      res.json(await status(req.userId));
    }));
  }

  // A test taken without internet. Marked from the questions here, never from the phone's own score.
  // Sending the same one twice (a dropped connection) saves it once.
  router.post("/results", wrap(async (req, res) => {
    const b = req.body || {};
    if (!isClientId(b.clientId)) throw httpError(400, "Invalid test.");
    if (!Array.isArray(b.answers) || !b.answers.length || b.answers.length > MAX_ANSWERS) throw httpError(400, "Send the answers as a list.");
    const done = await TestResult.findOne({ userId: req.userId, submissionId: b.clientId }).select("score total").lean();
    if (done) return res.json({ resultId: String(done._id), score: done.score, total: done.total, already: true });

    const user = await student(req);
    const { topic, subject, questions } = await loadTopic(user, b.topicId);
    const byId = new Map(questions.map((q) => [String(q._id), q]));
    const seen = new Set();
    const graded = [];
    for (const a of b.answers) {
      const q = byId.get(String(a?.questionId));
      const picked = a?.selectedAnswer ?? null;
      // Removed since, or its options were edited: leave that question out rather than mark it wrong.
      if (!q || seen.has(String(q._id)) || (picked !== null && !q.options.includes(picked))) continue;
      seen.add(String(q._id));
      graded.push({
        questionId: q._id, questionText: q.questionText, options: [...q.options], correctAnswer: q.correctAnswer, explanation: q.explanation,
        selectedAnswer: picked, hasImage: Boolean(q.imageSize || q.imageContentType || q.imageName),
      });
    }
    if (!graded.length) throw httpError(400, "None of these questions are on Bambo any more.");
    const score = graded.filter((q) => q.selectedAnswer !== null && q.selectedAnswer === q.correctAnswer).length;
    const total = graded.length;
    const at = now().getTime();
    const claimed = new Date(b.takenAt).getTime();
    const takenAt = new Date(Number.isFinite(claimed) ? Math.min(at, Math.max(claimed, at - OLDEST_RESULT)) : at);
    let result;
    try {
      result = await TestResult.create({
        userId: req.userId, subjectId: subject._id, topicId: topic._id, score, total,
        timeTaken: Math.max(0, Math.min(Math.round(Number(b.timeTaken) || 0), MAX_TIME_TAKEN)),
        mode: b.mode === "retry" ? "retry" : total < questions.length ? "short" : "topic",
        study: b.study === "tutor" ? "tutor" : "blind",
        offline: true, submissionId: b.clientId, submittedAt: takenAt, createdAt: takenAt, answers: graded,
      });
    } catch (e) {
      if (e?.code !== 11000) throw e; // sent twice at the same moment
      const twin = await TestResult.findOne({ userId: req.userId, submissionId: b.clientId }).select("score total").lean();
      return res.json({ resultId: String(twin._id), score: twin.score, total: twin.total, already: true });
    }
    bumpResultsVersion();
    let unlockedBadges = [];
    try {
      unlockedBadges = await unlockBadges({ userId: req.userId, score, total, mode: result.mode });
      if (afterResult) await afterResult({ userId: req.userId, session: null, resultId: String(result._id), score, total, graded, at: takenAt });
    } catch (e) {
      console.error("After an offline result:", e); // the score itself is safe
    }
    res.status(201).json({ resultId: String(result._id), score, total, unlockedBadges });
  }));

  return router;
}

function createDefaultOfflineRouter() {
  const Payment = require("../models/Payment");
  const User = require("../models/User");
  const { adFreeUntil } = require("../utils/adFree");
  return createOfflineRouter({
    User,
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    QuestionImage: require("../models/QuestionImage"),
    QuickReview: require("../models/QuickReview"),
    TestResult: require("../models/TestResult"),
    EssayPaper: require("../models/EssayPaper"),
    EssayQuestion: require("../models/EssayQuestion"),
    EssayProgress: require("../models/EssayProgress"),
    OfflineSave: require("../models/OfflineSave"),
    adFreeUntil: (userId, at) => adFreeUntil({ Payment, userId, at, testMode: String(process.env.PAYSTACK_SECRET_KEY || "").trim().startsWith("sk_test_") }),
    unlockBadges: require("../utils/badges").unlockBadges,
    afterResult: require("../utils/challenges").createAfterResult({ User, Badge: require("../models/Badge"), Challenge: require("../models/Challenge") }),
  });
}

module.exports = { createOfflineRouter, createDefaultOfflineRouter, FREE_LIMIT };
