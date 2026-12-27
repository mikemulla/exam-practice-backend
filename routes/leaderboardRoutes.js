const express = require("express");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { getResultsVersion } = require("../utils/resultsVersion");

// Rules for what counts as a "perfect" on the leaderboard.
const MIN_QUESTIONS = 5; // tests shorter than this never count
const MIN_RANDOM_QUESTIONS = 20; // random tests must be at least this long
const TOP_ROWS = 50; // rows shown to everyone
const CACHE_MS = 60 * 1000;

function periodStart(period, now) {
  if (period === "month") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }
  return null; // all time
}

// One key per thing that can be "perfected". Retakes of the same key don't add.
function perfectKey(result) {
  const total = Number(result.total);
  // Only tests the server marked: new test sessions, or older results saved with their answers
  // (those were re-marked on the server too). Older phone-scored results can't be trusted.
  if (!result.sessionId && !result.legacyVerified) return null;
  if (result.offline) return null; // taken without internet: the answers were on the phone
  if (result.study === "tutor") return null; // Tutor mode is practice: answers are shown as you go
  if (!(total >= MIN_QUESTIONS) || Number(result.score) !== total) return null;

  const created = new Date(result.createdAt || result.submittedAt || 0);
  if (result.mode === "topic" && result.topicId) return `t:${result.topicId}`;
  if (result.mode === "subject") return `s:${result.subjectId}`;
  if (result.mode === "random") {
    if (total < MIN_RANDOM_QUESTIONS) return null;
    return `r:${result.subjectId}:${created.toISOString().slice(0, 10)}`;
  }
  return null;
}

// Why one of my perfect results did or didn't count, in plain words.
function explainPerfect(result, countedKeys, since, classSubjects = null) {
  const total = Number(result.total);
  const at = new Date(result.createdAt || result.submittedAt || 0);
  const base = { at, total, mode: result.mode };
  // The board only counts the class's own subjects, so revision of another year never counts.
  if (classSubjects && result.subjectId && !classSubjects.has(String(result.subjectId)))
    return { ...base, counted: false, reason: "That test was from another level. Only your own class's subjects count towards the leaderboard." };
  if (since && at < since) return { ...base, counted: false, reason: "It was before this month. Switch to All time to see it." };
  if (result.offline)
    return { ...base, counted: false, reason: "You took it without internet. Offline tests count towards your scores and Review, but not the leaderboard." };
  if (result.study === "tutor")
    return { ...base, counted: false, reason: "It was a Tutor mode test. Tutor mode is for practice, so it doesn't count towards the leaderboard. Take the test in Blind mode to count." };
  if (["retry", "mistakes", "review"].includes(result.mode))
    return { ...base, counted: false, reason: "Practising missed questions doesn't count towards the leaderboard." };
  if (result.mode === "short")
    return { ...base, counted: false, reason: "It was a short 10-question test from your study plan. Take the full topic test to count." };
  if (!result.sessionId && !result.legacyVerified)
    return { ...base, counted: false, reason: "It was taken before the update and scored on the phone, so it can't be checked." };
  if (total < MIN_QUESTIONS) return { ...base, counted: false, reason: `Tests need at least ${MIN_QUESTIONS} questions to count.` };
  if (result.mode === "random" && total < MIN_RANDOM_QUESTIONS)
    return { ...base, counted: false, reason: `Random tests need at least ${MIN_RANDOM_QUESTIONS} questions to count.` };
  const key = perfectKey(result);
  if (!key) return { ...base, counted: false, reason: "This kind of test doesn't count towards the leaderboard." };
  const first = countedKeys.get(key);
  if (first !== undefined && first < at.getTime())
    return {
      ...base,
      counted: false,
      reason: result.mode === "random"
        ? "You already have a perfect random test in this subject today. It counts once per day."
        : "You already had a perfect score on this test. Each topic counts once.",
    };
  return { ...base, counted: true, reason: null };
}

// Returns ranking rows sorted best first: [{ userId, perfects, reachedAt }]
function rankResults(results) {
  const byUser = new Map();

  for (const result of results) {
    const key = perfectKey(result);
    if (!key) continue;
    const userId = String(result.userId);
    const at = new Date(result.createdAt || result.submittedAt || 0).getTime();
    if (!byUser.has(userId)) byUser.set(userId, new Map());
    const keys = byUser.get(userId);
    if (!keys.has(key) || at < keys.get(key)) keys.set(key, at);
  }

  const rows = [...byUser.entries()].map(([userId, keys]) => ({
    userId,
    perfects: keys.size,
    // When the student reached their current count; earlier wins ties.
    reachedAt: Math.max(...keys.values()),
  }));

  rows.sort(
    (a, b) =>
      b.perfects - a.perfects ||
      a.reachedAt - b.reachedAt ||
      a.userId.localeCompare(b.userId),
  );
  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}

/**
 * Rank one class (course + level). Only perfect scores on that level's own subjects count,
 * so revising earlier years or carrying results over after moving up a class doesn't help.
 * Returns { rows: [{ userId, perfects, reachedAt, rank }], classSize, results, subjectIds }.
 * subjectIds is the set of subjects that count (null when no Subject model was given).
 */
