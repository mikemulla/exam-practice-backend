const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { canAccessSubject } = require("../utils/levelAccess");
const { sessionQuestions, publicQuestion, QUESTION_FIELDS, SESSION_LIFETIME_MS } = require("./testRoutes");
const {
  CHALLENGE_HOURS, MAX_ATTEMPTS, MAX_QUESTIONS, CHALLENGE_MODES, makeChallengeCode, cleanChallengeCode, gridFor,
} = require("../utils/challenges");
const { INVITE_BONUS, firstName, initials, ensureInviteCode } = require("../utils/invites");

const HOUR = 60 * 60 * 1000;
const isObjectId = (value) => typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value);

// Never 401/403 for "you can't do this": the app signs the student out on those codes.
function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, extra });
}

// The challenge page works without an account, so the login is optional there.
function optionalUserId(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.slice(7).trim(), process.env.JWT_SECRET);
    return decoded.role === "user" && decoded.userId ? String(decoded.userId) : null;
  } catch {
    return null;
  }
}

function createChallengeRouter({
  User, Subject, Topic, Question, TestSession, TestResult, Challenge, QuestionImage = null,
  now = () => new Date(), random = crypto.randomInt, authenticate = verifyUserToken,
}) {
  const router = express.Router();
  const same = (a, b) => String(a) === String(b);
  const expired = (c) => new Date(c.expiresAt).getTime() <= now().getTime();
  const tookIt = (c, userId) => (c.attempts || []).some((a) => same(a.userId, userId));

  async function load(raw) {
    const code = cleanChallengeCode(raw);
    const challenge = code ? await Challenge.findOne({ code }) : null;
    if (!challenge) throw httpError(404, "This challenge link isn't valid. Ask your classmate to send it again.");
    return challenge;
  }

  // What anyone with the link may see. The creator's score is not here.
  const summary = (c) => ({
    code: c.code,
    path: `/c/${c.code}`,
    creator: { name: firstName(c.creatorName), initials: initials(c.creatorName) },
    subjectName: c.subjectName || "",
    topicName: c.topicName || "",
    level: c.level || null,
    total: c.total || (c.questionIds || []).length,
    minutes: Math.max(1, Math.round(Number(c.duration || 300) / 60)),
    expiresAt: c.expiresAt,
    expired: expired(c),
    takers: (c.attempts || []).length,
    recent: (c.attempts || []).slice(-3).map((a) => initials(a.name)), // for the little avatar stack
  });

  const send = (res, error, fallback) => {
    if (error.status) return res.status(error.status).json({ message: error.message, ...error.extra });
    console.error(fallback, error);
    res.status(500).json({ message: fallback });
  };

  // Send one of my finished tests as a challenge (the same result always gives the same link).
  router.post("/", authenticate, async (req, res) => {
    try {
      const { resultId } = req.body || {};
      if (!isObjectId(resultId)) throw httpError(400, "Choose a finished test to send.");
      const existing = await Challenge.findOne({ resultId, creatorId: req.userId });
      if (existing) {
        if (expired(existing)) {
          existing.expiresAt = new Date(now().getTime() + CHALLENGE_HOURS * HOUR);
          await existing.save();
        }
        return res.json(summary(existing));
      }
      const result = await TestResult.findOne({ _id: resultId, userId: req.userId })
        .select("+answers subjectId topicId mode study score total sessionId");
      if (!result) throw httpError(404, "That result was not found.");
      if (result.study === "tutor") throw httpError(400, "Challenges use Blind mode, so a Tutor mode score can't be sent. Take the test in Blind mode, then challenge a classmate.");
      if (!CHALLENGE_MODES.includes(result.mode)) throw httpError(400, "Only topic, subject and random tests can be sent as a challenge.");
      if (!result.answers?.length) throw httpError(400, "This older test can't be sent as a challenge. Take a new test first.");
      if (result.answers.length > MAX_QUESTIONS) throw httpError(400, `Challenges work with tests of up to ${MAX_QUESTIONS} questions.`);

      const [user, subject, topic, session] = await Promise.all([
        User.findById(req.userId).select("fullName inviteCode"),
        Subject.findById(result.subjectId).select("name level duration"),
        result.topicId ? Topic.findById(result.topicId).select("name") : null,
        result.sessionId ? TestSession.findById(result.sessionId).select("duration") : null,
      ]);
      if (!user) throw httpError(404, "User not found");
      const inviteCode = await ensureInviteCode(User, user._id, user.fullName, user.inviteCode).catch(() => null);
      const questionIds = result.answers.map((a) => a.questionId);
      const duration = [session?.duration, subject?.duration].map(Number).find((n) => n > 0) || 300;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          const challenge = await Challenge.create({
            code: makeChallengeCode(random, attempt < 4 ? 5 : 6),
            creatorId: user._id,
            creatorName: user.fullName,
            inviteCode,
            resultId: result._id,
            subjectId: result.subjectId,
            topicId: result.topicId || null,
            subjectName: subject?.name || "",
            topicName: topic?.name || "",
            level: subject?.level || null,
            questionIds,
            duration,
            score: result.score,
            total: result.total,
            grid: gridFor(questionIds, result.answers),
            expiresAt: new Date(now().getTime() + CHALLENGE_HOURS * HOUR),
          });
          return res.status(201).json(summary(challenge));
        } catch (error) {
          if (error.code !== 11000) throw error;
          // The same test was sent twice at once: return the challenge that was saved.
          const raced = await Challenge.findOne({ resultId: result._id, creatorId: req.userId });
          if (raced) return res.json(summary(raced));
        }
      }
      throw new Error("Couldn't find a free challenge code");
    } catch (error) {
      send(res, error, "Couldn't create the challenge");
    }
  });

  // Public preview for the challenge page.
  router.get("/:code", async (req, res) => {
    try {
      const challenge = await load(req.params.code);
      const body = { ...summary(challenge), inviteCode: challenge.inviteCode || null, reward: INVITE_BONUS };
      const viewerId = optionalUserId(req);
      if (viewerId) {
        const [user, subject] = await Promise.all([
          User.findById(viewerId).select("courseId level"),
          Subject.findById(challenge.subjectId).select("courseId level"),
        ]);
        body.viewer = {
          isCreator: same(challenge.creatorId, viewerId),
          taken: tookIt(challenge, viewerId),
          canTake: Boolean(user && subject && canAccessSubject(subject, user)),
        };
      }
      res.json(body);
    } catch (error) {
      send(res, error, "Couldn't open the challenge");
    }
  });

  // Answer the challenge: the same questions in the same order, with the same time.
  router.post("/:code/start", authenticate, async (req, res) => {
    try {
      const challenge = await load(req.params.code);
      if (same(challenge.creatorId, req.userId)) throw httpError(409, "This is your own challenge. Send the link to a classmate.", { reason: "own" });
      if (tookIt(challenge, req.userId)) throw httpError(409, "You've already taken this challenge.", { reason: "taken" });
      const who = firstName(challenge.creatorName);
      const at = now();
      const base = {
        mode: "challenge",
        subjectId: String(challenge.subjectId),
        topicId: challenge.topicId ? String(challenge.topicId) : null,
        challenge: { code: challenge.code, creatorName: who, subjectName: challenge.subjectName, topicName: challenge.topicName, level: challenge.level },
      };

      // Carry on with an unfinished attempt instead of starting again.
      const open = await TestSession.findOne({ userId: req.userId, challengeId: challenge._id, submittedAt: null }, null, { sort: { startedAt: -1 } });
      if (open) {
        return res.json({
          ...base,
          sessionId: String(open._id),
          duration: open.duration,
          remaining: Math.round((new Date(open.startedAt).getTime() + open.duration * 1000 - at.getTime()) / 1000),
          questions: open.questions.map((q) => publicQuestion(q)),
          progress: {
            answers: (open.progress?.answers || []).map((a) => ({ questionId: String(a.questionId), selectedAnswer: a.selectedAnswer ?? null })),
            flagged: (open.progress?.flagged || []).map(String),
            index: Number(open.progress?.index || 0),
          },
        });
      }

      if (expired(challenge)) throw httpError(410, `This challenge has closed. Ask ${who} to send you a new one.`, { reason: "expired" });
      if ((challenge.attempts || []).length >= MAX_ATTEMPTS) throw httpError(409, "This challenge is full. Ask for a new link.", { reason: "full" });
      const [user, subject] = await Promise.all([
        User.findById(req.userId).select("courseId level"),
        Subject.findById(challenge.subjectId).select("courseId level"),
      ]);
      if (!user) throw httpError(404, "User not found");
      if (!subject) throw httpError(404, "The subject in this challenge has been removed.");
      if (!canAccessSubject(subject, user)) {
        throw httpError(409, `This challenge is for ${challenge.level ? `${challenge.level}L ` : ""}${challenge.subjectName || "another class"}. You can take challenges from your own course and level, or earlier years.`, { reason: "other_class" });
      }

      const docs = await Question.find({ _id: { $in: challenge.questionIds } }).select(QUESTION_FIELDS).lean();
      const byId = new Map(docs.map((q) => [String(q._id), q]));
      const ordered = challenge.questionIds.map((id) => byId.get(String(id))).filter(Boolean);
      if (!ordered.length) throw httpError(404, "The questions in this challenge are no longer available.");

      const session = await TestSession.create({
        userId: req.userId,
        subjectId: challenge.subjectId,
        topicId: challenge.topicId || null,
        mode: "challenge",
        challengeId: challenge._id,
        duration: challenge.duration || 300,
        startedAt: at,
        expiresAt: new Date(at.getTime() + SESSION_LIFETIME_MS),
        questions: await sessionQuestions(ordered, { QuestionImage, random }),
      });
      res.status(201).json({
        ...base,
        sessionId: String(session._id),
        duration: session.duration,
        remaining: session.duration,
        questions: session.questions.map((q) => publicQuestion(q)),
      });
    } catch (error) {
      send(res, error, "Couldn't start the challenge");
    }
  });

  // Head-to-head: for the creator and for anyone who has taken it.
  router.get("/:code/result", authenticate, async (req, res) => {
    try {
      const challenge = await load(req.params.code);
      const isCreator = same(challenge.creatorId, req.userId);
      const mine = (challenge.attempts || []).find((a) => same(a.userId, req.userId));
      if (!isCreator && !mine) throw httpError(409, "Take the challenge first to see the scores.", { reason: "not_taken" });
      const creator = {
        name: firstName(challenge.creatorName),
        initials: initials(challenge.creatorName),
        score: challenge.score,
        total: challenge.total,
        grid: challenge.grid || "",
        isCreator: true,
        isYou: isCreator,
      };
      const takers = (challenge.attempts || []).map((a) => ({
        name: a.name,
        initials: initials(a.name),
        score: a.score,
        total: a.total,
        grid: a.grid || "",
        at: a.at,
        isCreator: false,
        isYou: same(a.userId, req.userId),
      }));
      const share = (p) => Number(p.score || 0) / (Number(p.total) || 1);
      // Best score first; on a tie the creator, then whoever finished first.
      const people = [creator, ...takers].sort((a, b) =>
        share(b) - share(a) || Number(b.isCreator) - Number(a.isCreator) || new Date(a.at || 0) - new Date(b.at || 0));
      res.json({
        ...summary(challenge),
        subjectId: String(challenge.subjectId),
        topicId: challenge.topicId ? String(challenge.topicId) : null,
        isCreator,
        creator,
        you: isCreator
          ? { ...creator, resultId: String(challenge.resultId) }
          : { ...takers.find((t) => t.isYou), resultId: mine?.resultId ? String(mine.resultId) : null },
        people,
      });
    } catch (error) {
      send(res, error, "Couldn't load the challenge result");
    }
  });

  return router;
}

function createDefaultChallengeRouter() {
  return createChallengeRouter({
    User: require("../models/User"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    TestSession: require("../models/TestSession"),
    TestResult: require("../models/TestResult"),
    Challenge: require("../models/Challenge"),
    QuestionImage: require("../models/QuestionImage"),
  });
}

module.exports = { createChallengeRouter, createDefaultChallengeRouter };
