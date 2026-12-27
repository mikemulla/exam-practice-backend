const express = require("express");
const { canAccessSubject } = require("../utils/levelAccess");
const crypto = require("crypto");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { bumpResultsVersion } = require("../utils/resultsVersion");
const { computeMistakeBank } = require("../utils/mistakeBank");
const { computeSchedule, DAY } = require("../utils/spacedReview");

const MAX_RANDOM_QUESTIONS = 200;
const DEFAULT_DURATION_SECONDS = 300;
const TIME_GRACE_SECONDS = 120; // allowance for slow networks when capping timeTaken
const DAY_SECONDS = 24 * 60 * 60;
// Kept a week, so a test finished without internet can still be sent when the student is back online.
const SESSION_LIFETIME_MS = 7 * DAY_SECONDS * 1000;
const MAX_ANSWERS = 2000;
const MAX_MISTAKE_QUESTIONS = 100;
const RESUME_AFTER_TIMEOUT_MS = 6 * 60 * 60 * 1000; // offer to submit timed-out tests for 6 hours
const NO_COUNT_MODES = ["retry", "mistakes", "review", "challenge", "insight", "short"]; // never counts for the leaderboard
const MAX_INSIGHT_QUESTIONS = 60;
const TUTOR_DURATION_SECONDS = DAY_SECONDS; // Tutor mode has no timer: it can be picked up again for a day
const MAX_TIME_TAKEN = 86400;
const isTutor = (session) => session?.study === "tutor";