async function buildBoard({ User, TestResult, Subject, courseId, level, period, now }) {
  const classmates = await User.find({ courseId, level }).select("_id").lean();
  const ids = classmates.map((u) => u._id);
  const since = periodStart(period, now);
  const base = {
    userId: { $in: ids },
    total: { $gte: MIN_QUESTIONS },
    offline: { $ne: true },
    $expr: { $eq: ["$score", "$total"] },
  };
  if (since) base.createdAt = { $gte: since };
  let subjectIds = null;
  if (Subject) {
    const subjects = await Subject.find({ courseId, level }).select("_id").lean();
    base.subjectId = { $in: subjects.map((x) => x._id) };
    subjectIds = new Set(subjects.map((x) => String(x._id)));
  }
  const fields = "userId subjectId topicId mode study offline score total sessionId createdAt submittedAt";
  const [sessionResults, legacyResults] = await Promise.all([
    TestResult.find({ ...base, sessionId: { $ne: null } }).select(fields).lean(),
    TestResult.find({ ...base, sessionId: null, "answers.0": { $exists: true } }).select(fields).lean(),
  ]);
  const results = [...sessionResults, ...legacyResults.map((r) => ({ ...r, legacyVerified: true }))];
  return { rows: rankResults(results), classSize: ids.length, results, subjectIds };
}

function createLeaderboardRouter({ User, Course, TestResult, Subject = null, now = () => new Date() }) {
  const router = express.Router();
  const cache = new Map();

  router.use(verifyUserToken);

  router.get("/me", async (req, res) => {
    try {
      const period = req.query.period === "month" ? "month" : "all";
      const me = await User.findById(req.userId);
      if (!me) return res.status(404).json({ message: "User not found" });

      const courseId = String(me.courseId);
      const level = me.level;
      const cacheKey = `${courseId}:${level}:${period}`;
      const current = now();
      let cached = cache.get(cacheKey);

      if (!cached || current.getTime() - cached.at > CACHE_MS || cached.version !== getResultsVersion()) {
        const board = await buildBoard({ User, TestResult, Subject, courseId: me.courseId, level, period, now: current });
        cached = { at: current.getTime(), version: getResultsVersion(), ...board };
        cache.set(cacheKey, cached);
      }

      const myId = String(req.userId);
      const myRow = cached.rows.find((row) => row.userId === myId) || null;

      // Privacy: no names or ids for anyone; only position and count.
      const toPublic = (row) => ({ rank: row.rank, perfects: row.perfects, isMe: row.userId === myId });
      const rows = cached.rows.slice(0, TOP_ROWS).map(toPublic);
      if (myRow && myRow.rank > TOP_ROWS) rows.push(toPublic(myRow));

      // My most recent perfect score (any test), and whether it counted.
      let lastPerfect = null;
      try {
        const latest = await TestResult.findOne({ userId: req.userId, total: { $gte: 1 }, $expr: { $eq: ["$score", "$total"] } })
          .sort({ createdAt: -1 })
          .select("+answers userId subjectId topicId mode study offline score total sessionId createdAt submittedAt")
          .lean();
        if (latest) {
          const myKeys = new Map();
          for (const r of cached.results.filter((x) => String(x.userId) === myId)) {
            const key = perfectKey(r);
            const t = new Date(r.createdAt || r.submittedAt || 0).getTime();
            if (key && (!myKeys.has(key) || t < myKeys.get(key))) myKeys.set(key, t);
          }
          const legacyVerified = !latest.sessionId && Array.isArray(latest.answers) && latest.answers.length > 0;
          const { answers: _answers, ...rest } = latest;
          lastPerfect = explainPerfect({ ...rest, legacyVerified }, myKeys, periodStart(period, current), cached.subjectIds);
        }
      } catch (error) {
        console.error("Leaderboard explanation failed:", error);
      }

      let courseName = null;
      if (Course) {
        const course = await Course.findById(me.courseId);
        courseName = course?.name || null;
      }

      return res.json({
        period,
        course: courseName,
        level,
        classSize: cached.classSize,
        rankedCount: cached.rows.length,
        me: { rank: myRow ? myRow.rank : null, perfects: myRow ? myRow.perfects : 0, lastPerfect },
        rows,
        rules: {
          minQuestions: MIN_QUESTIONS,
          minRandomQuestions: MIN_RANDOM_QUESTIONS,
        },
      });
    } catch (error) {
      console.error("Leaderboard error:", error);
      return res.status(500).json({ message: "Couldn't load the leaderboard" });
    }
  });

  return router;
}

function createDefaultLeaderboardRouter() {
  return createLeaderboardRouter({
    User: require("../models/User"),
    Course: require("../models/Course"),
    TestResult: require("../models/TestResult"),
    Subject: require("../models/Subject"),
  });
}

module.exports = { createLeaderboardRouter, createDefaultLeaderboardRouter, rankResults, perfectKey, explainPerfect, buildBoard };
