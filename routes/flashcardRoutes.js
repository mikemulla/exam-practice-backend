const express = require("express");
const { verifyUserToken } = require("../middleware/authMiddleware");
const F = require("../utils/flashcards");

const MAX_CARDS = 500; // per student
const SITTING = 20; // cards in one sitting
const isObjectId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const FIELDS = "subjectId topicId questionText options correctAnswer explanation imageSize imageContentType imageName updatedAt";

// End of "today" in the student's own time zone (tz = minutes from Date.getTimezoneOffset()).
function endOfToday(at, tz) {
  const n = parseInt(tz, 10);
  const offset = Number.isFinite(n) && Math.abs(n) <= 840 ? n : 0;
  return Math.floor((at.getTime() - offset * 60000) / F.DAY) * F.DAY + F.DAY + offset * 60000;
}

// Never answers 401/403 (the site signs students out on those).
function createFlashcardRouter({
  Flashcard, FlashcardContent, Question, Subject, Topic, TestSession, TestResult,
  write = F.writeCard,
  reserve = async () => true, // false = today's writing allowance is used up; the plain card is shown
  authenticate = verifyUserToken,
  now = () => new Date(),
}) {
  const router = express.Router();
  router.use(authenticate);
  const run = (label, fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error(`Flashcards (${label}):`, error);
      res.status(500).json({ message: "Couldn't reach your cards. Please try again." });
    }
  };

  // Has this student already been shown the answer? Returns the option they picked ("" if skipped), or null.
  async function shownAnswer(userId, questionId, sessionId) {
    if (isObjectId(sessionId)) {
      const s = await TestSession.findOne({ _id: sessionId, userId }).lean();
      const inTest = (s?.questions || []).some((q) => String(q.questionId) === questionId);
      const checked = s?.study === "tutor" && (s.checked || []).some((id) => String(id) === questionId);
      // A test stopped early saves no result, but its answers were shown. A discarded one never showed any.
      if (inTest && (checked || (s.submittedAt && !s.resultId && s.stopped && s.score != null))) {
        return (s.progress?.answers || []).find((a) => String(a.questionId) === questionId)?.selectedAnswer || "";
      }
    }
    const r = await TestResult.findOne({ userId, "answers.questionId": questionId }).select("+answers").sort({ createdAt: -1 }).lean();
    const a = (r?.answers || []).find((x) => String(x.questionId) === questionId);
    return a ? a.selectedAnswer || "" : null;
  }

  // Write a card once for everyone. Runs in the background: nobody waits for it.
  async function prepare(q, pick = "") {
    const id = F.contentId(q, pick);
    const at = now();
    try {
      const claimed = await FlashcardContent.findOneAndUpdate(
        { _id: id, status: "writing", tries: { $lt: F.MAX_TRIES }, $or: [{ triedAt: null }, { triedAt: { $lt: new Date(at.getTime() - F.RETRY_AFTER_MS) } }] },
        { $set: { triedAt: at }, $inc: { tries: 1 }, $setOnInsert: { questionId: q._id, kind: pick ? "trap" : "peel" } },
        { upsert: true, new: true, setDefaultsOnInsert: false },
      );
      if (!claimed) return;
    } catch (error) {
      if (error.code === 11000) return; // already written, or someone else is writing it
      throw error;
    }
    if (!(await reserve())) {
      await FlashcardContent.updateOne({ _id: id }, { $inc: { tries: -1 } });
      return;
    }
    const data = await write({ question: q, pick });
    // The first check failing may be bad luck, so it can be tried again; "none" is final.
    const doc = data ? { status: "ready", data } : pick ? { status: "none" } : null;
    if (doc) await FlashcardContent.updateOne({ _id: id }, { $set: doc });
  }
  const jobs = new Set();
  function prepareSoon(q, pick) {
    const list = [""].concat(F.canTrap(q, pick) ? [pick] : []);
    for (const p of list) {
      const job = prepare(q, p).catch((e) => console.error("Flashcard not written:", e.message)).finally(() => jobs.delete(job));
      jobs.add(job);
    }
  }
  router.settled = () => Promise.all([...jobs]); // for tests

  // Saved questions with their cards. Cards whose question was deleted are cleaned up on the way.
  async function load(cards, userId) {
    if (!cards.length) return [];
    const questions = new Map((await Question.find({ _id: { $in: cards.map((c) => c.questionId) } }).select(FIELDS).lean()).map((q) => [String(q._id), q]));
    const gone = cards.filter((c) => !questions.has(String(c.questionId)));
    if (gone.length) await Flashcard.deleteMany({ userId, questionId: { $in: gone.map((c) => c.questionId) } });
    return cards.filter((c) => questions.has(String(c.questionId))).map((card) => ({ card, q: questions.get(String(card.questionId)) }));
  }
  async function names(rows) {
    const ids = (k) => [...new Set(rows.map((r) => String(r.q[k] || "")).filter(Boolean))];
    const [s, t] = await Promise.all([
      Subject.find({ _id: { $in: ids("subjectId") } }).select("name").lean(),
      Topic.find({ _id: { $in: ids("topicId") } }).select("name").lean(),
    ]);
    const map = new Map([...s, ...t].map((x) => [String(x._id), x.name]));
    return (q) => ({ subject: map.get(String(q.subjectId)) || "", topic: map.get(String(q.topicId)) || "" });
  }

  // Everything saved, soonest first (for the My cards page).
  router.get("/", run("list", async (req, res) => {
    const end = endOfToday(now(), req.query.tz);
    const cards = await Flashcard.find({ userId: req.userId }).sort({ dueAt: 1 }).lean();
    if (req.query.brief) {
      return res.json({ total: cards.length, due: cards.filter((c) => new Date(c.dueAt).getTime() <= end).length });
    }
    const rows = await load(cards, req.userId);
    const nameOf = await names(rows);
    res.json({
      total: rows.length,
      due: rows.filter(({ card }) => new Date(card.dueAt).getTime() <= end).length,
      sitting: SITTING,
      nextDueAt: rows.find(({ card }) => new Date(card.dueAt).getTime() > end)?.card.dueAt || null,
      cards: rows.map(({ card, q }) => ({
        questionId: String(card.questionId), front: F.clean(q.questionText).slice(0, 180), dueAt: card.dueAt,
        dueNow: new Date(card.dueAt).getTime() <= end, missed: Boolean(card.pick), ...nameOf(q),
      })),
    });
  }));

  // Which questions are already saved (so the button in a test shows "Saved").
  router.get("/ids", run("ids", async (req, res) => {
    const cards = await Flashcard.find({ userId: req.userId }).select("questionId").lean();
    res.json({ ids: cards.map((c) => String(c.questionId)) });
  }));

  // The cards for one sitting: what's due today, or everything ("all") for a look ahead of time.
  router.get("/sitting", run("sitting", async (req, res) => {
    const end = endOfToday(now(), req.query.tz);
    const query = { userId: req.userId, ...(req.query.which === "all" ? {} : { dueAt: { $lte: new Date(end) } }) };
    const rows = await load(await Flashcard.find(query).sort({ dueAt: 1 }).limit(SITTING).lean(), req.userId);
    const nameOf = await names(rows);
    const wanted = rows.flatMap(({ card, q }) => [F.contentId(q), ...(F.canTrap(q, card.pick) ? [F.contentId(q, card.pick)] : [])]);
    const written = new Map((await FlashcardContent.find({ _id: { $in: wanted } }).lean()).map((d) => [d._id, d]));
    const cards = rows.map(({ card, q }) => {
      const peel = written.get(F.contentId(q));
      const trap = F.canTrap(q, card.pick) ? written.get(F.contentId(q, card.pick)) : null;
      if (peel?.status !== "ready" || (F.canTrap(q, card.pick) && !["ready", "none"].includes(trap?.status))) prepareSoon(q, card.pick);
      const at = Math.min(card.step, F.GAPS_DAYS.length - 1);
      const early = new Date(card.dueAt).getTime() > end;
      return {
        questionId: String(card.questionId), ...nameOf(q),
        question: { text: q.questionText, options: q.options, answer: q.correctAnswer, explanation: q.explanation, pick: card.pick || "", hasImage: Boolean(q.imageSize || q.imageContentType || q.imageName) },
        // Every card starts with the tape. A question they got wrong then takes turns with the trap.
        show: trap?.status === "ready" && card.reviews % 2 === 1 ? "trap" : "peel",
        peel: peel?.status === "ready" ? peel.data : F.simplePeel(q),
        trap: trap?.status === "ready" ? trap.data : null,
        gotDays: early ? null : F.GAPS_DAYS[Math.min(at + 1, F.GAPS_DAYS.length - 1)],
      };
    });
    res.json({ cards });
  }));

  // Save one question. Only after its answer was shown, so a card can't be used to peek during a test.
  router.post("/", run("save", async (req, res) => {
    const { questionId, sessionId } = req.body || {};
    if (!isObjectId(questionId)) throw httpError(400, "Invalid question");
    if (await Flashcard.findOne({ userId: req.userId, questionId }).lean()) return res.json({ saved: true, already: true });
    const picked = await shownAnswer(req.userId, questionId, sessionId);
    if (picked === null) throw httpError(409, "Answer this question first, then save it as a card.");
    const q = await Question.findById(questionId).select(FIELDS).lean();
    if (!q) throw httpError(404, "This question is no longer on Bambo.");
    if ((await Flashcard.countDocuments({ userId: req.userId })) >= MAX_CARDS) {
      throw httpError(409, `You have ${MAX_CARDS} cards, which is the most Bambo can hold. Remove some on My cards first.`);
    }
    const pick = picked && picked !== q.correctAnswer ? picked : "";
    try {
      await Flashcard.create({ userId: req.userId, questionId, pick, dueAt: new Date(now().getTime() + F.GAPS_DAYS[0] * F.DAY) });
    } catch (error) {
      if (error.code !== 11000) throw error; // tapped twice
    }
    res.status(201).json({ saved: true });
    prepareSoon(q, pick);
  }));

  // "Again tomorrow" or "Got it". Looking ahead of time never moves a card further away.
  router.post("/:questionId/review", run("review", async (req, res) => {
    const { questionId } = req.params;
    const { result, tz } = req.body || {};
    if (!isObjectId(questionId) || !["again", "got"].includes(result)) throw httpError(400, "Invalid card");
    const card = await Flashcard.findOne({ userId: req.userId, questionId }).lean();
    if (!card) throw httpError(404, "That card was removed.");
    const at = now();
    const early = new Date(card.dueAt).getTime() > endOfToday(at, tz);
    if (result === "got" && early) return res.json({ dueAt: card.dueAt });
    const step = result === "got" ? Math.min(card.step + 1, F.GAPS_DAYS.length - 1) : 0;
    const dueAt = new Date(at.getTime() + F.GAPS_DAYS[step] * F.DAY);
    // The old due date is part of the match, so a double tap counts once.
    await Flashcard.updateOne({ userId: req.userId, questionId, dueAt: card.dueAt }, { $set: { step, dueAt }, $inc: { reviews: 1 } });
    res.json({ dueAt });
  }));

  router.delete("/:questionId", run("remove", async (req, res) => {
    if (!isObjectId(req.params.questionId)) throw httpError(400, "Invalid card");
    await Flashcard.deleteMany({ userId: req.userId, questionId: req.params.questionId });
    res.json({ removed: true });
  }));

  return router;
}

// At most this many cards are written a day for the whole site (FLASHCARD_DAILY_LIMIT on Render changes it; 0 stops it).
function dailyLimit() {
  const raw = process.env.FLASHCARD_DAILY_LIMIT;
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isInteger(n) && n >= 0 ? Math.min(n, 5000) : 400;
}
function createDefaultFlashcardRouter() {
  const TutorQuota = require("../models/TutorQuota");
  const { take } = require("../utils/tutorQuota");
  return createFlashcardRouter({
    Flashcard: require("../models/Flashcard"),
    FlashcardContent: require("../models/FlashcardContent"),
    Question: require("../models/Question"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    TestSession: require("../models/TestSession"),
    TestResult: require("../models/TestResult"),
    reserve: async () => {
      const at = new Date();
      const max = dailyLimit();
      if (!process.env.GEMINI_API_KEY || max === 0) return false;
      return (await take(TutorQuota, `cards-minute:${Math.floor(at.getTime() / 60000)}`, 15, at))
        && take(TutorQuota, `cards-day:${at.toISOString().slice(0, 10)}`, max, at);
    },
  });
}

module.exports = { createFlashcardRouter, createDefaultFlashcardRouter, endOfToday };
