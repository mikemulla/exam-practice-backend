const express = require("express");
const mongoose = require("mongoose");
const TestResult = require("../models/TestResult");
const UsmleTest = require("../models/UsmleTest");
const UsmleQuestion = require("../models/UsmleQuestion");
const TutorConversation = require("../models/TutorConversation");
const User = require("../models/User");
const { verifyUserToken } = require("../middleware/authMiddleware");
const { problem, sourceFor, initialTurn, publicConversation, generateTutorTurn } = require("../utils/tutor");
const { reserveTutorQuota } = require("../utils/tutorQuota");

function createTutorRouter({ Result = TestResult, Conversation = TutorConversation,
  authenticate = verifyUserToken, generate = generateTutorTurn, reserve = (userId) => reserveTutorQuota(userId, new Date(), undefined, User) } = {}) {
  const router = express.Router();
  router.use(authenticate);
  async function context(req) {
    const { resultId, questionId } = req.params;
    if (![resultId, questionId].every(id => typeof id === "string" && mongoose.isValidObjectId(id))) throw problem(400, "Invalid review link.");
    const result = await Result.findOne({ _id: resultId, userId: req.userId }).select("+answers");
    // Old score-only results and client-supplied context cannot unlock tutoring.
    if (!result?.submittedAt || !result.answers?.length) throw problem(404, "Submit a new test before opening its tutor.");
    const question = result.answers.find(q => String(q.questionId) === questionId);
    if (!question) throw problem(404, "This question is not part of that submitted test.");
    if (question.selectedAnswer === question.correctAnswer) throw problem(409, "Choose a missed question to work through a mistake.");
    return { question, source: sourceFor(question), key: { userId: req.userId, resultId, questionId } };
  }
  const path = "/:resultId/questions/:questionId/tutor";
  router.post(path, async (req, res) => {
    try {
      const { question, source, key } = await context(req);
      let conversation;
      try {
        conversation = await Conversation.findOneAndUpdate(key, { $setOnInsert: { ...key, turns: [initialTurn(question)] } }, { upsert: true, new: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
        conversation = await Conversation.findOne(key);
      }
      res.json(publicConversation(conversation, source));
    } catch (error) { respond(error, res); }
  });
  router.post(path + "/messages", async (req, res) => {
    let locked;
    try {
      const { question, source, key } = await context(req);
      const { requestId, version, message, answer } = req.body;
      if (typeof requestId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId) ||
          !Number.isInteger(version) || version < 0 ||
          (answer === undefined && (typeof message !== "string" || !message.trim() || message.length > 1200)) ||
          (answer !== undefined && (typeof answer !== "string" || answer.length > 300))) throw problem(400, "Please send a short reply or select a practice answer.");
      const existing = await Conversation.findOne(key);
      if (!existing) throw problem(409, "Open the tutor before replying.");
      if (existing.lastRequestId === requestId) return res.json(publicConversation(existing, source));
      if (existing.version !== version) throw problem(409, "This conversation has changed. Reload it before replying.");
      const pending = existing.turns.at(-1)?.practice;
      if (pending && pending.answer === undefined) {
        if (!pending.options.includes(answer)) throw problem(400, "Choose one of the practice answers first.");
      } else if (answer !== undefined) throw problem(400, "There is no unanswered practice question.");
      if (!pending && existing.calls >= 8) throw problem(429, "This guided review is complete. Revisit the explanation or try another missed question.");
      locked = await Conversation.findOneAndUpdate({ ...key, version, busyUntil: { $lte: new Date() } }, {
        $set: { busyUntil: new Date(Date.now() + 60000) },
      }, { new: true });
      if (!locked) throw problem(409, "A tutor reply is already being prepared. Please reload in a moment.");
      const turns = JSON.parse(JSON.stringify(locked.turns));
      let usedAI = false;
      if (pending && pending.answer === undefined) {
        turns.at(-1).practice.answer = answer;
        turns.push({ role: "user", text: answer });
        const correct = answer === pending.correctAnswer;
        turns.push({ role: "assistant", text: `${correct ? "Yes—that applies the concept correctly." : "Not quite. The best answer is: " + pending.correctAnswer + "."}\n\n${pending.explanation}\n\n${correct ? "What would you look for first if you met this concept in another question?" : "In your own words, what would you change in your reasoning next time?"}` });
      } else {
        if (!process.env.GEMINI_API_KEY) throw problem(503, "The tutor is not available yet. You can still review the explanation.");
        await reserve(req.userId);
        turns.push({ role: "user", text: message.trim() });
        turns.push(await generate({ question, source, turns }));
        usedAI = true;
      }
      const saved = await Conversation.findOneAndUpdate({ _id: locked._id, version }, {
        $set: { turns, lastRequestId: requestId, busyUntil: new Date(0) },
        $inc: { version: 1, calls: usedAI ? 1 : 0 },
      }, { new: true });
      if (!saved) throw problem(409, "This conversation has changed. Reload it before replying.");
      locked = null;
      res.json(publicConversation(saved, source));
    } catch (error) { respond(error, res); }
    finally {
      if (locked) await Conversation.updateOne({ _id: locked._id, version: locked.version }, { $set: { busyUntil: new Date(0) } }).catch(() => {});
    }
  });
  return router;
}
function respond(error, res) {
  if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
  res.status(error.status || 500).json({
    message: error.status ? error.message : "The tutor could not save your conversation. Please try again.",
    ...(error.reason ? { reason: error.reason } : {}),
  });
}
function createUsmleTutorRouter({ Test = UsmleTest, Question = UsmleQuestion, Conversation = TutorConversation,
  authenticate = verifyUserToken, generate = generateTutorTurn, reserve = (userId) => reserveTutorQuota(userId, new Date(), undefined, User) } = {}) {
  const router = express.Router();
  // Check the student login on the tutor's own address only. This router shares /api/usmle with the
  // main USMLE routes, so a router-wide check would refuse admin requests (and sign the admin out).
  router.use("/tests/:testId/questions/:questionId/tutor", authenticate);
  async function context(req) {
    const { testId, questionId } = req.params;
    if (typeof testId !== "string" || !mongoose.isValidObjectId(testId) || typeof questionId !== "string" || !questionId.trim()) {
      throw problem(400, "Invalid review link.");
    }
    const test = await Test.findOne({ _id: testId, user: req.userId }).lean();
    if (!test) throw problem(404, "Block not found.");
    const item = (test.items || []).find((x) => x.qid === questionId || String(x.q) === questionId);
    if (!item) throw problem(404, "This question is not part of that block.");
    const revealed = test.status === "finished" || (test.mode === "tutor" && item.answer !== null && item.answer !== undefined);
    if (!revealed) throw problem(409, "Answer or finish the block before opening Dr. Bo's tutor.");
    if (item.correct === true) throw problem(409, "Choose a missed or omitted question to work through a mistake.");
    const qDoc = await Question.findById(item.q).lean();
    if (!qDoc) throw problem(404, "Question not found.");
    const selectedAnswer = item.answer !== null && item.answer !== undefined ? qDoc.options?.[item.answer] || null : null;
    const wrongNotes = Array.isArray(qDoc.explanation?.wrong)
      ? qDoc.explanation.wrong.map((w) => `${w.option}: ${w.text}`).join("\n")
      : "";
    const explanation = [qDoc.explanation?.correct, wrongNotes, qDoc.educationalObjective ? `Educational objective: ${qDoc.educationalObjective}` : ""].filter(Boolean).join("\n\n");
    const question = {
      questionText: qDoc.questionText,
      options: qDoc.options || [],
      selectedAnswer,
      correctAnswer: qDoc.correctAnswer,
      explanation,
      hasImage: false,
    };
    return { question, source: null, key: { userId: req.userId, resultId: test._id, questionId: qDoc._id } };
  }
  const path = "/tests/:testId/questions/:questionId/tutor";
  router.post(path, async (req, res) => {
    try {
      const { question, source, key } = await context(req);
      let conversation;
      try {
        conversation = await Conversation.findOneAndUpdate(key, { $setOnInsert: { ...key, turns: [initialTurn(question)] } }, { upsert: true, new: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
        conversation = await Conversation.findOne(key);
      }
      res.json(publicConversation(conversation, source));
    } catch (error) { respond(error, res); }
  });
  router.post(path + "/messages", async (req, res) => {
    let locked;
    try {
      const { question, source, key } = await context(req);
      const { requestId, version, message, answer } = req.body;
      if (typeof requestId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(requestId) ||
          !Number.isInteger(version) || version < 0 ||
          (answer === undefined && (typeof message !== "string" || !message.trim() || message.length > 1200)) ||
          (answer !== undefined && (typeof answer !== "string" || answer.length > 300))) throw problem(400, "Please send a short reply or select a practice answer.");
      const existing = await Conversation.findOne(key);
      if (!existing) throw problem(409, "Open the tutor before replying.");
      if (existing.lastRequestId === requestId) return res.json(publicConversation(existing, source));
      if (existing.version !== version) throw problem(409, "This conversation has changed. Reload it before replying.");
      const pending = existing.turns.at(-1)?.practice;
      if (pending && pending.answer === undefined) {
        if (!pending.options.includes(answer)) throw problem(400, "Choose one of the practice answers first.");
      } else if (answer !== undefined) throw problem(400, "There is no unanswered practice question.");
      if (!pending && existing.calls >= 8) throw problem(429, "This guided review is complete. Revisit the explanation or try another missed question.");
      locked = await Conversation.findOneAndUpdate({ ...key, version, busyUntil: { $lte: new Date() } }, {
        $set: { busyUntil: new Date(Date.now() + 60000) },
      }, { new: true });
      if (!locked) throw problem(409, "A tutor reply is already being prepared. Please reload in a moment.");
      const turns = JSON.parse(JSON.stringify(locked.turns));
      let usedAI = false;
      if (pending && pending.answer === undefined) {
        turns.at(-1).practice.answer = answer;
        turns.push({ role: "user", text: answer });
        const correct = answer === pending.correctAnswer;
        turns.push({ role: "assistant", text: `${correct ? "Yes—that applies the concept correctly." : "Not quite. The best answer is: " + pending.correctAnswer + "."}\n\n${pending.explanation}\n\n${correct ? "What would you look for first if you met this concept in another question?" : "In your own words, what would you change in your reasoning next time?"}` });
      } else {
        if (!process.env.GEMINI_API_KEY) throw problem(503, "Dr. Bo's tutor is not available yet. You can still review the explanation.");
        await reserve(req.userId);
        turns.push({ role: "user", text: message.trim() });
        turns.push(await generate({ question, source, turns }));
        usedAI = true;
      }
      const saved = await Conversation.findOneAndUpdate({ _id: locked._id, version }, {
        $set: { turns, lastRequestId: requestId, busyUntil: new Date(0) },
        $inc: { version: 1, calls: usedAI ? 1 : 0 },
      }, { new: true });
      if (!saved) throw problem(409, "This conversation has changed. Reload it before replying.");
      locked = null;
      res.json(publicConversation(saved, source));
    } catch (error) { respond(error, res); }
    finally {
      if (locked) await Conversation.updateOne({ _id: locked._id, version: locked.version }, { $set: { busyUntil: new Date(0) } }).catch(() => {});
    }
  });
  return router;
}

module.exports = createTutorRouter();
module.exports.createTutorRouter = createTutorRouter;
module.exports.createUsmleTutorRouter = createUsmleTutorRouter;