const isObjectId = (value) =>
  typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value);

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function shuffle(list, random = crypto.randomInt) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = random(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// What the browser may see before the test is graded: no answers, no explanations.
// Options were shuffled once when the test started, so a resumed test looks the same.
function publicQuestion(q) {
  return {
    _id: String(q.questionId),
    questionText: q.questionText,
    options: [...(q.options || [])],
    hasImage: Boolean(q.hasImage),
    ...(q.imageKey ? { imageKey: q.imageKey } : {}),
  };
}

function validateAnswers(session, answers) {
  if (!Array.isArray(answers) || answers.length > MAX_ANSWERS) {
    throw httpError(400, "Submit your answers as a list.");
  }
  const byId = new Map(session.questions.map((q) => [String(q.questionId), q]));
  const selected = new Map();
  for (const entry of answers) {
    const id = entry?.questionId;
    if (!isObjectId(id) || !byId.has(id)) {
      throw httpError(400, "An answer was submitted for a question that is not in this test.");
    }
    if (selected.has(id)) {
      throw httpError(400, "The same question was answered more than once.");
    }
    const answer = entry.selectedAnswer ?? null;
    if (answer !== null && (typeof answer !== "string" || !byId.get(id).options.includes(answer))) {
      throw httpError(400, "A submitted answer is not one of the question's options.");
    }
    selected.set(id, answer);
  }
  return selected;
}

// Tutor mode: answers already checked (and so revealed) stay as they were when checked.
function lockedAnswers(session) {
  const locked = new Map();
  if (!isTutor(session)) return locked;
  const checked = new Set((session.checked || []).map(String));
  for (const a of session.progress?.answers || []) {
    if (checked.has(String(a.questionId)) && a.selectedAnswer != null) locked.set(String(a.questionId), a.selectedAnswer);
  }
  return locked;
}
function applyLocks(session, selected) {
  for (const [id, answer] of lockedAnswers(session)) selected.set(id, answer);
  return selected;
}

// What Tutor mode shows once a question is checked.
function revealed(q, selectedAnswer) {
  return {
    questionId: String(q.questionId),
    selectedAnswer,
    correctAnswer: q.correctAnswer,
    explanation: q.explanation,
    isCorrect: selectedAnswer !== null && selectedAnswer === q.correctAnswer,
  };
}

function gradeSession(session, answers) {
  const selected = applyLocks(session, validateAnswers(session, answers));
  const graded = session.questions.map((q) => {
    const selectedAnswer = selected.get(String(q.questionId)) ?? null;
    return {
      questionId: q.questionId,
      questionText: q.questionText,
      options: [...(q.options || [])],
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      selectedAnswer,
      hasImage: Boolean(q.hasImage),
    };
  });
  const score = graded.filter((q) => q.selectedAnswer !== null && q.selectedAnswer === q.correctAnswer).length;
  return { graded, score, total: graded.length };
}

function reviewPayload(graded) {
  return graded.map((q) => ({
    questionId: String(q.questionId),
    correctAnswer: q.correctAnswer,
    explanation: q.explanation,
    selectedAnswer: q.selectedAnswer,
    isCorrect: q.selectedAnswer !== null && q.selectedAnswer === q.correctAnswer,
  }));
}

// The questions stored in a new test session (answers stay on the server).
// Library pictures: questions that share one get the same opaque key (never the name,
// which could give the answer away), and names whose picture was removed are skipped.
const QUESTION_FIELDS = "questionText options correctAnswer explanation imageSize imageContentType imageName";
async function sessionQuestions(chosen, { QuestionImage = null, random = crypto.randomInt } = {}) {
  const libraryNames = [...new Set(chosen.map((q) => q.imageName).filter(Boolean))];
  const libraryKeys = new Map();
  if (QuestionImage && libraryNames.length) {
    const found = await QuestionImage.find({ name: { $in: libraryNames } }).select("_id name").lean();
    for (const image of found) libraryKeys.set(image.name, String(image._id));
  }
  const ownPicture = (q) => Boolean(q.imageSize || q.imageContentType);
  return chosen.map((q) => ({
    questionId: q._id,
    questionText: q.questionText,
    options: shuffle(q.options || [], random),
    correctAnswer: q.correctAnswer,
    explanation: q.explanation,
    hasImage: ownPicture(q) || libraryKeys.has(q.imageName),
    imageKey: !ownPicture(q) && libraryKeys.has(q.imageName) ? libraryKeys.get(q.imageName) : undefined,
  }));
}

// A short topic test: questions the student has never answered come first, then the ones they last
// got wrong, then the ones they got right longest ago. `history` is newest first, and `questions`
// are already shuffled, so equal ones stay in random order.
function pickShort(questions, history, limit) {
  const last = new Map();
  for (const r of history) for (const a of r.answers || []) {
    const id = String(a.questionId);
    if (!last.has(id)) last.set(id, { right: a.selectedAnswer != null && a.selectedAnswer === a.correctAnswer, at: new Date(r.createdAt).getTime() });
  }
  const rank = (q) => { const l = last.get(String(q._id)); return !l ? 0 : l.right ? 2 : 1; };
  const at = (q) => last.get(String(q._id))?.at || 0;
  return [...questions].sort((a, b) => rank(a) - rank(b) || at(a) - at(b)).slice(0, limit);
}

function createTestRouter(deps) {
  const {
    User, Subject, Topic, Question, TestSession, TestResult, unlockBadges, QuestionImage = null,
    PqTag = null, // PQ insights: practise the past-question MCQs tagged to one topic
    // Optional: runs after a result is saved (invite rewards, challenge scores). Its return
    // value is added to the submit response. A failure here never loses the student's result.
    afterResult = null,
    now = () => new Date(),
    random = crypto.randomInt,
  } = deps;
  const router = express.Router();
  router.use(verifyUserToken);

  async function loadAnswerHistory(userId, subjectId) {
    const query = { userId, "answers.0": { $exists: true } };
    if (subjectId) query.subjectId = subjectId;
    return TestResult.find(query)
      .select("+answers subjectId topicId createdAt")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
  }
  const loadMistakeBank = async (userId, subjectId) => computeMistakeBank(await loadAnswerHistory(userId, subjectId));

  // End of "today" in the student's own time zone (tz = minutes from Date.getTimezoneOffset()).
  const endOfToday = (at, tz) => {
    const offset = Number.isFinite(tz) && Math.abs(tz) <= 840 ? tz : 0;
    const local = at.getTime() - offset * 60000;
    return Math.floor(local / DAY) * DAY + DAY + offset * 60000;
  };

  const remainingSeconds = (session, at) =>
    Math.round((new Date(session.startedAt).getTime() + session.duration * 1000 - at.getTime()) / 1000);

  // Start a test: pick the questions on the server and remember them.
  router.post("/start", async (req, res) => {
    try {
      const { subjectId, topicId, retryOf } = req.body || {};
      const requestedMode = req.body?.mode;
      const study = req.body?.study === "tutor" ? "tutor" : "blind";
      const user = await User.findById(req.userId);
      if (!user) throw httpError(404, "User not found");

      let subject;
      let topic = null;
      let retryIds = null;
      let insight = null;
      if (requestedMode === "insight") {
        // The past-question MCQs tagged to one topic, from the past-question subject that has most of them.
        const insightTopicId = req.body?.insightTopicId;
        if (!PqTag || !isObjectId(insightTopicId)) throw httpError(400, "Invalid topic");
        const main = await Topic.findById(insightTopicId);
        if (!main) throw httpError(404, "Topic not found");
        const tags = await PqTag.find({ kind: "mcq", topicId: main._id }).select("itemId sourceSubjectId").lean();
        const bySource = new Map();
        for (const t of tags) {
          const k = String(t.sourceSubjectId);
          bySource.set(k, [...(bySource.get(k) || []), String(t.itemId)]);
        }
        const best = [...bySource.entries()].sort((a, b) => b[1].length - a[1].length)[0];
        if (!best) throw httpError(404, "There are no past-question MCQs on this topic yet.");
        subject = await Subject.findById(best[0]);
        retryIds = best[1];
        insight = { topicId: String(main._id), name: main.name };
      } else if (retryOf !== undefined) {
        // Retry only the questions this student got wrong in one of their own results.
        if (!isObjectId(retryOf)) throw httpError(400, "Invalid result");
        const previous = await TestResult.findOne({ _id: retryOf, userId: req.userId }).select("+answers subjectId topicId");
        if (!previous) throw httpError(404, "That result was not found");
        if (!previous.answers?.length) throw httpError(400, "Retrying missed questions isn't available for this older test.");
        retryIds = (previous.answers || [])
          .filter((a) => a.selectedAnswer === null || a.selectedAnswer !== a.correctAnswer)
          .map((a) => String(a.questionId));
        if (retryIds.length === 0) throw httpError(400, "You got every question right in that test. Nothing to retry!");
        subject = await Subject.findById(previous.subjectId);
        if (previous.topicId) topic = await Topic.findById(previous.topicId);
      } else if (requestedMode === "review") {
        if (!isObjectId(subjectId)) throw httpError(400, "Invalid subject ID");
        subject = await Subject.findById(subjectId);
        const due = subject
          ? computeSchedule(await loadAnswerHistory(req.userId, subjectId)).filter((q) => q.dueAt <= endOfToday(now(), parseInt(req.body?.tz, 10)))
          : [];
        retryIds = due.map((q) => q.questionId);
        if (subject && retryIds.length === 0) throw httpError(400, "Nothing is due for review in this subject today. Come back tomorrow!");
      } else if (requestedMode === "mistakes") {
        if (!isObjectId(subjectId)) throw httpError(400, "Invalid subject ID");
        subject = await Subject.findById(subjectId);
        const bank = subject ? await loadMistakeBank(req.userId, subjectId) : [];
        retryIds = bank.map((q) => q.questionId);
        if (subject && retryIds.length === 0) throw httpError(400, "No mistakes to practise in this subject. Nice work!");
      } else if (topicId) {
        if (!isObjectId(topicId)) throw httpError(400, "Invalid topic ID");
        topic = await Topic.findById(topicId);
        if (!topic) throw httpError(404, "Topic not found");
        subject = await Subject.findById(topic.subjectId);
      } else {
        if (!isObjectId(subjectId)) throw httpError(400, "Invalid subject ID");
        subject = await Subject.findById(subjectId);
      }
      if (!subject) throw httpError(404, "Subject not found");
      if (!canAccessSubject(subject, user)) throw httpError(403, "You are not allowed to take this test");

      let mode = insight ? "insight" : requestedMode === "review" ? "review" : requestedMode === "mistakes" ? "mistakes" : retryIds ? "retry" : topic ? "topic" : requestedMode === "random" ? "random" : "subject";
      const query = retryIds
        ? { _id: { $in: retryIds }, subjectId: subject._id }
        : topic ? { topicId: topic._id } : { subjectId: subject._id };
      const docs = await Question.find(query)
        .select(QUESTION_FIELDS)
        .lean();
      let unique = Array.from(new Map(docs.map((q) => [String(q._id), q])).values());
      // "Try in Blind mode" after a Tutor test: the very same questions, from one of their own results.
      // If none of them exist any more, it's an ordinary new test.
      let partOfTopic = false;
      if (isObjectId(req.body?.sameAs)) {
        const before = await TestResult.findOne({ _id: req.body.sameAs, userId: req.userId }).select("+answers");
        const ids = new Set((before?.answers || []).map((a) => String(a.questionId)));
        const same = unique.filter((q) => ids.has(String(q._id)));
        if (same.length) { partOfTopic = same.length < unique.length; unique = same; }
      }
      if (unique.length === 0) throw httpError(404, "There are no questions in this test yet.");

      let chosen = shuffle(unique, random);
      if (mode === "random") {
        const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 20, 1), MAX_RANDOM_QUESTIONS);
        chosen = chosen.slice(0, limit);
      }
      if (mode === "mistakes" || mode === "review") {
        const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || 30, 1), MAX_MISTAKE_QUESTIONS);
        chosen = chosen.slice(0, limit);
      }
      // Study plan: "10 MCQs" on a topic. Only a real cut makes it a "short" test, which never counts as
      // a perfect topic on the leaderboard; a topic with 10 or fewer questions is the full topic test.
      const topicLimit = mode === "topic" ? parseInt(req.body?.limit, 10) || 0 : 0;
      if (mode === "topic" && partOfTopic) mode = "short";
      else if (topicLimit > 0 && chosen.length > topicLimit) {
        chosen = shuffle(pickShort(chosen, await loadAnswerHistory(req.userId, subject._id), topicLimit), random);
        mode = "short";
      }
      if (mode === "insight") chosen = chosen.slice(0, MAX_INSIGHT_QUESTIONS);

      const startedAt = now();
      const session = await TestSession.create({
        userId: req.userId,
        subjectId: subject._id,
        topicId: topic ? topic._id : null,
        mode,
        ...(insight ? { insight } : {}),
        study,
        duration: study === "tutor"
          ? TUTOR_DURATION_SECONDS
          : Number(subject.duration) > 0 ? Number(subject.duration) : DEFAULT_DURATION_SECONDS,
        startedAt,
        expiresAt: new Date(startedAt.getTime() + SESSION_LIFETIME_MS),
        questions: await sessionQuestions(chosen, { QuestionImage, random }),
      });

      res.status(201).json({
        sessionId: String(session._id),
        mode,
        insight,
        study,
        subjectId: String(subject._id),
        topicId: topic ? String(topic._id) : null,
        duration: session.duration,
        remaining: session.duration,
        questions: session.questions.map((q) => publicQuestion(q)),
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Start test error:", error);
      res.status(500).json({ message: "Failed to start the test" });
    }
  });

  // My latest unfinished test, if any (for "Resume" on the dashboard).
  router.get("/active", async (req, res) => {
    try {
      const at = now();
      const session = await TestSession.findOne(
        {
          userId: req.userId,
          submittedAt: null,
          startedAt: { $gte: new Date(at.getTime() - 24 * 60 * 60 * 1000) },
          // Only tests with at least one saved answer (opening a test and leaving isn't "unfinished").
          "progress.answers.0": { $exists: true },
        },
        null,
        { sort: { startedAt: -1 } },
      );
      if (!session) return res.json({ active: null });
      const remaining = remainingSeconds(session, at);
      const answered = (session.progress?.answers || []).filter((a) => a.selectedAnswer != null).length;
      const timedOutFor = -remaining * 1000;
      if (answered === 0 || (remaining <= 0 && timedOutFor > RESUME_AFTER_TIMEOUT_MS)) return res.json({ active: null });
      const [subject, topic] = await Promise.all([
        Subject.findById(session.subjectId),
        session.topicId ? Topic.findById(session.topicId) : null,
      ]);
      res.json({
        active: {
          sessionId: String(session._id),
          mode: session.mode,
          insight: session.insight?.topicId ? { topicId: String(session.insight.topicId), name: session.insight.name } : null,
          study: isTutor(session) ? "tutor" : "blind",
          subjectId: String(session.subjectId),
          topicId: session.topicId ? String(session.topicId) : null,
          subjectName: subject?.name || "",
          topicName: topic?.name || "",
          total: session.questions.length,
          answered,
          remaining: Math.max(0, remaining),
          startedAt: session.startedAt,
        },
      });
    } catch (error) {
      console.error("Active test error:", error);
      res.status(500).json({ message: "Couldn't check for an unfinished test" });
    }
  });

  // Spaced review: what's due today, and what's coming up this week.
  router.get("/review", async (req, res) => {
    try {
      const user = await User.findById(req.userId);
      if (!user) throw httpError(404, "User not found");
      const at = now();
      const tz = parseInt(req.query.tz, 10);
      const schedule = computeSchedule(await loadAnswerHistory(req.userId, null));
      const subjectIds = [...new Set(schedule.map((q) => q.subjectId))];
      const subjects = subjectIds.length ? await Subject.find({ _id: { $in: subjectIds } }).select("name courseId level").lean() : [];
      const allowed = new Map(
        subjects
          .filter((s) => canAccessSubject(s, user))
          .map((s) => [String(s._id), s.name]),
      );
      const items = schedule.filter((q) => allowed.has(q.subjectId));
      const todayEnd = endOfToday(at, Number.isFinite(tz) ? tz : 0);
      const due = items.filter((q) => q.dueAt <= todayEnd);
      const bySubject = new Map();
      for (const q of due) bySubject.set(q.subjectId, (bySubject.get(q.subjectId) || 0) + 1);
      // Next 7 days (day 0 = today, including anything overdue).
      const week = Array.from({ length: 7 }, (_, i) => ({ day: i, count: 0 }));
      for (const q of items) {
        const d = q.dueAt <= todayEnd ? 0 : Math.ceil((q.dueAt - todayEnd) / DAY);
        if (d < 7) week[d].count += 1;
      }
      res.json({
        dueToday: due.length,
        inSchedule: items.length,
        subjects: [...bySubject.entries()].map(([subjectId, count]) => ({ subjectId, name: allowed.get(subjectId), count })).sort((a, b) => b.count - a.count),
        week,
        nextDueAt: items.find((q) => q.dueAt > todayEnd)?.dueAt || null,
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Review schedule error:", error);
      res.status(500).json({ message: "Couldn't load your review" });
    }
  });

  // My mistake bank (questions whose latest attempt was wrong).
  router.get("/mistakes", async (req, res) => {
    try {
      const subjectFilter = req.query.subjectId;
      if (subjectFilter && !isObjectId(subjectFilter)) throw httpError(400, "Invalid subject ID");
      const user = await User.findById(req.userId);
      if (!user) throw httpError(404, "User not found");
      const bank = await loadMistakeBank(req.userId, subjectFilter || null);

      const subjectIds = [...new Set(bank.map((q) => q.subjectId))];
      const topicIds = [...new Set(bank.map((q) => q.topicId).filter(Boolean))];
      const [subjects, topics] = await Promise.all([
        subjectIds.length ? Subject.find({ _id: { $in: subjectIds } }).select("name courseId level").lean() : [],
        topicIds.length ? Topic.find({ _id: { $in: topicIds } }).select("name").lean() : [],
      ]);
      // Only subjects the student still has access to.
      const allowed = new Map(
        subjects
          .filter((s) => canAccessSubject(s, user))
          .map((s) => [String(s._id), s.name]),
      );
      const topicName = new Map(topics.map((t) => [String(t._id), t.name]));
      const items = bank
        .filter((q) => allowed.has(q.subjectId))
        .map((q) => ({ ...q, subjectName: allowed.get(q.subjectId), topicName: q.topicId ? topicName.get(q.topicId) || "" : "" }));
      const counts = new Map();
      for (const q of items) counts.set(q.subjectId, (counts.get(q.subjectId) || 0) + 1);
      res.json({
        total: items.length,
        subjects: [...counts.entries()].map(([subjectId, count]) => ({ subjectId, name: allowed.get(subjectId), count })).sort((a, b) => b.count - a.count),
        items,
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Mistake bank error:", error);
      res.status(500).json({ message: "Couldn't load your mistakes" });
    }
  });

  // Reopen an unfinished test exactly as it was.
  router.get("/:sessionId", async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (!isObjectId(sessionId)) throw httpError(400, "Invalid test session");
      const session = await TestSession.findOne({ _id: sessionId, userId: req.userId });
      if (!session) throw httpError(404, "This test has expired. Please start it again.");
      if (session.submittedAt) throw httpError(409, "This test has already been submitted.");
      const locked = lockedAnswers(session);
      res.json({
        sessionId: String(session._id),
        mode: session.mode,
        insight: session.insight?.topicId ? { topicId: String(session.insight.topicId), name: session.insight.name } : null,
        study: isTutor(session) ? "tutor" : "blind",
        // Tutor mode: questions already checked come back with their answer and explanation.
        revealed: session.questions.filter((q) => locked.has(String(q.questionId))).map((q) => revealed(q, locked.get(String(q.questionId)))),
        subjectId: String(session.subjectId),
        topicId: session.topicId ? String(session.topicId) : null,
        duration: session.duration,
        remaining: remainingSeconds(session, now()),
        questions: session.questions.map((q) => publicQuestion(q)),
        progress: {
          answers: (session.progress?.answers || []).map((a) => ({ questionId: String(a.questionId), selectedAnswer: a.selectedAnswer ?? null })),
          flagged: (session.progress?.flagged || []).map(String),
          index: Number(session.progress?.index || 0),
        },
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Resume test error:", error);
      res.status(500).json({ message: "Couldn't reopen the test" });
    }
  });

  // Save answers as the student goes (never marks anything).
  router.put("/:sessionId/progress", async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (!isObjectId(sessionId)) throw httpError(400, "Invalid test session");
      const session = await TestSession.findOne({ _id: sessionId, userId: req.userId });
      if (!session) throw httpError(404, "This test has expired.");
      if (session.submittedAt) throw httpError(409, "This test has already been submitted.");
      const selected = applyLocks(session, validateAnswers(session, req.body?.answers ?? []));
      const inSession = new Set(session.questions.map((q) => String(q.questionId)));
      const flagged = (Array.isArray(req.body?.flagged) ? req.body.flagged : []).filter((id) => isObjectId(id) && inSession.has(id));
      const index = Math.min(Math.max(parseInt(req.body?.index, 10) || 0, 0), Math.max(session.questions.length - 1, 0));
      await TestSession.updateOne(
        { _id: sessionId, userId: req.userId, submittedAt: null },
        {
          $set: {
            progress: {
              answers: [...selected.entries()].filter(([, v]) => v != null).map(([questionId, selectedAnswer]) => ({ questionId, selectedAnswer })),
              flagged: [...new Set(flagged)],
              index,
              savedAt: now(),
            },
          },
        },
      );
      res.json({ ok: true });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Save progress error:", error);
      res.status(500).json({ message: "Couldn't save your progress" });
    }
  });

  // Tutor mode: mark one answer now and show the explanation. Once checked, that answer is locked.
  router.post("/:sessionId/check", async (req, res) => {
    try {
      const { sessionId } = req.params;
      const questionId = String(req.body?.questionId || "");
      const answer = req.body?.selectedAnswer;
      if (!isObjectId(sessionId)) throw httpError(400, "Invalid test session");
      if (!isObjectId(questionId)) throw httpError(400, "Invalid question");
      const session = await TestSession.findOne({ _id: sessionId, userId: req.userId });
      if (!session) throw httpError(404, "This test has expired. Please start it again.");
      if (session.submittedAt) throw httpError(409, "This test has already been submitted.");
      if (!isTutor(session)) throw httpError(400, "Answers are shown at the end of this test.");
      const q = session.questions.find((x) => String(x.questionId) === questionId);
      if (!q) throw httpError(400, "That question is not in this test.");

      // Already checked: the first answer stands.
      const locked = lockedAnswers(session);
      if (locked.has(questionId)) return res.json(revealed(q, locked.get(questionId)));

      if (typeof answer !== "string" || !q.options.includes(answer)) throw httpError(400, "Pick one of the options first.");
      const answers = (session.progress?.answers || [])
        .filter((a) => String(a.questionId) !== questionId)
        .map((a) => ({ questionId: a.questionId, selectedAnswer: a.selectedAnswer }));
      answers.push({ questionId: q.questionId, selectedAnswer: answer });
      const saved = await TestSession.updateOne(
        { _id: sessionId, userId: req.userId, submittedAt: null, checked: { $ne: q.questionId } },
        { $set: { "progress.answers": answers, "progress.savedAt": now() }, $push: { checked: q.questionId } },
      );
      if (!saved?.modifiedCount && !saved?.nModified) {
        // Checked at the same moment in another tab: show what was saved.
        const latest = await TestSession.findOne({ _id: sessionId, userId: req.userId });
        const again = lockedAnswers(latest || session);
        if (again.has(questionId)) return res.json(revealed(q, again.get(questionId)));
        throw httpError(409, "This test has already been submitted.");
      }
      res.json(revealed(q, answer));
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Check answer error:", error);
      res.status(500).json({ message: "Couldn't check that answer" });
    }
  });

  // Throw away an unfinished test (no result is saved).
  router.post("/:sessionId/discard", async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (!isObjectId(sessionId)) throw httpError(400, "Invalid test session");
      await TestSession.updateOne(
        { _id: sessionId, userId: req.userId, submittedAt: null },
        { $set: { submittedAt: now(), stopped: true } },
      );
      res.json({ ok: true });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Discard test error:", error);
      res.status(500).json({ message: "Couldn't discard the test" });
    }
  });

  // Submit answers once. The server marks them; the browser's opinion of the score is never used.
  router.post("/:sessionId/submit", async (req, res) => {
    try {
      const { sessionId } = req.params;
      if (!isObjectId(sessionId)) throw httpError(400, "Invalid test session");
      const stopped = req.body?.stopped === true;

      const session = await TestSession.findOne({ _id: sessionId, userId: req.userId });
      if (!session) throw httpError(404, "This test session was not found or has expired. Please start the test again.");

      const { graded, score, total } = gradeSession(session, req.body?.answers ?? []);

      // Already submitted (double click, network retry): return the original outcome.
      if (session.submittedAt) {
        return res.json({
          alreadySubmitted: true,
          score: session.score ?? score,
          total,
          timeTaken: session.timeTaken,
          stopped: session.stopped,
          resultId: session.resultId ? String(session.resultId) : null,
          submittedAt: session.submittedAt,
          unlockedBadges: [],
          review: reviewPayload(graded),
        });
      }

      const submittedAt = now();
      // Finished without internet and sent later: the phone says how long the test really took.
      const sinceStart = Math.round((submittedAt - new Date(session.startedAt)) / 1000);
      const reported = req.body?.late === true ? Math.round(Number(req.body?.timeTaken)) : NaN;
      const elapsed = reported > 0 ? Math.min(reported, sinceStart) : sinceStart;
      const timeTaken = Math.max(0, Math.min(elapsed, isTutor(session) ? MAX_TIME_TAKEN : session.duration + TIME_GRACE_SECONDS, MAX_TIME_TAKEN));

      // Claim the session atomically so two simultaneous submits can't both save a result.
      const claimed = await TestSession.findOneAndUpdate(
        { _id: sessionId, userId: req.userId, submittedAt: null },
        { $set: { submittedAt, stopped, score, timeTaken } },
        { new: true },
      );
      if (!claimed) {
        const latest = await TestSession.findOne({ _id: sessionId, userId: req.userId });
        return res.json({
          alreadySubmitted: true,
          score: latest?.score ?? score,
          total,
          timeTaken: latest?.timeTaken ?? timeTaken,
          stopped: Boolean(latest?.stopped),
          resultId: latest?.resultId ? String(latest.resultId) : null,
          submittedAt: latest?.submittedAt || submittedAt,
          unlockedBadges: [],
          review: reviewPayload(graded),
        });
      }

      let resultId = null;
      let unlockedBadges = [];
      let previous = null;
      if (!stopped && !NO_COUNT_MODES.includes(session.mode) && typeof TestResult.findOne === "function") {
        // The student's previous attempt at the same test in the same mode (Tutor or Blind), for "+N points on your last try".
        try {
          const same = { userId: req.userId, subjectId: session.subjectId, topicId: session.topicId || null, mode: session.mode };
          const latest = (query) => TestResult.findOne(query).sort({ createdAt: -1 }).select("score total createdAt study");
          let last = await latest(same);
          if (last && (last.study === "tutor") !== isTutor(session)) {
            last = await latest({ ...same, study: isTutor(session) ? "tutor" : { $ne: "tutor" } });
          }
          if (last) previous = { score: last.score, total: last.total, at: last.createdAt };
        } catch (error) {
          console.error("Previous attempt lookup failed:", error);
        }
      }
      if (!stopped) {
        try {
          const result = await TestResult.create({
            userId: req.userId,
            subjectId: session.subjectId,
            topicId: session.topicId || null,
            score,
            total,
            timeTaken,
            mode: session.mode,
            study: isTutor(session) ? "tutor" : "blind",
            sessionId: session._id,
            submittedAt,
            answers: graded,
          });
          resultId = String(result._id);
          bumpResultsVersion();
          await TestSession.updateOne({ _id: sessionId }, { $set: { resultId: result._id } });
          unlockedBadges = await unlockBadges({ userId: req.userId, score, total, mode: session.mode });
        } catch (error) {
          // Release the claim so the student can retry saving.
          await TestSession.updateOne({ _id: sessionId, resultId: null }, { $set: { submittedAt: null } });
          throw error;
        }
      }

      let extra = {};
      if (!stopped && resultId && afterResult) {
        try {
          extra = (await afterResult({ userId: req.userId, session, resultId, score, total, graded, at: submittedAt })) || {};
        } catch (error) {
          console.error("After-result step failed:", error);
        }
      }

      res.status(stopped ? 200 : 201).json({
        ...extra,
        score,
        total,
        timeTaken,
        stopped,
        resultId,
        submittedAt,
        unlockedBadges,
        previous,
        study: isTutor(session) ? "tutor" : "blind",
        review: reviewPayload(graded),
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Submit test error:", error);
      res.status(500).json({ message: "Failed to submit the test" });
    }
  });

  return router;
}

function createDefaultTestRouter() {
  return createTestRouter({
    User: require("../models/User"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    TestSession: require("../models/TestSession"),
    TestResult: require("../models/TestResult"),
    QuestionImage: require("../models/QuestionImage"),
    PqTag: require("../models/PqTag"),
    unlockBadges: require("../utils/badges").unlockBadges,
    afterResult: require("../utils/challenges").createAfterResult({
      User: require("../models/User"),
      Badge: require("../models/Badge"),
      Challenge: require("../models/Challenge"),
      // Phone notification to the challenge's creator (only if they turned notifications on).
      notify: (userId, payload) =>
        require("../utils/pushReminders").sendToUser({ PushSubscription: require("../models/PushSubscription") }, userId, payload),
    }),
  });
}

module.exports = { createTestRouter, createDefaultTestRouter, gradeSession, sessionQuestions, publicQuestion, QUESTION_FIELDS, SESSION_LIFETIME_MS };
