const express = require("express");
const { canAccessSubject } = require("../utils/levelAccess");

// PQ insights: what a school has tested, by topic. A topic's "papers" are the essay past papers that
// asked about it (each paper counts once); its MCQs are past-question MCQs tagged to it.
// Tags (models/PqTag) are written by the admin import below, from the tagging script.

const isId = (v) => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
const sid = (v) => String(v?._id ?? v ?? "");
const MAX_TAGS_PER_CALL = 500;
// An MCQ gets one or two topics. An essay question can get one per part ("Write short notes on (a)… (b)…").
const MAX_TOPICS = { mcq: 2, essay: 6 };

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// An essay question students can see: not hidden, and an answer written by the pipeline has been checked.
const visibleEssay = (q) => q && !q.hidden && (q.answerSource !== "written" || q.reviewed);

function createPqInsightRouter(deps) {
  const {
    User, Subject, Topic, Question, EssayPaper, EssayQuestion, QuickReview, TestResult, PqTag,
    verifyUserToken, verifyAdminToken,
  } = deps;
  const router = express.Router();
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      // Never 403 for "not yours": the app signs students out on 403.
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("PQ insights error:", error);
      res.status(500).json({ message: "Couldn't load PQ insights" });
    }
  };

  async function student(req) {
    const user = await User.findById(req.userId).select("courseId level").lean();
    if (!user) throw httpError(404, "Account not found");
    return user;
  }

  // Everything one main subject's tags point at, keeping only what students can see today.
  async function loadSubject(subjectId) {
    const tags = await PqTag.find({ subjectId }).select("kind itemId topicId sourceSubjectId paperId").lean();
    const essayIds = tags.filter((t) => t.kind === "essay").map((t) => t.itemId);
    const mcqIds = tags.filter((t) => t.kind === "mcq").map((t) => t.itemId);
    const [essays, mcqs] = await Promise.all([
      essayIds.length ? EssayQuestion.find({ _id: { $in: essayIds } }).select("_id paper order label hidden answerSource reviewed").lean() : [],
      mcqIds.length ? Question.find({ _id: { $in: mcqIds } }).select("_id subjectId").lean() : [],
    ]);
    const paperIds = [...new Set(essays.map((q) => sid(q.paper)))];
    const papers = paperIds.length ? await EssayPaper.find({ _id: { $in: paperIds }, status: "published" }).select("_id exam year subject").lean() : [];
    const paperById = new Map(papers.map((p) => [sid(p), p]));
    const essayById = new Map(essays.filter((q) => visibleEssay(q) && paperById.has(sid(q.paper))).map((q) => [sid(q), q]));
    const mcqById = new Map(mcqs.map((q) => [sid(q), q]));
    const live = tags.filter((t) => (t.kind === "essay" ? essayById.has(sid(t.itemId)) : mcqById.has(sid(t.itemId))));
    const years = [...new Set(papers.filter((p) => essays.some((q) => sid(q.paper) === sid(p) && essayById.has(sid(q)))).map((p) => p.year))].sort((a, b) => a - b);
    return { tags: live, essayById, paperById, mcqById, years };
  }

  // Per topic: the student's latest answer to each tagged MCQ, as { right, tried }.
  async function scoresFor(userId, tags) {
    const mcqTags = tags.filter((t) => t.kind === "mcq");
    if (!mcqTags.length) return new Map();
    const sources = [...new Set(mcqTags.map((t) => sid(t.sourceSubjectId)))];
    const results = await TestResult.find({ userId, subjectId: { $in: sources }, "answers.0": { $exists: true } })
      .select("+answers createdAt").sort({ createdAt: 1 }).limit(500).lean();
    const latest = new Map(); // questionId -> correct?
    for (const r of results) {
      for (const a of r.answers || []) {
        if (a.selectedAnswer === null || a.selectedAnswer === undefined) continue;
        latest.set(sid(a.questionId), a.selectedAnswer === a.correctAnswer);
      }
    }
    const out = new Map();
    for (const t of mcqTags) {
      const k = sid(t.topicId);
      const was = latest.get(sid(t.itemId));
      const s = out.get(k) || { right: 0, tried: 0 };
      if (was !== undefined) { s.tried += 1; if (was) s.right += 1; }
      out.set(k, s);
    }
    return out;
  }

  function topicStats(tags, data, topicId) {
    const mine = tags.filter((t) => sid(t.topicId) === topicId);
    const essayQs = mine.filter((t) => t.kind === "essay").map((t) => data.essayById.get(sid(t.itemId)));
    const paperIds = [...new Set(essayQs.map((q) => sid(q.paper)))];
    const years = paperIds.map((p) => data.paperById.get(p).year);
    return {
      papers: paperIds.length,
      essayQuestions: essayQs.length,
      mcqs: mine.filter((t) => t.kind === "mcq").length,
      lastYear: years.length ? Math.max(...years) : null,
      paperIds,
      essayQs,
    };
  }

  const scoreView = (s) => (s && s.tried ? { score: Math.round((s.right / s.tried) * 100), tried: s.tried } : { score: null, tried: 0 });

  // ---------------- students ----------------
  if (verifyUserToken) {
    // The main subjects with insights for this student, and the topics of one of them.
    router.get("/", verifyUserToken, wrap(async (req, res) => {
      const user = await student(req);
      const tagged = (await PqTag.distinct("subjectId")).map(String);
      const subjects = tagged.length
        ? (await Subject.find({ _id: { $in: tagged } }).select("_id name courseId level").lean()).filter((s) => canAccessSubject(s, user))
        : [];
      subjects.sort((a, b) => b.level - a.level || a.name.localeCompare(b.name));
      if (!subjects.length) return res.json({ subjects: [], subject: null, topics: [], years: [], totals: { papers: 0, mcqs: 0 } });
      const wanted = String(req.query.subjectId || "");
      const subject = subjects.find((s) => sid(s) === wanted) || subjects.find((s) => Number(s.level) === Number(user.level)) || subjects[0];

      const [data, topics] = await Promise.all([loadSubject(subject._id), Topic.find({ subjectId: subject._id }).select("_id name").lean()]);
      const scores = await scoresFor(user._id, data.tags);
      const list = topics
        .map((t) => {
          const st = topicStats(data.tags, data, sid(t));
          return { id: sid(t), name: t.name, papers: st.papers, essayQuestions: st.essayQuestions, mcqs: st.mcqs, lastYear: st.lastYear, ...scoreView(scores.get(sid(t))) };
        })
        .filter((t) => t.papers || t.mcqs)
        .sort((a, b) => b.papers - a.papers || b.mcqs - a.mcqs || a.name.localeCompare(b.name));
      res.json({
        subjects: subjects.map((s) => ({ id: sid(s), name: s.name, level: s.level })),
        subject: { id: sid(subject), name: subject.name, level: subject.level },
        topics: list,
        years: data.years,
        totals: { papers: data.paperById.size ? new Set([...data.essayById.values()].map((q) => sid(q.paper))).size : 0, mcqs: data.mcqById.size },
      });
    }));

    // One topic: counts, essay papers by year, the papers themselves, and what to practise.
    router.get("/topics/:topicId", verifyUserToken, wrap(async (req, res) => {
      const user = await student(req);
      if (!isId(req.params.topicId)) throw httpError(404, "Topic not found");
      const topic = await Topic.findById(req.params.topicId).select("_id name subjectId").lean();
      const subject = topic ? await Subject.findById(topic.subjectId).select("_id name courseId level").lean() : null;
      if (!subject || !canAccessSubject(subject, user)) throw httpError(404, "Topic not found");

      const data = await loadSubject(subject._id);
      const st = topicStats(data.tags, data, sid(topic));
      const scores = await scoresFor(user._id, data.tags.filter((t) => sid(t.topicId) === sid(topic)));
      const review = await QuickReview.findOne({ topicId: topic._id, isPublished: true }).select("_id").lean();

      const papers = st.paperIds
        .map((pid) => {
          const p = data.paperById.get(pid);
          const qs = st.essayQs.filter((q) => sid(q.paper) === pid).sort((a, b) => a.order - b.order);
          return { id: pid, exam: p.exam, year: p.year, questions: qs.map((q) => ({ id: sid(q), label: q.label })) };
        })
        .sort((a, b) => b.year - a.year || a.exam.localeCompare(b.exam));
      const byYear = data.years.map((year) => ({ year, papers: papers.filter((p) => p.year === year).length }));

      res.json({
        topic: { id: sid(topic), name: topic.name },
        subject: { id: sid(subject), name: subject.name, level: subject.level },
        papers: st.papers,
        essayQuestions: st.essayQuestions,
        mcqs: st.mcqs,
        ...scoreView(scores.get(sid(topic))),
        years: byYear,
        paperList: papers,
        quickReview: Boolean(review),
        latestEssayQuestionId: papers[0]?.questions[0]?.id || null,
      });
    }));
  }

  // ---------------- admin ----------------
  if (verifyAdminToken) {
    // Save topic tags from the tagging script. Each item listed gets exactly the topics given
    // (its old tags are replaced), so running the import again is safe.
    router.post("/admin/tags", verifyAdminToken, wrap(async (req, res) => {
      const { subjectId, tags } = req.body || {};
      if (!isId(subjectId)) throw httpError(400, "subjectId is required");
      if (!Array.isArray(tags) || !tags.length || tags.length > MAX_TAGS_PER_CALL) throw httpError(400, `Send 1 to ${MAX_TAGS_PER_CALL} tags.`);
      const subject = await Subject.findById(subjectId).select("_id courseId level name").lean();
      if (!subject) throw httpError(404, "Subject not found");
      const topicIds = new Set((await Topic.find({ subjectId }).select("_id").lean()).map(sid));

      const items = [];
      const seen = new Set();
      for (const [i, t] of tags.entries()) {
        const kind = t?.kind;
        const itemId = String(t?.itemId || "");
        const topics = [...new Set(Array.isArray(t?.topicIds) ? t.topicIds.map(String) : [])];
        if (!["mcq", "essay"].includes(kind) || !isId(itemId)) throw httpError(400, `Tag ${i + 1}: kind and itemId are required.`);
        if (seen.has(kind + itemId)) throw httpError(400, `Tag ${i + 1}: this item is listed twice.`);
        seen.add(kind + itemId);
        if (topics.length > MAX_TOPICS[kind]) throw httpError(400, `Tag ${i + 1}: at most ${MAX_TOPICS[kind]} topics for ${kind === "mcq" ? "an MCQ" : "an essay question"}.`);
        const bad = topics.find((x) => !topicIds.has(x));
        if (bad) throw httpError(400, `Tag ${i + 1}: topic ${bad} isn't in ${subject.name}.`);
        items.push({ kind, itemId, topics });
      }

      const mcqIds = items.filter((x) => x.kind === "mcq").map((x) => x.itemId);
      const essayIds = items.filter((x) => x.kind === "essay").map((x) => x.itemId);
      const [mcqs, essays] = await Promise.all([
        mcqIds.length ? Question.find({ _id: { $in: mcqIds } }).select("_id subjectId").lean() : [],
        essayIds.length ? EssayQuestion.find({ _id: { $in: essayIds } }).select("_id paper").lean() : [],
      ]);
      const sources = [...new Set(mcqs.map((q) => sid(q.subjectId)))];
      const sourceSubjects = new Map((sources.length ? await Subject.find({ _id: { $in: sources } }).select("_id courseId").lean() : []).map((s) => [sid(s), s]));
      const paperIds = [...new Set(essays.map((q) => sid(q.paper)))];
      const papers = new Map((paperIds.length ? await EssayPaper.find({ _id: { $in: paperIds } }).select("_id courseId").lean() : []).map((p) => [sid(p), p]));
      const mcqById = new Map(mcqs.map((q) => [sid(q), q]));
      const essayById = new Map(essays.map((q) => [sid(q), q]));

      const skipped = [];
      const rows = [];
      const replace = [];
      for (const x of items) {
        if (x.kind === "mcq") {
          const q = mcqById.get(x.itemId);
          const src = q && sourceSubjects.get(sid(q.subjectId));
          if (!q) { skipped.push({ itemId: x.itemId, reason: "question not found" }); continue; }
          if (!src || sid(src.courseId) !== sid(subject.courseId)) { skipped.push({ itemId: x.itemId, reason: "question is in another course" }); continue; }
          replace.push(x);
          for (const topicId of x.topics) rows.push({ kind: "mcq", itemId: x.itemId, topicId, subjectId: sid(subject), sourceSubjectId: sid(q.subjectId), paperId: null, by: "ai" });
        } else {
          const q = essayById.get(x.itemId);
          const paper = q && papers.get(sid(q.paper));
          if (!q) { skipped.push({ itemId: x.itemId, reason: "essay question not found" }); continue; }
          if (!paper || sid(paper.courseId) !== sid(subject.courseId)) { skipped.push({ itemId: x.itemId, reason: "essay paper is in another course" }); continue; }
          replace.push(x);
          for (const topicId of x.topics) rows.push({ kind: "essay", itemId: x.itemId, topicId, subjectId: sid(subject), sourceSubjectId: null, paperId: sid(q.paper), by: "ai" });
        }
      }
      for (const kind of ["mcq", "essay"]) {
        const ids = replace.filter((x) => x.kind === kind).map((x) => x.itemId);
        if (ids.length) await PqTag.deleteMany({ kind, itemId: { $in: ids } });
      }
      if (rows.length) await PqTag.insertMany(rows, { ordered: false });
      res.json({ items: replace.length, tags: rows.length, untagged: replace.filter((x) => !x.topics.length).length, skipped });
    }));

    // How much of a main subject is tagged (for the import script's final check).
    router.get("/admin/summary", verifyAdminToken, wrap(async (req, res) => {
      const subjectId = String(req.query.subjectId || "");
      if (!isId(subjectId)) throw httpError(400, "subjectId is required");
      const tags = await PqTag.find({ subjectId }).select("kind itemId topicId").lean();
      const items = (kind) => new Set(tags.filter((t) => t.kind === kind).map((t) => sid(t.itemId))).size;
      res.json({ subjectId, mcqs: items("mcq"), essays: items("essay"), topics: new Set(tags.map((t) => sid(t.topicId))).size, tags: tags.length });
    }));
  }

  return router;
}

function createDefaultPqInsightRouter() {
  const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
  return createPqInsightRouter({
    User: require("../models/User"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    EssayPaper: require("../models/EssayPaper"),
    EssayQuestion: require("../models/EssayQuestion"),
    QuickReview: require("../models/QuickReview"),
    TestResult: require("../models/TestResult"),
    PqTag: require("../models/PqTag"),
    verifyUserToken,
    verifyAdminToken,
  });
}

module.exports = { createPqInsightRouter, createDefaultPqInsightRouter, visibleEssay };
