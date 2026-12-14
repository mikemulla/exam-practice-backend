const crypto = require("crypto");
const express = require("express");
const mongoose = require("mongoose");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
const bankData = require("../usmle");
const srs = require("../usmle/srs");
const readingData = require("../usmle/reading").load();

// USMLE preparation (Clinical ▾ → USMLE preparation): question blocks in tutor or timed mode,
// performance, flashcards with spaced review, and self-assessments. Admin routes take uploads
// from the question pipeline.

const POOLS = ["unused", "incorrect", "marked", "omitted", "all"];
const MODES = ["tutor", "timed"];
const BY = ["system", "subject", "topic"];
const SEC_PER_Q = 90; // timed blocks: 90 seconds a question, as on the exam
const PEER_MIN = 30; // other students' choices show once this many have answered
const MAX_ITEM_MS = 15 * 60000;
const STEP_LIST = [
  { id: "step1", name: "Step 1", ready: true },
  { id: "step2ck", name: "Step 2 CK", ready: false },
];

const isId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error("USMLE route error:", e);
    res.status(status).json({ message: status >= 500 ? "Something went wrong. Please try again." : e.message, ...(e.extra || {}) });
  }
};
const strList = (v, max = 200) =>
  Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === "string" && x.length <= 80))].slice(0, max) : [];
const pct = (a, b) => (b ? Math.round((100 * a) / b) : null);
const groupBy = (list, key) => list.reduce((m, x) => ((m[x[key]] = m[x[key]] || []).push(x), m), {});

function shuffle(arr, random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Uploaded question (pipeline format) -> stored document.
function toDoc(q) {
  return {
    qid: q.id,
    step: q.step,
    system: q.system,
    topic: q.topic,
    subject: q.subject,
    difficulty: q.difficulty,
    coverageConcept: q.coverageConcept,
    questionText: q.questionText,
    table: q.table ?? null,
    labs: q.labs || [],
    options: q.options,
    correctAnswer: q.correctAnswer,
    explanation: {
      correct: q.explanation.correct,
      wrong: Object.entries(q.explanation.wrong || {}).map(([option, text]) => ({ option, text })),
      table: q.explanation.table ?? null,
    },
    educationalObjective: q.educationalObjective,
    smartCard: q.smartCard,
    distractorNotes: q.distractorNotes || [],
    calc: q.calc ?? null,
    qc: q.qc ?? null,
    active: true,
  };
}

// Stored document -> pipeline format (the shape the validator checks), for admin edits.
function fromDoc(d) {
  const wrong = {};
  for (const w of d.explanation?.wrong || []) wrong[w.option] = w.text;
  const q = {
    id: d.qid, step: d.step || "step1", system: d.system, topic: d.topic, subject: d.subject,
    difficulty: d.difficulty, coverageConcept: d.coverageConcept, questionText: d.questionText,
    table: d.table ?? null, labs: (d.labs || []).map((l) => ({ test: l.test, value: l.value })), calc: d.calc ?? null,
    options: [...(d.options || [])], correctAnswer: d.correctAnswer,
    explanation: { correct: d.explanation?.correct || "", wrong },
    educationalObjective: d.educationalObjective, smartCard: { front: d.smartCard?.front || "", back: d.smartCard?.back || "" },
    distractorNotes: [...(d.distractorNotes || [])], qc: d.qc ?? null,
  };
  if (d.explanation?.table) q.explanation.table = d.explanation.table;
  return q;
}

// Answer statistics for one question (first attempts only), with flags that point at likely problems.
const FLAG_MIN = 30;
function itemStats(d) {
  const st = d.stats || {};
  const answered = st.answered || 0;
  const ci = (d.options || []).indexOf(d.correctAnswer);
  const choices = (st.choices || []).slice(0, (d.options || []).length);
  const pctCorrect = answered ? Math.round((100 * (st.correct || 0)) / answered) : null;
  const flags = [];
  if (answered >= FLAG_MIN) {
    if (choices.some((c, k) => k !== ci && c > (choices[ci] || 0))) flags.push("possible_miskey");
    if (pctCorrect < 30) flags.push("very_hard");
    if (pctCorrect > 95) flags.push("too_easy");
  }
  return {
    answered, pctCorrect,
    avgTimeSec: answered ? Math.round((st.timeMs || 0) / answered / 1000) : null,
    choicePct: answered ? choices.map((c) => Math.max(0, Math.round((100 * c) / answered))) : null,
    flags,
  };
}
const REPORT_REASONS = ["wrong_answer", "unclear", "explanation", "labs", "typo", "other"];

// Distractor notes read "<option> - true of X / tempting because Y". Returns the parts for one wrong option.
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
const endStop = (s) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);
function temptingFor(q, k) {
  const opt = q.options?.[k];
  if (!opt || opt === q.correctAnswer) return null;
  const longerFirst = q.options.filter((o) => o !== q.correctAnswer).sort((a, b) => b.length - a.length);
  for (const raw of q.distractorNotes || []) {
    const s = String(raw);
    const hit = longerFirst.find((o) => s.startsWith(o) && /^\s*[-–—:]\s/.test(s.slice(o.length)));
    if (hit !== opt) continue;
    const rest = s.slice(opt.length).replace(/^\s*[-–—:]\s*/, "").trim();
    const [fits, pull] = rest.split(/\s*\/\s*(?=tempting\b)/i);
    if (!fits && !pull) return null;
    return { fits: endStop(cap((fits || "").trim())), pull: endStop(cap((pull || "").trim())) };
  }
  return null;
}
// Words that carry meaning, for matching a twin question's concept to the missed one.
const STOP = new Set("this that with from which these those their there than then into most more less also only over under about after before when what where while because between through during such each other being have been were does into upon very same both either".split(" "));
const keyWords = (s) => new Set((String(s || "").toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOP.has(w)));

function createUsmleRouter({
  UsmleQuestion, UsmleTest, UsmleAnswer, UsmleCard, UsmleReport, UsmleNote = null, UsmleCoBlock = null, UsmleReading = null, User = null,
  data = bankData, reading = readingData, now = () => new Date(), random = Math.random,
  authenticate = verifyUserToken, authenticateAdmin = verifyAdminToken,
  assessment = { blocks: 4, perBlock: 40, minutesPerBlock: 60 },
}) {
  const router = express.Router();
  const { taxonomy, labs, SYSTEMS, TOPICS, SUBJECTS, STEPS } = data;
  const stepOf = (v) => (STEPS.includes(v) ? v : "step1");
  const nameOf = (map, id) => map.get(id)?.name || id;

  // The bank changes only on upload, so keep a short-lived list of what's in it.
  const cache = new Map();
  async function bank(step) {
    const c = cache.get(step);
    if (c && Date.now() - c.at < 60000) return c.list;
    const list = await UsmleQuestion.find({ step, active: true }).select("_id qid system topic subject").lean();
    cache.set(step, { at: Date.now(), list });
    return list;
  }
  async function userState(user, step) {
    const [qs, answers] = await Promise.all([
      bank(step),
      UsmleAnswer.find({ user, step }).select("q status firstStatus marked attempts firstTimeMs system topic subject").lean(),
    ]);
    return { qs, answers, rec: new Map(answers.map((a) => [String(a.q), a])) };
  }
  const inPool = (r, pool) =>
    pool === "all" ? true : pool === "unused" ? !r : pool === "marked" ? Boolean(r && r.marked) : Boolean(r && r.status === pool);
  function counts(list, rec) {
    const c = { total: list.length, unused: 0, incorrect: 0, marked: 0, omitted: 0 };
    for (const q of list) {
      const r = rec.get(String(q._id));
      if (!r) c.unused++;
      else {
        if (r.status === "incorrect") c.incorrect++;
        if (r.status === "omitted") c.omitted++;
        if (r.marked) c.marked++;
      }
    }
    return c;
  }
  const itemOf = (q) => ({ q: q._id, qid: q.qid, system: q.system, topic: q.topic, subject: q.subject });
  async function markPending(user, step, picked) {
    await Promise.all(
      picked.map((q) =>
        UsmleAnswer.updateOne(
          { user, q: q._id },
          { $setOnInsert: { qid: q.qid, step, system: q.system, topic: q.topic, subject: q.subject, status: "pending", firstStatus: "pending", attempts: 0, marked: false } },
          { upsert: true },
        ),
      ),
    );
  }

  // Notebook entry for one question. An emptied entry is kept blank (and hidden), so old
  // runner notes copied in by the notebook don't come back after the student deletes them.
  const hasContent = (n) => Boolean(n && (String(n.note || "").trim() || n.tableSaved || n.objectiveSaved));
  async function saveNote(user, it, fields) {
    const qid = it.qid, system = it.system, topic = it.topic;
    return UsmleNote.findOneAndUpdate(
      { user, q: it.q },
      { $set: { ...fields, qid, system, topic } },
      { upsert: true, returnDocument: "after" },
    ).lean();
  }

  // Record a finished attempt. The first attempt feeds performance and the shared answer stats.
  async function recordAnswer(user, item, q) {
    const status = item.answer === null || item.answer === undefined ? "omitted" : item.correct ? "correct" : "incorrect";
    const before = await UsmleAnswer.findOneAndUpdate(
      { user, q: q._id },
      { $set: { status, lastAt: now(), qid: q.qid, step: q.step || "step1", system: q.system, topic: q.topic, subject: q.subject }, $inc: { attempts: 1 } },
      { upsert: true, returnDocument: "before" },
    );
    if (before && before.attempts) return;
    await UsmleAnswer.updateOne({ user, q: q._id }, { $set: { firstStatus: status, firstTimeMs: Math.min(item.timeMs || 0, MAX_ITEM_MS) } });
    if (status !== "omitted") {
      await UsmleQuestion.updateOne(
        { _id: q._id },
        { $inc: { "stats.answered": 1, "stats.correct": item.correct ? 1 : 0, [`stats.choices.${item.answer}`]: 1, "stats.timeMs": Math.min(item.timeMs || 0, MAX_ITEM_MS) } },
      );
    }
  }

  async function loadQuestions(ids) {
    const docs = await UsmleQuestion.find({ _id: { $in: ids } }).lean();
    return new Map(docs.map((d) => [String(d._id), d]));
  }
  async function allRevealed(test) {
    if (test.kind !== "assessment") return test.status === "finished";
    const blocks = await UsmleTest.find({ user: test.user, assessment: test.assessment }).select("status").lean();
    return blocks.length > 0 && blocks.every((b) => b.status === "finished");
  }
  function publicItem(it, i, q, reveal, cardSet, reportSet = new Set(), nb = null) {
    if (!q) return { index: i, qid: it.qid, missing: true, answer: it.answer, marked: Boolean(it.marked), reveal: null };
    const out = {
      index: i, qid: q.qid,
      system: q.system, systemName: nameOf(SYSTEMS, q.system),
      topic: q.topic, topicName: nameOf(TOPICS, q.topic),
      subject: q.subject, subjectName: nameOf(SUBJECTS, q.subject),
      questionText: q.questionText, table: q.table || null, labs: q.labs || [], options: q.options,
      answer: it.answer, marked: Boolean(it.marked), note: nb ? nb.note || "" : it.note || "", strikes: it.strikes || [], highlights: it.highlights || [],
      timeMs: it.timeMs || 0, reveal: null,
    };
    if (!reveal) return out;
    const ci = q.options.indexOf(q.correctAnswer);
    const wrong = {};
    for (const w of q.explanation?.wrong || []) {
      const k = q.options.indexOf(w.option);
      if (k >= 0) wrong[k] = w.text;
    }
    const st = q.stats || {};
    const answered = st.answered || 0;
    out.reveal = {
      correctIndex: ci,
      correct: it.answer === ci,
      omitted: it.answer === null || it.answer === undefined,
      explanation: { correct: q.explanation?.correct || "", wrong, table: q.explanation?.table || null },
      tempting: it.answer !== null && it.answer !== undefined && it.answer !== ci ? temptingFor(q, it.answer) : null,
      educationalObjective: q.educationalObjective || "",
      smartCard: q.smartCard || null,
      peer: answered >= PEER_MIN
        ? { answered, pct: (st.choices || []).slice(0, q.options.length).map((c) => Math.max(0, Math.round((100 * c) / answered))), avgTimeMs: Math.round((st.timeMs || 0) / answered) }
        : { answered, needed: PEER_MIN },
      cardSaved: cardSet.has(String(q._id)),
      reported: reportSet.has(String(q._id)),
      saved: { table: Boolean(nb?.tableSaved), objective: Boolean(nb?.objectiveSaved) },
    };
    return out;
  }
  function summaryOf(test, qmap, cardSet) {
    const groups = (key, map) =>
      Object.entries(groupBy(test.items, key))
        .map(([id, its]) => ({ id, name: nameOf(map, id), correct: its.filter((x) => x.correct === true).length, total: its.length }))
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    const answered = test.items.filter((x) => x.answer !== null && x.answer !== undefined);
    const wrong = test.items.filter((x) => x.correct === false && x.answer !== null);
    return {
      correct: test.score?.correct || 0,
      total: test.items.length,
      pct: pct(test.score?.correct || 0, test.items.length),
      omitted: test.items.length - answered.length,
      avgTimeMs: test.items.length ? Math.round(test.items.reduce((s, x) => s + (x.timeMs || 0), 0) / test.items.length) : 0,
      byTopic: groups("topic", TOPICS),
      bySystem: groups("system", SYSTEMS),
      wrong: wrong.length,
      wrongWithoutCard: wrong.filter((x) => qmap.has(String(x.q)) && !cardSet.has(String(x.q))).length,
    };
  }
  async function publicTest(test) {
    const ids = test.items.map((i) => i.q);
    const [qmap, all, cards, reps, notes] = await Promise.all([
      loadQuestions(ids),
      allRevealed(test),
      UsmleCard.find({ user: test.user, q: { $in: ids } }).select("q").lean(),
      UsmleReport ? UsmleReport.find({ user: test.user, q: { $in: ids }, status: "open" }).select("q").lean() : [],
      UsmleNote ? UsmleNote.find({ user: test.user, q: { $in: ids } }).select("q note tableSaved objectiveSaved").lean() : [],
    ]);
    const cardSet = new Set(cards.map((c) => String(c.q)));
    const reportSet = new Set(reps.map((r) => String(r.q)));
    const noteMap = new Map(notes.map((n) => [String(n.q), n]));
    const items = test.items.map((it, i) =>
      publicItem(it, i, qmap.get(String(it.q)), all || (test.mode === "tutor" && test.kind === "practice" && it.answer !== null && it.answer !== undefined), cardSet, reportSet, noteMap.get(String(it.q))),
    );
    const answered = test.items.filter((x) => x.answer !== null && x.answer !== undefined).length;
    return {
      id: String(test._id), step: test.step, mode: test.mode, kind: test.kind, label: test.label, status: test.status, filters: test.filters || {},
      current: test.current || 0, total: test.items.length, answered,
      timeLimitMs: test.timeLimitMs, timeUsedMs: test.timeUsedMs || 0,
      remainingMs: test.timeLimitMs ? Math.max(0, test.timeLimitMs - (test.timeUsedMs || 0)) : null,
      assessment: test.assessment ? String(test.assessment) : null, block: test.block, revealed: all, coCode: test.coCode || null,
      createdAt: test.createdAt || test.startedAt, finishedAt: test.finishedAt,
      summary: test.status === "finished" && all ? summaryOf(test, qmap, cardSet) : null,
      items,
    };
  }
  async function loadTest(req) {
    if (!isId(req.params.id)) throw httpError(404, "Block not found.");
    const test = await UsmleTest.findOne({ _id: req.params.id, user: req.userId }).lean();
    if (!test) throw httpError(404, "Block not found.");
    return test;
  }
  function labelFor(by, pool, sel) {
    const names = (ids, map) => ids.map((id) => map.get(id)?.name).filter(Boolean);
    let base;
    if (by === "topic") {
      const n = names(sel.topics, TOPICS);
      base = n.length === 1 ? n[0] : `${n.length} topics`;
    } else if (by === "subject") {
      const n = names(sel.subjects, SUBJECTS);
      base = n.length === 1 ? n[0] : n.length === SUBJECTS.size ? "All subjects" : `${n.length} subjects`;
      const s = names(sel.systems, SYSTEMS);
      if (s.length === 1) base += ` · ${s[0]}`;
    } else {
      const sys = new Set([...sel.systems, ...sel.topics.map((t) => TOPICS.get(t)?.system)].filter(Boolean));
      if (sys.size === SYSTEMS.size && sel.systems.length === SYSTEMS.size) base = "All systems";
      else if (sys.size === 1) {
        const id = [...sys][0];
        base = SYSTEMS.get(id).name + (sel.systems.includes(id) ? "" : ` (${sel.topics.length} topic${sel.topics.length > 1 ? "s" : ""})`);
      } else base = `Mixed, ${sys.size} systems`;
    }
    const prefix = { incorrect: "Incorrect · ", marked: "Marked · ", omitted: "Omitted · " }[pool] || "";
    return prefix + base;
  }

  // ---------- Admin: uploads from the question pipeline ----------
  router.post("/admin/questions/bulk", authenticateAdmin, wrap(async (req, res) => {
    const list = Array.isArray(req.body?.questions) ? req.body.questions : null;
    if (!list || !list.length) throw httpError(400, "Send { questions: [...] }.");
    if (list.length > 100) throw httpError(400, "At most 100 questions per upload.");
    const checked = data.checkBatch(list.filter((q) => q && typeof q === "object"));
    const rejected = [];
    let inserted = 0, updated = 0;
    for (const q of list) {
      const r = q && typeof q === "object" ? checked.results[q.id || "(no id)"] : { errors: ["not an object"] };
      if (r.errors.length) { rejected.push({ id: q?.id || null, errors: r.errors }); continue; }
      const doc = toDoc(q);
      const before = await UsmleQuestion.findOneAndUpdate({ qid: doc.qid }, { $set: doc }, { upsert: true, returnDocument: "before" });
      if (before) updated++;
      else inserted++;
    }
    cache.clear();
    const warnings = Object.entries(checked.results).filter(([, r]) => r.warnings.length).map(([id, r]) => ({ id, warnings: r.warnings }));
    res.json({ inserted, updated, rejected, warnings, batch: checked.batch });
  }));
  router.get("/admin/questions/stats", authenticateAdmin, wrap(async (_req, res) => {
    const list = (await UsmleQuestion.find({}).select("qid step system topic subject active").lean()).filter((q) => q.active !== false);
    const by = (k) => list.reduce((m, q) => ((m[q[k]] = (m[q[k]] || 0) + 1), m), {});
    res.json({ total: list.length, bySystem: by("system"), byTopic: by("topic"), bySubject: by("subject"), byStep: by("step") });
  }));
  router.delete("/admin/questions/bulk", authenticateAdmin, wrap(async (req, res) => {
    const ids = strList(req.body?.ids, 1000);
    if (!ids.length) throw httpError(400, "Send { ids: [...] }.");
    if (ids.length > 200) throw httpError(400, "At most 200 ids per call.");
    const r = await UsmleQuestion.deleteMany({ qid: { $in: ids } });
    cache.clear();
    res.json({ deleted: r?.deletedCount ?? 0 });
  }));

  // ---------- Admin page (/admin-usmle) ----------
  const leadOf = (text) => {
    const s = String(text || "").replace(/\[LABS\]/g, " ").replace(/\s+/g, " ").trim();
    const parts = s.split(/(?<=[.?!])\s+/);
    return parts[parts.length - 1] || s;
  };
  const openReportCounts = async () => {
    if (!UsmleReport) return new Map();
    const open = await UsmleReport.find({ status: "open" }).select("qid").lean();
    const m = new Map();
    for (const r of open) m.set(r.qid, (m.get(r.qid) || 0) + 1);
    return m;
  };

  router.get("/admin/overview", authenticateAdmin, wrap(async (_req, res) => {
    const qs = await UsmleQuestion.find({}).select("qid step system topic subject difficulty active stats options correctAnswer").lean();
    const live = qs.filter((q) => q.active !== false);
    const since = new Date(now().getTime() - 7 * 86400000);
    const [answers, tests, cards, reports] = await Promise.all([
      UsmleAnswer.find({ attempts: { $gt: 0 } }).select("user lastAt").lean(),
      UsmleTest.find({}).select("user kind status assessment createdAt finishedAt items.answer").lean(),
      UsmleCard.find({}).select("user reviews").lean(),
      UsmleReport ? UsmleReport.find({ status: "open" }).select("_id").lean() : [],
    ]);
    const groups = (key, map) =>
      Object.entries(groupBy(live, key)).map(([id, l]) => {
        const answered = l.reduce((s, q) => s + (q.stats?.answered || 0), 0);
        const correct = l.reduce((s, q) => s + (q.stats?.correct || 0), 0);
        return { id, name: nameOf(map, id), total: l.length, answered, pctCorrect: pct(correct, answered) };
      }).sort((a, b) => b.total - a.total);
    const flagged = { possible_miskey: 0, very_hard: 0, too_easy: 0 };
    for (const q of live) for (const fl of itemStats(q).flags) flagged[fl]++;
    const practice = tests.filter((x) => x.kind === "practice");
    const assessments = Object.values(groupBy(tests.filter((x) => x.kind === "assessment"), "assessment"));
    res.json({
      bank: {
        total: qs.length, live: live.length, hidden: qs.length - live.length,
        bySystem: groups("system", SYSTEMS), bySubject: groups("subject", SUBJECTS),
        byDifficulty: Object.fromEntries(Object.entries(groupBy(live, "difficulty")).map(([k, l]) => [k, l.length])),
        topicsCovered: new Set(live.map((q) => q.topic)).size, topicsTotal: TOPICS.size,
      },
      activity: {
        students: new Set(answers.map((a) => String(a.user))).size,
        active7d: new Set([...answers.filter((a) => a.lastAt && new Date(a.lastAt) >= since).map((a) => String(a.user))]).size,
        blocks: practice.length,
        blocks7d: practice.filter((x) => new Date(x.createdAt) >= since).length,
        answered: answers.length,
        cardUsers: new Set(cards.map((c) => String(c.user))).size,
        cards: cards.length,
        cardReviews: cards.reduce((s, c) => s + (c.reviews || 0), 0),
        assessmentsStarted: assessments.length,
        assessmentsFinished: assessments.filter((l) => l.every((b) => b.status === "finished")).length,
      },
      flagged, openReports: reports.length, flagMin: FLAG_MIN,
    });
  }));

  router.get("/admin/questions", authenticateAdmin, wrap(async (req, res) => {
    const q = req.query || {};
    const docs = await UsmleQuestion.find({}).select("qid step system topic subject difficulty active stats options correctAnswer questionText coverageConcept updatedAt").lean();
    const reports = await openReportCounts();
    let rows = docs.map((d) => ({
      id: d.qid, system: d.system, systemName: nameOf(SYSTEMS, d.system), topic: d.topic, topicName: nameOf(TOPICS, d.topic),
      subject: d.subject, subjectName: nameOf(SUBJECTS, d.subject), difficulty: d.difficulty, active: d.active !== false,
      concept: d.coverageConcept || "", lead: leadOf(d.questionText), answer: d.correctAnswer, updatedAt: d.updatedAt,
      openReports: reports.get(d.qid) || 0, ...itemStats(d),
    }));
    if (q.system) rows = rows.filter((r) => r.system === q.system);
    if (q.topic) rows = rows.filter((r) => r.topic === q.topic);
    if (q.subject) rows = rows.filter((r) => r.subject === q.subject);
    if (q.difficulty) rows = rows.filter((r) => r.difficulty === q.difficulty);
    if (q.status === "active") rows = rows.filter((r) => r.active);
    if (q.status === "hidden") rows = rows.filter((r) => !r.active);
    if (q.status === "flagged") rows = rows.filter((r) => r.flags.length);
    if (q.status === "reported") rows = rows.filter((r) => r.openReports);
    if (q.flag) rows = rows.filter((r) => r.flags.includes(q.flag));
    const search = String(q.q || "").trim().toLowerCase();
    if (search) rows = rows.filter((r) => [r.id, r.concept, r.lead, r.answer, r.topicName].join(" ").toLowerCase().includes(search));
    const sorts = {
      id: (a, b) => a.id.localeCompare(b.id),
      answered: (a, b) => b.answered - a.answered,
      hardest: (a, b) => (a.pctCorrect ?? 101) - (b.pctCorrect ?? 101),
      easiest: (a, b) => (b.pctCorrect ?? -1) - (a.pctCorrect ?? -1),
      slowest: (a, b) => (b.avgTimeSec ?? -1) - (a.avgTimeSec ?? -1),
      newest: (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
    };
    rows.sort(sorts[q.sort] || ((a, b) => b.openReports - a.openReports || b.flags.length - a.flags.length || a.id.localeCompare(b.id)));
    const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 50));
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    res.json({ total: rows.length, page, pages: Math.max(1, Math.ceil(rows.length / limit)), questions: rows.slice((page - 1) * limit, page * limit) });
  }));

  async function adminQuestion(qid) {
    const d = await UsmleQuestion.findOne({ qid: String(qid) }).lean();
    if (!d) throw httpError(404, "Question not found.");
    const reports = UsmleReport ? await UsmleReport.find({ qid: d.qid }).sort({ createdAt: -1 }).limit(50).lean() : [];
    const byId = new Map((labs.tests || []).map((x) => [x.id, x]));
    return {
      question: fromDoc(d), active: d.active !== false, updatedAt: d.updatedAt, createdAt: d.createdAt,
      systemName: nameOf(SYSTEMS, d.system), topicName: nameOf(TOPICS, d.topic), subjectName: nameOf(SUBJECTS, d.subject),
      stats: itemStats(d),
      labs: (d.labs || []).map((l) => {
        const e = byId.get(l.test);
        const flag = e && typeof l.value === "number" ? (e.high != null && l.value > e.high ? "high" : e.low != null && l.value < e.low ? "low" : null) : null;
        return { test: l.test, name: e?.name || l.test, value: l.value, unit: e?.unit || "", range: e?.display || "", flag };
      }),
      reports: reports.map((r) => ({ id: String(r._id), reason: r.reason, message: r.message, status: r.status, createdAt: r.createdAt })),
    };
  }
  router.get("/admin/questions/:qid", authenticateAdmin, wrap(async (req, res) => res.json(await adminQuestion(req.params.qid))));

  // Edit a live question. The edited question must pass the same checks as an upload.
  router.put("/admin/questions/:qid", authenticateAdmin, wrap(async (req, res) => {
    const d = await UsmleQuestion.findOne({ qid: String(req.params.qid) }).lean();
    if (!d) throw httpError(404, "Question not found.");
    const b = req.body || {};
    const q = fromDoc(d);
    for (const k of ["questionText", "correctAnswer", "educationalObjective", "difficulty", "coverageConcept", "system", "topic", "subject"]) if (typeof b[k] === "string") q[k] = b[k].trim();
    if (Array.isArray(b.options)) q.options = b.options.map((o) => String(o).trim());
    if (b.explanation && typeof b.explanation === "object") {
      if (typeof b.explanation.correct === "string") q.explanation.correct = b.explanation.correct.trim();
      if (b.explanation.wrong && typeof b.explanation.wrong === "object") q.explanation.wrong = Object.fromEntries(Object.entries(b.explanation.wrong).map(([k, v]) => [String(k).trim(), String(v).trim()]));
      if ("table" in b.explanation) { if (b.explanation.table) q.explanation.table = b.explanation.table; else delete q.explanation.table; }
    }
    if (b.smartCard && typeof b.smartCard === "object") q.smartCard = { front: String(b.smartCard.front || "").trim(), back: String(b.smartCard.back || "").trim() };
    if (Array.isArray(b.labs)) q.labs = b.labs.map((l) => ({ test: String(l.test), value: Number(l.value) }));
    if (Array.isArray(b.distractorNotes)) q.distractorNotes = b.distractorNotes.map(String);
    // Options renamed: carry the wrong-option explanations and notes across by position.
    if (Array.isArray(b.options) && !b.explanation?.wrong) {
      const oldWrong = fromDoc(d).explanation.wrong;
      q.explanation.wrong = Object.fromEntries(q.options.map((o, k) => [o, oldWrong[d.options[k]]]).filter(([o]) => o !== q.correctAnswer));
    }
    if (Array.isArray(b.options) && !Array.isArray(b.distractorNotes)) {
      q.distractorNotes = (d.distractorNotes || []).map((n) => {
        const k = d.options.findIndex((o) => String(n).startsWith(o + " - "));
        return k >= 0 ? q.options[k] + String(n).slice(d.options[k].length) : n;
      });
    }
    const r = data.check(q);
    if (r.errors.length) throw httpError(400, "The edit doesn't pass the question checks.", { errors: r.errors, warnings: r.warnings });
    const answerChanged = q.correctAnswer !== d.correctAnswer || q.options.join("\u0001") !== d.options.join("\u0001");
    const doc = toDoc(q);
    delete doc.active;
    const update = { $set: { ...doc, qc: { ...(d.qc || {}), editedByAdminAt: now().toISOString() } } };
    if (answerChanged) update.$set.stats = { answered: 0, correct: 0, choices: q.options.map(() => 0), timeMs: 0 };
    await UsmleQuestion.updateOne({ _id: d._id }, update);
    cache.clear();
    res.json({ ...(await adminQuestion(q.id)), warnings: r.warnings, statsReset: answerChanged });
  }));

  router.put("/admin/questions/:qid/status", authenticateAdmin, wrap(async (req, res) => {
    if (typeof req.body?.active !== "boolean") throw httpError(400, "Send { active: true } or { active: false }.");
    const d = await UsmleQuestion.findOneAndUpdate({ qid: String(req.params.qid) }, { $set: { active: req.body.active } }, { returnDocument: "after" }).lean();
    if (!d) throw httpError(404, "Question not found.");
    cache.clear();
    res.json({ id: d.qid, active: d.active !== false });
  }));

  router.get("/admin/reports", authenticateAdmin, wrap(async (req, res) => {
    if (!UsmleReport) return res.json({ reports: [], counts: { open: 0, resolved: 0, dismissed: 0 } });
    const status = ["open", "resolved", "dismissed"].includes(req.query.status) ? req.query.status : "open";
    const all = await UsmleReport.find({}).sort({ createdAt: -1 }).limit(1000).lean();
    const list = all.filter((r) => r.status === status).slice(0, 200);
    const qs = await UsmleQuestion.find({ qid: { $in: [...new Set(list.map((r) => r.qid))] } }).select("qid system topic questionText correctAnswer active").lean();
    const qmap = new Map(qs.map((x) => [x.qid, x]));
    let people = new Map();
    if (User && list.length) {
      const users = await User.find({ _id: { $in: [...new Set(list.map((r) => String(r.user)))] } }).select("fullName email").lean();
      people = new Map(users.map((u) => [String(u._id), u]));
    }
    res.json({
      counts: { open: all.filter((r) => r.status === "open").length, resolved: all.filter((r) => r.status === "resolved").length, dismissed: all.filter((r) => r.status === "dismissed").length },
      reports: list.map((r) => {
        const qq = qmap.get(r.qid);
        const u = people.get(String(r.user));
        return {
          id: String(r._id), qid: r.qid, reason: r.reason, message: r.message, status: r.status, adminNote: r.adminNote,
          createdAt: r.createdAt, resolvedAt: r.resolvedAt,
          student: u ? { name: u.fullName || "", email: u.email || "" } : null,
          question: qq ? { topicName: nameOf(TOPICS, qq.topic), systemName: nameOf(SYSTEMS, qq.system), lead: leadOf(qq.questionText), answer: qq.correctAnswer, active: qq.active !== false } : null,
        };
      }),
    });
  }));
  router.put("/admin/reports/:id", authenticateAdmin, wrap(async (req, res) => {
    if (!UsmleReport || !isId(req.params.id)) throw httpError(404, "Report not found.");
    const status = req.body?.status;
    if (!["open", "resolved", "dismissed"].includes(status)) throw httpError(400, "Status must be open, resolved or dismissed.");
    const set = { status, resolvedAt: status === "open" ? null : now() };
    if (typeof req.body.adminNote === "string") set.adminNote = req.body.adminNote.slice(0, 1000);
    const r = await UsmleReport.findOneAndUpdate({ _id: req.params.id }, { $set: set }, { returnDocument: "after" }).lean();
    if (!r) throw httpError(404, "Report not found.");
    res.json({ id: String(r._id), status: r.status });
  }));

  // ---------- Students ----------
  router.use(authenticate);

  // "Report a problem" under an explanation. One open report per student per question.
  router.post("/reports", wrap(async (req, res) => {
    if (!UsmleReport) throw httpError(503, "Reports aren't available right now.");
    const b = req.body || {};
    if (!REPORT_REASONS.includes(b.reason)) throw httpError(400, "Pick what's wrong with the question.");
    const message = String(b.message || "").trim().slice(0, 1000);
    if (b.reason === "other" && !message) throw httpError(400, "Tell us what's wrong.");
    const q = await UsmleQuestion.findOne({ qid: String(b.qid || "") }).select("_id qid").lean();
    if (!q) throw httpError(404, "Question not found.");
    const seen = await UsmleAnswer.findOne({ user: req.userId, q: q._id }).select("attempts").lean();
    if (!seen || !seen.attempts) throw httpError(409, "Answer the question before reporting it.");
    const before = await UsmleReport.findOneAndUpdate(
      { user: req.userId, q: q._id, status: "open" },
      { $set: { reason: b.reason, message, qid: q.qid } },
      { upsert: true, returnDocument: "before" },
    );
    res.status(before ? 200 : 201).json({ ok: true, updated: Boolean(before) });
  }));

  router.get("/labs", (_req, res) => res.json(labs));

  router.get("/overview", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const user = req.userId;
    const { qs, answers } = await userState(user, step);
    const inBank = new Set(qs.map((q) => String(q._id)));
    const used = answers.filter((a) => inBank.has(String(a.q)));
    const first = (s) => used.filter((a) => a.firstStatus === s).length;
    const correct = first("correct"), incorrect = first("incorrect"), omitted = first("omitted");
    const [active, cards, assessments, notebook, readDocs] = await Promise.all([
      UsmleTest.find({ user, step, kind: "practice", status: "active" }).sort({ updatedAt: -1 }).limit(20).lean(),
      UsmleCard.find({ user, step }).select("due").lean(),
      UsmleTest.find({ user, step, kind: "assessment" }).select("assessment block status score createdAt").lean(),
      UsmleNote ? UsmleNote.find({ user, step }).select("note tableSaved objectiveSaved").lean() : [],
      readingDocs(user, step),
    ]);
    const read = readingSummary(readDocs);
    const bySubject = Object.entries(groupBy(used.filter((a) => a.firstStatus !== "pending"), "subject"))
      .map(([id, l]) => ({ id, name: nameOf(SUBJECTS, id), answered: l.length, pct: pct(l.filter((a) => a.firstStatus === "correct").length, l.length) }))
      .filter((s) => s.answered >= 5)
      .sort((a, b) => a.pct - b.pct);
    const r = active[0];
    const need = assessment.blocks * assessment.perBlock;
    const forms = Object.values(groupBy(assessments, "assessment"));
    const open = forms.find((f) => f.some((b) => b.status === "active"));
    const done = forms.filter((f) => f.every((b) => b.status === "finished")).sort((a, b) => new Date(b[0].createdAt) - new Date(a[0].createdAt));
    res.json({
      step, steps: STEP_LIST,
      bank: qs.length, used: used.length, unused: qs.length - used.length,
      correct, incorrect, omitted, correctPct: pct(correct, correct + incorrect + omitted),
      resume: r ? { id: String(r._id), label: r.label, mode: r.mode, total: r.items.length, answered: r.items.filter((x) => x.answer !== null).length, current: r.current || 0 } : null,
      paused: active.length,
      coToDo: active.filter((t) => t.coCode).length,
      cardsDue: cards.filter((c) => new Date(c.due) <= now()).length,
      cardsTotal: cards.length,
      notebook: notebook.filter(hasContent).length + readDocs.reduce((n, d) => n + new Set((d.highlights || []).map((h) => h.section)).size, 0),
      reading: reading.systems.size ? { systems: read.systems.length, sections: read.systems.reduce((n, s) => n + s.sections, 0), done: read.systems.reduce((n, s) => n + s.done, 0), resume: read.resume } : null,
      weakestSubject: bySubject[0] || null,
      assessment: {
        size: need, blocks: assessment.blocks, perBlock: assessment.perBlock, minutesPerBlock: assessment.minutesPerBlock,
        available: qs.length - used.length >= need,
        open: open ? { id: String(open[0].assessment), blocksDone: open.filter((b) => b.status === "finished").length } : null,
        last: done[0] ? { id: String(done[0][0].assessment), pct: pct(done[0].reduce((s, b) => s + (b.score?.correct || 0), 0), done[0].reduce((s, b) => s + (b.score?.total || 0), 0)) } : null,
        taken: done.length,
      },
    });
  }));

  router.get("/taxonomy", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const { qs, rec, answers } = await userState(req.userId, step);
    const bySys = groupBy(qs, "system"), byTop = groupBy(qs, "topic"), bySub = groupBy(qs, "subject");
    const topicSubjects = (id) =>
      Object.entries(groupBy(byTop[id] || [], "subject")).sort((a, b) => b[1].length - a[1].length).slice(0, 2).map(([s]) => nameOf(SUBJECTS, s));
    const weakest = Object.entries(groupBy(answers.filter((a) => a.firstStatus && a.firstStatus !== "pending"), "topic"))
      .map(([id, l]) => ({ id, name: nameOf(TOPICS, id), system: TOPICS.get(id)?.system, answered: l.length, pct: pct(l.filter((a) => a.firstStatus === "correct").length, l.length) }))
      .filter((t) => t.answered >= 3 && TOPICS.has(t.id))
      .sort((a, b) => a.pct - b.pct || b.answered - a.answered)
      .slice(0, 3)
      .map((t) => ({ ...t, counts: counts(byTop[t.id] || [], rec) }));
    res.json({
      step, groups: taxonomy.groups, pools: counts(qs, rec),
      systems: taxonomy.systems.map((s) => ({
        id: s.id, name: s.name, group: s.group, counts: counts(bySys[s.id] || [], rec),
        topics: s.topics.map((t) => ({ id: t.id, name: t.name, counts: counts(byTop[t.id] || [], rec), subjects: topicSubjects(t.id) })),
      })),
      subjects: taxonomy.subjects.map((s) => ({ id: s.id, name: s.name, counts: counts(bySub[s.id] || [], rec) })),
      weakest,
    });
  }));

  // A block made from questions the student has already answered (from the exam-habits audit).
  const REVIEW_LABELS = { rushed: "Review: rushed misses", overthought: "Review: overthought misses", changed: "Review: right answers I changed", co: "Review: my Co-Block misses" };
  async function createReviewBlock(req, res, b, step, mode) {
    const qids = strList(b.qids, 80);
    if (!qids.length) throw httpError(400, "No questions to review.");
    const found = await UsmleQuestion.find({ qid: { $in: qids }, step }).select("_id qid system topic subject").lean();
    const seen = await UsmleAnswer.find({ user: req.userId, q: { $in: found.map((q) => q._id) } }).select("q attempts").lean();
    const ok = new Set(seen.filter((a) => a.attempts > 0).map((a) => String(a.q)));
    const picked = shuffle(found.filter((q) => ok.has(String(q._id))), random).slice(0, 40);
    if (!picked.length) throw httpError(400, "No questions to review.", { reason: "empty" });
    const test = await UsmleTest.create({
      user: req.userId, step, mode, kind: "practice", label: REVIEW_LABELS[b.label] || "Review block", filters: { by: "qids" },
      items: picked.map(itemOf), timeLimitMs: mode === "timed" ? picked.length * SEC_PER_Q * 1000 : null, startedAt: now(),
    });
    res.status(201).json(await publicTest(test.toObject ? test.toObject() : test));
  }

  // "Try a twin question": one unseen question on the same topic, closest in concept to the one missed.
  async function createTwinBlock(req, res, b, step) {
    const fields = "_id qid system topic subject coverageConcept correctAnswer educationalObjective";
    const src = await UsmleQuestion.findOne({ qid: String(b.qid || ""), step }).select(fields).lean();
    if (!src) throw httpError(404, "Question not found.");
    const seen = await UsmleAnswer.findOne({ user: req.userId, q: src._id }).select("attempts").lean();
    if (!seen || !(seen.attempts > 0)) throw httpError(409, "Answer this question first.");
    const { qs, rec } = await userState(req.userId, step);
    const unused = qs.filter((q) => String(q._id) !== String(src._id) && inPool(rec.get(String(q._id)), "unused"));
    let pool = unused.filter((q) => q.topic === src.topic);
    if (!pool.length) pool = unused.filter((q) => q.system === src.system && q.subject === src.subject);
    if (!pool.length) throw httpError(400, "You've used every question on this topic.", { reason: "no_twin" });
    const full = await UsmleQuestion.find({ _id: { $in: pool.map((q) => q._id) } }).select(fields).lean();
    const key = keyWords(`${src.coverageConcept} ${src.correctAnswer} ${src.educationalObjective}`);
    const score = (q) => [...keyWords(`${q.coverageConcept} ${q.correctAnswer} ${q.educationalObjective}`)].filter((w) => key.has(w)).length;
    const twin = shuffle(full, random).map((q) => ({ q, s: score(q) })).sort((x, y) => y.s - x.s)[0].q;
    let back = null;
    if (b.back && isId(b.back.testId) && Number.isInteger(b.back.index) && b.back.index >= 0) {
      const from = await UsmleTest.findOne({ _id: b.back.testId, user: req.userId }).select("_id items").lean();
      if (from && b.back.index < from.items.length) back = { testId: String(from._id), index: b.back.index };
    }
    const test = await UsmleTest.create({
      user: req.userId, step, mode: "tutor", kind: "practice", label: `Twin question · ${nameOf(TOPICS, twin.topic)}`,
      filters: { by: "twin", of: src.qid, back }, items: [itemOf(twin)], timeLimitMs: null, startedAt: now(),
    });
    await markPending(req.userId, step, [twin]);
    res.status(201).json(await publicTest(test.toObject ? test.toObject() : test));
  }

  router.post("/tests", wrap(async (req, res) => {
    const b = req.body || {};
    const step = stepOf(b.step);
    if (b.by === "twin") return createTwinBlock(req, res, b, step);
    const mode = MODES.includes(b.mode) ? b.mode : null;
    if (!mode) throw httpError(400, "Choose tutor or timed mode.");
    if (b.by === "qids") return createReviewBlock(req, res, b, step, mode);
    const pool = POOLS.includes(b.pool) ? b.pool : "unused";
    const by = BY.includes(b.by) ? b.by : "system";
    const sel = {
      systems: strList(b.systems).filter((id) => SYSTEMS.has(id)),
      topics: strList(b.topics, 400).filter((id) => TOPICS.has(id)),
      subjects: strList(b.subjects).filter((id) => SUBJECTS.has(id)),
    };
    let match;
    if (by === "system") {
      if (!sel.systems.length && !sel.topics.length) throw httpError(400, "Pick at least one system or topic.");
      match = (q) => sel.systems.includes(q.system) || sel.topics.includes(q.topic);
    } else if (by === "subject") {
      if (!sel.subjects.length) throw httpError(400, "Pick at least one subject.");
      match = (q) => sel.subjects.includes(q.subject) && (!sel.systems.length || sel.systems.includes(q.system));
    } else {
      if (!sel.topics.length) throw httpError(400, "Pick at least one topic.");
      match = (q) => sel.topics.includes(q.topic);
    }
    const n = Math.max(1, Math.min(40, parseInt(b.count, 10) || 10));
    const { qs, rec } = await userState(req.userId, step);
    const candidates = qs.filter(match).filter((q) => inPool(rec.get(String(q._id)), pool));
    if (!candidates.length) throw httpError(400, "No questions match. Try another question pool or add more topics.", { reason: "empty" });
    const picked = shuffle(candidates, random).slice(0, n);
    const test = await UsmleTest.create({
      user: req.userId, step, mode, kind: "practice", label: labelFor(by, pool, sel), filters: { by, pool, ...sel },
      items: picked.map(itemOf), timeLimitMs: mode === "timed" ? picked.length * SEC_PER_Q * 1000 : null, startedAt: now(),
    });
    await markPending(req.userId, step, picked);
    res.status(201).json(await publicTest(test.toObject ? test.toObject() : test));
  }));

  router.get("/tests", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const list = await UsmleTest.find({ user: req.userId, step, kind: "practice" }).sort({ createdAt: -1 }).limit(200).lean();
    const tests = list.map((t) => ({
      id: String(t._id), mode: t.mode, label: t.label, status: t.status, total: t.items.length,
      answered: t.items.filter((x) => x.answer !== null && x.answer !== undefined).length,
      correct: t.status === "finished" ? t.score?.correct || 0 : null,
      pct: t.status === "finished" ? pct(t.score?.correct || 0, t.items.length) : null,
      timeUsedMs: t.timeUsedMs || 0, createdAt: t.createdAt || t.startedAt, finishedAt: t.finishedAt, coCode: t.coCode || null,
    }));
    res.json({
      tests,
      counts: { all: tests.length, tutor: tests.filter((t) => t.mode === "tutor").length, timed: tests.filter((t) => t.mode === "timed").length, paused: tests.filter((t) => t.status === "active").length },
    });
  }));

  router.get("/tests/:id", wrap(async (req, res) => res.json(await publicTest(await loadTest(req)))));

  router.put("/tests/:id/items/:index", wrap(async (req, res) => {
    const test = await loadTest(req);
    const i = Number(req.params.index);
    if (!Number.isInteger(i) || i < 0 || i >= test.items.length) throw httpError(400, "No such question in this block.");
    const it = test.items[i];
    const b = req.body || {};
    const set = { current: i };
    const inc = {};
    if (typeof b.timeMs === "number" && b.timeMs > 0 && test.status === "active") {
      const d = Math.round(Math.min(b.timeMs, MAX_ITEM_MS));
      inc[`items.${i}.timeMs`] = d;
      inc.timeUsedMs = d;
    }
    if (typeof b.marked === "boolean") set[`items.${i}.marked`] = b.marked;
    const noteText = typeof b.note === "string" ? b.note.slice(0, 2000) : null;
    if (noteText !== null) set[`items.${i}.note`] = noteText;
    if (Array.isArray(b.strikes)) set[`items.${i}.strikes`] = [...new Set(b.strikes.filter((n) => Number.isInteger(n) && n >= 0 && n < 5))];
    if (Array.isArray(b.highlights)) {
      set[`items.${i}.highlights`] = b.highlights
        .filter((h) => h && Number.isInteger(h.start) && Number.isInteger(h.end) && h.start >= 0 && h.end > h.start && h.end <= 6000)
        .slice(0, 60)
        .map((h) => ({ start: h.start, end: h.end }));
    }
    let answering = false, q = null;
    const filter = { _id: test._id, user: req.userId };
    if ("answer" in b) {
      if (test.status !== "active") throw httpError(409, "This block is finished.");
      q = await UsmleQuestion.findById(it.q).lean();
      if (!q) throw httpError(404, "This question has been removed.");
      const a = b.answer;
      if (a !== null && !(Number.isInteger(a) && a >= 0 && a < q.options.length)) throw httpError(400, "Pick one of the options.");
      if (test.mode === "tutor") {
        if (a === null) throw httpError(400, "Pick one of the options.");
        if (it.answer !== null && it.answer !== undefined) throw httpError(409, "You already answered this question.");
        answering = true;
        filter[`items.${i}.answer`] = null;
        // The first option the student clicked before submitting (sent by the page).
        const fp = Number.isInteger(b.firstPick) && b.firstPick >= 0 && b.firstPick < q.options.length ? b.firstPick : a;
        set[`items.${i}.firstPick`] = fp;
        set[`items.${i}.changes`] = fp === a ? 0 : 1;
      } else if (a !== null) {
        const prev = it.answer === undefined ? null : it.answer;
        if (it.firstPick === null || it.firstPick === undefined) set[`items.${i}.firstPick`] = prev !== null ? prev : a;
        if (prev !== null && prev !== a) inc[`items.${i}.changes`] = 1;
      }
      filter.status = "active";
      set[`items.${i}.answer`] = a;
      set[`items.${i}.correct`] = a === null ? null : a === q.options.indexOf(q.correctAnswer);
      set[`items.${i}.answeredAt`] = a === null ? null : now();
    }
    const update = { $set: set };
    if (Object.keys(inc).length) update.$inc = inc;
    const saved = await UsmleTest.findOneAndUpdate(filter, update, { returnDocument: "after" }).lean();
    if (!saved) throw httpError(409, answering ? "You already answered this question." : "This block is finished.");
    if (typeof b.marked === "boolean") await UsmleAnswer.updateOne({ user: req.userId, q: it.q }, { $set: { marked: b.marked } });
    if (noteText !== null && UsmleNote) await saveNote(req.userId, it, { note: noteText });
    if (answering && test.kind === "practice") await recordAnswer(req.userId, saved.items[i], q);
    const full = await publicTest(saved);
    res.json({ item: full.items[i], current: saved.current, timeUsedMs: saved.timeUsedMs || 0, remainingMs: full.remainingMs, answered: full.answered });
  }));

  router.post("/tests/:id/finish", wrap(async (req, res) => {
    const test = await loadTest(req);
    if (test.status === "finished") return res.json(await publicTest(test));
    const qmap = await loadQuestions(test.items.map((x) => x.q));
    let correct = 0;
    const items = test.items.map((x) => {
      const it = { ...x };
      const q = qmap.get(String(it.q));
      if (q && it.answer !== null && it.answer !== undefined) {
        it.correct = it.answer === q.options.indexOf(q.correctAnswer);
        if (it.correct) correct++;
      }
      return it;
    });
    const saved = await UsmleTest.findOneAndUpdate(
      { _id: test._id, user: req.userId, status: "active" },
      { $set: { status: "finished", finishedAt: now(), items, score: { correct, total: items.length } } },
      { returnDocument: "after" },
    ).lean();
    if (!saved) return res.json(await publicTest(await loadTest(req)));
    for (const it of saved.items) {
      const q = qmap.get(String(it.q));
      if (!q) continue;
      if (test.mode === "tutor" && test.kind === "practice" && it.answer !== null && it.answer !== undefined) continue; // recorded when answered
      await recordAnswer(req.userId, it, q);
    }
    res.json(await publicTest(saved));
  }));

  router.get("/performance", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const { qs, answers } = await userState(req.userId, step);
    const done = answers.filter((a) => a.firstStatus && a.firstStatus !== "pending");
    const n = (s) => done.filter((a) => a.firstStatus === s).length;
    const correct = n("correct"), incorrect = n("incorrect"), omitted = n("omitted");
    const timed = done.filter((a) => a.firstStatus !== "omitted" && a.firstTimeMs);
    const area = (key, map) =>
      Object.entries(groupBy(done, key))
        .map(([id, l]) => ({ id, name: nameOf(map, id), answered: l.length, correct: l.filter((a) => a.firstStatus === "correct").length }))
        .map((x) => ({ ...x, pct: pct(x.correct, x.answered) }))
        .sort((a, b) => a.pct - b.pct || b.answered - a.answered);
    const finished = await UsmleTest.find({ user: req.userId, step, kind: "practice", status: "finished" }).sort({ finishedAt: -1 }).limit(6).lean();
    res.json({
      step, bank: qs.length, used: answers.length,
      correct, incorrect, omitted, correctPct: pct(correct, correct + incorrect + omitted),
      avgTimeSec: timed.length ? Math.round(timed.reduce((s, a) => s + a.firstTimeMs, 0) / timed.length / 1000) : null,
      trend: finished.reverse().map((t) => ({ id: String(t._id), label: t.label, mode: t.mode, date: t.finishedAt, pct: pct(t.score?.correct || 0, t.items.length) })),
      bySystem: area("system", SYSTEMS), bySubject: area("subject", SUBJECTS), byTopic: area("topic", TOPICS),
    });
  }));

  // ---------- Exam habits: answer changes and pace over the last few blocks ----------
  const RUSHED_MS = 25000, OVERTHOUGHT_MS = 110000;
  router.get("/insights", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const n = Math.max(1, Math.min(20, parseInt(req.query.blocks, 10) || 5));
    const tests = await UsmleTest.find({ user: req.userId, step, kind: "practice", status: "finished" }).sort({ finishedAt: -1 }).limit(n).lean();
    const items = tests.flatMap((t) => t.items.map((it) => ({ ...it, mode: t.mode })));
    const qmap = await loadQuestions(items.map((it) => it.q));
    const out = { blocks: tests.length, timedBlocks: tests.filter((t) => t.mode === "timed").length, questions: items.length, rightToWrong: [], wrongToRight: [], wrongToWrong: [], rushed: [], overthought: [], correctTimes: [], answeredTimes: [] };
    for (const it of items) {
      const q = qmap.get(String(it.q));
      if (!q || it.answer === null || it.answer === undefined) continue;
      const ci = q.options.indexOf(q.correctAnswer);
      const ms = it.timeMs || 0;
      out.answeredTimes.push(ms);
      if (it.answer === ci) out.correctTimes.push(ms);
      else if (ms > 0 && ms < RUSHED_MS) out.rushed.push(q.qid);
      else if (ms > OVERTHOUGHT_MS) out.overthought.push(q.qid);
      const fp = it.firstPick;
      if (fp === null || fp === undefined || fp === it.answer) continue;
      if (fp === ci) out.rightToWrong.push(q.qid);
      else if (it.answer === ci) out.wrongToRight.push(q.qid);
      else out.wrongToWrong.push(q.qid);
    }
    const avg = (l) => (l.length ? Math.round(l.reduce((s, x) => s + x, 0) / l.length / 1000) : null);
    const switches = out.rightToWrong.length + out.wrongToRight.length + out.wrongToWrong.length;
    res.json({
      blocks: out.blocks, timedBlocks: out.timedBlocks, questions: out.questions,
      changes: {
        total: switches,
        rightToWrong: out.rightToWrong.length, wrongToRight: out.wrongToRight.length, wrongToWrong: out.wrongToWrong.length,
        net: out.wrongToRight.length - out.rightToWrong.length,
        rightToWrongIds: [...new Set(out.rightToWrong)],
      },
      pace: {
        targetSec: SEC_PER_Q, rushedUnderSec: RUSHED_MS / 1000, overthoughtOverSec: OVERTHOUGHT_MS / 1000,
        avgSec: avg(out.answeredTimes), correctAvgSec: avg(out.correctTimes), correct: out.correctTimes.length,
        rushed: [...new Set(out.rushed)], overthought: [...new Set(out.overthought)],
      },
    });
  }));

  // ---------- Notebook: notes, saved explanation tables and saved objectives ----------
  const NOTE_TYPES = ["all", "notes", "tables", "objectives", "highlights"];
  router.get("/notebook", wrap(async (req, res) => {
    const empty = { entries: [], counts: { all: 0, notes: 0, tables: 0, objectives: 0, highlights: 0 }, bySystem: [] };
    if (!UsmleNote) return res.json(empty);
    const step = stepOf(req.query.step);
    const user = req.userId;
    const [tests, notes] = await Promise.all([
      UsmleTest.find({ user, step }).sort({ createdAt: -1 }).select("_id mode kind status assessment items.q items.qid items.system items.topic items.note items.answer").lean(),
      UsmleNote.find({ user, step }).lean(),
    ]);
    // Notes written in blocks before the notebook existed.
    const have = new Set(notes.map((n) => String(n.q)));
    for (const tt of tests) for (const it of tt.items) {
      if (!String(it.note || "").trim() || have.has(String(it.q))) continue;
      have.add(String(it.q));
      const doc = await UsmleNote.findOneAndUpdate({ user, q: it.q }, { $set: { note: it.note, qid: it.qid, system: it.system, topic: it.topic, step } }, { upsert: true, returnDocument: "after" }).lean();
      notes.push(doc);
    }
    // Where each question can be opened with its explanation showing.
    const assessDone = new Set(Object.entries(groupBy(tests.filter((x) => x.kind === "assessment"), "assessment")).filter(([, l]) => l.every((b) => b.status === "finished")).map(([id]) => id));
    const where = new Map();
    for (const tt of tests) {
      tt.items.forEach((it, index) => {
        const k = String(it.q);
        if (where.has(k)) return;
        const shown = tt.kind === "assessment" ? assessDone.has(String(tt.assessment)) : tt.status === "finished" || (tt.mode === "tutor" && it.answer !== null && it.answer !== undefined);
        if (shown) where.set(k, { testId: String(tt._id), index });
      });
    }
    const qmap = await loadQuestions(notes.map((n) => n.q));
    let entries = notes.filter(hasContent).map((n) => {
      const q = qmap.get(String(n.q));
      if (!q) return null;
      const table = n.tableSaved ? q.explanation?.table || null : null;
      const objective = n.objectiveSaved ? q.educationalObjective || "" : "";
      return {
        qid: q.qid, system: q.system, systemName: nameOf(SYSTEMS, q.system), topic: q.topic, topicName: nameOf(TOPICS, q.topic),
        updatedAt: n.updatedAt || n.createdAt, note: n.note || "", table, objective, lead: leadOf(q.questionText),
        open: where.get(String(n.q)) || null,
        kinds: { note: Boolean(String(n.note || "").trim()), table: Boolean(table), objective: Boolean(objective) },
      };
    }).filter(Boolean);
    // Passages highlighted while reading a system: one entry for each section.
    for (const d of await readingDocs(user, step)) {
      const sys = reading.systems.get(d.system);
      for (const [section, list] of Object.entries(groupBy(d.highlights || [], "section"))) {
        const sec = sys?.doc.sections.find((s) => s.id === section);
        const sorted = [...list].sort((a, b) => (sys?.order.get(a.leaf) ?? 0) - (sys?.order.get(b.leaf) ?? 0) || a.start - b.start);
        entries.push({
          rid: `${d.system}:${section}`, reading: true, system: d.system, systemName: nameOf(SYSTEMS, d.system), topic: sec?.topic || null, topicName: sec?.title || "Reading",
          updatedAt: new Date(Math.max(...list.map((h) => new Date(h.at || 0).getTime()))), note: "", table: null, objective: "", lead: "",
          highlights: sorted.map((h) => ({ id: h.hid, text: h.text })), open: sec ? { system: d.system, section } : null,
          kinds: { note: false, table: false, objective: false, highlight: true },
        });
      }
    }
    const search = String(req.query.q || "").trim().toLowerCase();
    if (search) {
      const words = search.split(/\s+/);
      entries = entries.filter((e) => {
        const hay = [e.qid, e.note, e.systemName, e.topicName, e.objective, e.lead, ...(e.table ? [...e.table.columns, ...e.table.rows.flat()] : []), ...(e.highlights || []).map((h) => h.text)].join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      });
    }
    const type = NOTE_TYPES.includes(req.query.type) ? req.query.type : "all";
    const system = SYSTEMS.has(req.query.system) ? req.query.system : "";
    const ofType = (l, ty) => (ty === "all" ? l : l.filter((e) => e.kinds[{ notes: "note", tables: "table", objectives: "objective", highlights: "highlight" }[ty]]));
    const inSystem = system ? entries.filter((e) => e.system === system) : entries;
    const counts = Object.fromEntries(NOTE_TYPES.map((ty) => [ty, ofType(inSystem, ty).length]));
    const bySystem = Object.entries(groupBy(ofType(entries, type), "system"))
      .map(([id, l]) => ({ id, name: nameOf(SYSTEMS, id), count: l.length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    let list = ofType(inSystem, type);
    list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    if (req.query.sort === "oldest") list = list.reverse();
    res.json({ entries: list, counts, bySystem, total: entries.length });
  }));

  router.put("/notebook/:qid", wrap(async (req, res) => {
    if (!UsmleNote) throw httpError(503, "The notebook isn't available right now.");
    const q = await UsmleQuestion.findOne({ qid: String(req.params.qid) }).select("_id qid step system topic explanation").lean();
    if (!q) throw httpError(404, "Question not found.");
    const [existing, seen] = await Promise.all([
      UsmleNote.findOne({ user: req.userId, q: q._id }).select("_id").lean(),
      UsmleAnswer.findOne({ user: req.userId, q: q._id }).select("attempts").lean(),
    ]);
    if (!existing && !(seen && seen.attempts > 0)) throw httpError(409, "Answer the question before saving it to your notebook.");
    const b = req.body || {};
    const fields = { step: q.step || "step1" };
    if (typeof b.note === "string") fields.note = b.note.slice(0, 2000);
    if (typeof b.tableSaved === "boolean") {
      if (b.tableSaved && !q.explanation?.table) throw httpError(400, "This explanation has no table to save.");
      fields.tableSaved = b.tableSaved;
    }
    if (typeof b.objectiveSaved === "boolean") fields.objectiveSaved = b.objectiveSaved;
    const doc = await saveNote(req.userId, { q: q._id, qid: q.qid, system: q.system, topic: q.topic }, fields);
    const kept = hasContent(doc);
    res.json({ qid: q.qid, note: kept ? doc.note || "" : "", saved: { table: kept && Boolean(doc.tableSaved), objective: kept && Boolean(doc.objectiveSaved) }, removed: !kept });
  }));

  // ---------- Read by system: integrated notes, reading progress and highlights ----------
  const READ_MAX_HL = 300; // highlights a student can keep in one system
  const READ_MAX_TEXT = 600; // longest single highlight, in characters
  async function readingDocs(user, step) {
    return UsmleReading ? UsmleReading.find({ user, step }).lean() : [];
  }
  function readingSummary(docs) {
    const mine = new Map(docs.map((d) => [d.system, d]));
    const systems = [...reading.systems.values()].map(({ doc }) => {
      const st = mine.get(doc.id);
      const ids = new Set(doc.sections.map((s) => s.id));
      return {
        id: doc.id, name: doc.name, group: doc.group, sections: doc.sections.length, minutes: doc.minutes,
        done: (st?.done || []).filter((id) => ids.has(id)).length, highlights: (st?.highlights || []).length,
        last: st && ids.has(st.last) ? st.last : null, openedAt: st?.updatedAt || null,
      };
    });
    const recent = systems.filter((s) => s.openedAt && s.done < s.sections).sort((a, b) => new Date(b.openedAt) - new Date(a.openedAt))[0];
    return { systems, resume: recent ? { id: recent.id, name: recent.name, done: recent.done, sections: recent.sections, last: recent.last } : null };
  }
  const readingOf = (req) => {
    const entry = reading.systems.get(String(req.params.system));
    if (!entry) throw httpError(404, "This reading isn't available yet.");
    return entry;
  };
  const publicHighlights = (entry, st) =>
    (st?.highlights || [])
      .filter((h) => entry.leaves.get(h.leaf)?.text.slice(h.start, h.end) === h.text) // skip ones the text has moved under
      .map((h) => ({ id: h.hid, leaf: h.leaf, start: h.start, end: h.end }));
  const readingState = (user, system) => (UsmleReading ? UsmleReading.findOne({ user, system }).lean() : null);
  const saveReading = (user, step, system, fields) =>
    UsmleReading.findOneAndUpdate({ user, system }, { $set: { step, ...fields } }, { upsert: true, returnDocument: "after" }).lean();

  router.get("/reading", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    res.json({ step, groups: taxonomy.groups, ...readingSummary(await readingDocs(req.userId, step)) });
  }));

  router.get("/reading/:system", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const entry = readingOf(req);
    const { doc } = entry;
    const [{ qs, rec }, st] = await Promise.all([userState(req.userId, step), readingState(req.userId, doc.id)]);
    const byTop = groupBy(qs, "topic");
    const topics = {};
    for (const id of entry.topics) {
      const t = TOPICS.get(id), c = counts(byTop[id] || [], rec);
      topics[id] = { id, name: t.name, system: t.system, systemName: nameOf(SYSTEMS, t.system), total: c.total, unused: c.unused, home: reading.topicHome.get(id) || null };
    }
    const order = [...reading.systems.keys()];
    const next = reading.systems.get(order[order.indexOf(doc.id) + 1])?.doc;
    const ids = new Set(doc.sections.map((s) => s.id));
    res.json({
      id: doc.id, name: doc.name, minutes: doc.minutes, intro: doc.intro, sections: doc.sections, topics,
      done: (st?.done || []).filter((id) => ids.has(id)), last: st && ids.has(st.last) ? st.last : null,
      highlights: publicHighlights(entry, st), next: next ? { id: next.id, name: next.name } : null,
    });
  }));

  router.put("/reading/:system/progress", wrap(async (req, res) => {
    if (!UsmleReading) throw httpError(503, "Reading progress isn't available right now.");
    const { doc } = readingOf(req);
    const b = req.body || {};
    const section = String(b.section || "");
    if (!doc.sections.some((s) => s.id === section)) throw httpError(400, "That section isn't in this reading.");
    const st = await readingState(req.userId, doc.id);
    const done = new Set(st?.done || []);
    if (b.done === true) done.add(section);
    if (b.done === false) done.delete(section);
    const saved = await saveReading(req.userId, stepOf(b.step), doc.id, { done: [...done], last: section });
    res.json({ done: saved.done, last: saved.last });
  }));

  router.post("/reading/:system/highlights", wrap(async (req, res) => {
    if (!UsmleReading) throw httpError(503, "Highlights aren't available right now.");
    const entry = readingOf(req);
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 20) : [];
    const st = await readingState(req.userId, entry.doc.id);
    let list = [...(st?.highlights || [])];
    let added = 0;
    for (const it of items) {
      const leaf = entry.leaves.get(String(it?.leaf || ""));
      if (!leaf || !Number.isInteger(it.start) || !Number.isInteger(it.end)) continue;
      let start = Math.max(0, it.start), end = Math.min(leaf.text.length, it.end);
      while (start < end && /\s/.test(leaf.text[start])) start++;
      while (end > start && /\s/.test(leaf.text[end - 1])) end--;
      // Whole words only, so a highlight never stops halfway through one.
      const w = (i) => /[\p{L}\p{N}]/u.test(leaf.text[i] || "");
      while (start > 0 && w(start) && w(start - 1)) start--;
      while (end < leaf.text.length && w(end - 1) && w(end)) end++;
      if (end - start < 2) continue;
      // Joins up with any highlight it touches in the same passage.
      const touching = list.filter((h) => h.leaf === it.leaf && h.start <= end && h.end >= start);
      for (const h of touching) { start = Math.min(start, h.start); end = Math.max(end, h.end); }
      if (end - start > READ_MAX_TEXT) throw httpError(400, "That's a lot to highlight at once. Pick a shorter passage.");
      list = list.filter((h) => !touching.includes(h));
      list.push({ hid: crypto.randomBytes(8).toString("hex"), section: leaf.section, leaf: it.leaf, start, end, text: leaf.text.slice(start, end), at: now() });
      added++;
    }
    if (!added) throw httpError(400, "Select some of the text first.");
    if (list.length > READ_MAX_HL) throw httpError(400, "You've reached the highlight limit for this system. Remove a few to add more.", { reason: "limit" });
    const saved = await saveReading(req.userId, stepOf(req.body?.step), entry.doc.id, { highlights: list });
    res.status(201).json({ highlights: publicHighlights(entry, saved) });
  }));

  router.delete("/reading/:system/highlights/:hid", wrap(async (req, res) => {
    if (!UsmleReading) throw httpError(503, "Highlights aren't available right now.");
    const system = String(req.params.system);
    const st = await readingState(req.userId, system); // works even if the reading itself was withdrawn
    if (!st) throw httpError(404, "Highlight not found.");
    const list = (st.highlights || []).filter((h) => h.hid !== String(req.params.hid));
    const saved = await saveReading(req.userId, st.step || "step1", system, { highlights: list });
    const entry = reading.systems.get(system);
    res.json({ highlights: entry ? publicHighlights(entry, saved) : [] });
  }));

  // ---------- Flashcards ----------
  async function cardView(c, qmap) {
    const q = c.q ? qmap.get(String(c.q)) : null;
    return {
      id: String(c._id), source: c.source, qid: c.qid,
      system: c.system, systemName: c.system ? nameOf(SYSTEMS, c.system) : null, topicName: q ? nameOf(TOPICS, q.topic) : null,
      front: c.front || q?.smartCard?.front || "", back: c.back || q?.smartCard?.back || "",
      extra: q ? q.educationalObjective || "" : "",
      edited: Boolean(c.q && (c.front || c.back)),
      interval: c.interval || 0, due: c.due, intervals: srs.nextIntervals(c),
    };
  }
  router.get("/cards/summary", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const cards = await UsmleCard.find({ user: req.userId, step }).lean();
    const t = now();
    const isDue = (c) => new Date(c.due) <= t;
    const deck = (key, label, list) => ({
      key, label, total: list.length, due: list.filter(isDue).length,
      retention: pct(list.reduce((s, c) => s + (c.passes || 0), 0), list.reduce((s, c) => s + (c.reviews || 0), 0)),
    });
    const decks = [deck("wrong", "From my wrong answers", cards.filter((c) => c.source === "wrong"))];
    for (const [sys, list] of Object.entries(groupBy(cards.filter((c) => c.q && c.system), "system"))) decks.push(deck(`sys:${sys}`, nameOf(SYSTEMS, sys), list));
    decks.push(deck("own", "Cards I wrote", cards.filter((c) => c.source === "own")));
    const due = cards.filter(isDue).length;
    res.json({ due, total: cards.length, minutes: due ? Math.max(1, Math.round((due * 15) / 60)) : 0, decks: decks.filter((d) => d.total || d.key === "own") });
  }));
  router.get("/cards/due", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const deckKey = String(req.query.deck || "all");
    const filter = { user: req.userId, step, due: { $lte: now() } };
    if (deckKey === "wrong") filter.source = "wrong";
    else if (deckKey === "own") filter.source = "own";
    else if (deckKey.startsWith("sys:")) filter.system = deckKey.slice(4);
    const cards = await UsmleCard.find(filter).sort({ due: 1 }).limit(Math.min(100, parseInt(req.query.limit, 10) || 50)).lean();
    const qmap = await loadQuestions(cards.filter((c) => c.q).map((c) => c.q));
    res.json({ deck: deckKey, cards: await Promise.all(cards.map((c) => cardView(c, qmap))) });
  }));
  router.post("/cards", wrap(async (req, res) => {
    const b = req.body || {};
    const step = stepOf(b.step);
    if (typeof b.front === "string" || typeof b.back === "string") {
      const front = String(b.front || "").trim(), back = String(b.back || "").trim();
      if (!front || !back) throw httpError(400, "A card needs a question and an answer.");
      if (front.length > 300 || back.length > 600) throw httpError(400, "Keep the question under 300 characters and the answer under 600.");
      const c = await UsmleCard.create({ user: req.userId, step, source: "own", front, back, due: now() });
      return res.status(201).json({ added: 1, card: await cardView(c.toObject ? c.toObject() : c, new Map()) });
    }
    let qs = [], source = "saved";
    if (isId(b.testId)) {
      const t = await UsmleTest.findOne({ _id: b.testId, user: req.userId }).lean();
      if (!t) throw httpError(404, "Block not found.");
      if (!(await allRevealed(t))) throw httpError(409, "Finish the block first.");
      qs = [...(await loadQuestions(t.items.filter((x) => x.correct === false && x.answer !== null).map((x) => x.q))).values()];
      source = "wrong";
    } else {
      const qids = strList(b.questionIds, 200);
      if (!qids.length) throw httpError(400, "Send questionIds, a testId, or a front and back.");
      const found = await UsmleQuestion.find({ qid: { $in: qids } }).lean();
      const seen = await UsmleAnswer.find({ user: req.userId, q: { $in: found.map((q) => q._id) } }).select("q attempts status").lean();
      const ok = new Set(seen.filter((a) => a.attempts > 0).map((a) => String(a.q)));
      qs = found.filter((q) => ok.has(String(q._id)));
      if (!qs.length) throw httpError(409, "Answer the question before adding its card.");
      if (b.source === "wrong") source = "wrong";
    }
    let added = 0;
    for (const q of qs) {
      const before = await UsmleCard.findOneAndUpdate(
        { user: req.userId, q: q._id },
        { $setOnInsert: { qid: q.qid, step: q.step || step, system: q.system, source, due: now(), interval: 0, ease: 2.5, reps: 0, lapses: 0, reviews: 0, passes: 0 } },
        { upsert: true, returnDocument: "before" },
      );
      if (!before) added++;
    }
    res.status(201).json({ added, already: qs.length - added });
  }));
  router.put("/cards/:id", wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Card not found.");
    const front = String(req.body?.front || "").trim(), back = String(req.body?.back || "").trim();
    if (!front || !back) throw httpError(400, "A card needs a question and an answer.");
    if (front.length > 300 || back.length > 600) throw httpError(400, "Keep the question under 300 characters and the answer under 600.");
    const c = await UsmleCard.findOneAndUpdate({ _id: req.params.id, user: req.userId }, { $set: { front, back } }, { returnDocument: "after" }).lean();
    if (!c) throw httpError(404, "Card not found.");
    res.json({ card: await cardView(c, await loadQuestions(c.q ? [c.q] : [])) });
  }));
  router.delete("/cards/:id", wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Card not found.");
    await UsmleCard.deleteMany({ _id: req.params.id, user: req.userId });
    res.json({ ok: true });
  }));
  router.delete("/cards/by-question/:qid", wrap(async (req, res) => {
    const q = await UsmleQuestion.findOne({ qid: String(req.params.qid) }).select("_id").lean();
    if (q) await UsmleCard.deleteMany({ user: req.userId, q: q._id });
    res.json({ ok: true });
  }));
  router.post("/cards/:id/review", wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Card not found.");
    const c = await UsmleCard.findOne({ _id: req.params.id, user: req.userId }).lean();
    if (!c) throw httpError(404, "Card not found.");
    const next = srs.review(c, req.body?.grade, now());
    const saved = await UsmleCard.findOneAndUpdate(
      { _id: c._id, user: req.userId },
      { $set: next, $inc: { reviews: 1, passes: req.body.grade === "again" ? 0 : 1 } },
      { returnDocument: "after" },
    ).lean();
    res.json({ id: String(saved._id), due: saved.due, interval: saved.interval });
  }));


  // ---------- Co-Block: one block shared by code, compared once each person has finished ----------
  const CO_HOURS = 24, CO_MAX = 6;
  const CO_ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
  const coCodeOf = (v) => { const c = String(v || "").trim().toUpperCase(); return /^[A-Z2-9]{6}$/.test(c) ? c : null; };
  const firstName = (u) => (u?.fullName || u?.name || "").trim().split(/\s+/)[0] || "A student";
  const shortStem = (s) => {
    const t = String(s || "").replace(/\[LABS\]/g, " ").replace(/\s+/g, " ").trim();
    return t.length > 150 ? `${t.slice(0, 150).replace(/\s+\S*$/, "")}…` : t;
  };
  function needCo() { if (!UsmleCoBlock) throw httpError(501, "Co-Blocks aren't switched on."); }
  async function newCoCode() {
    for (let n = 0; n < 10; n++) {
      let c = "";
      for (let i = 0; i < 6; i++) c += CO_ALPHA[crypto.randomInt(CO_ALPHA.length)];
      if (!(await UsmleCoBlock.findOne({ code: c }).select("_id").lean())) return c;
    }
    throw httpError(500, "Couldn't make a code. Try again.");
  }
  async function coView(code, me) {
    const co = await UsmleCoBlock.findOne({ code }).lean();
    if (!co) throw httpError(404, "No Co-Block with this code. Check the letters and try again.");
    const [tests, users] = await Promise.all([
      UsmleTest.find({ _id: { $in: co.members.map((m) => m.test) } }).select("_id user status score items").lean(),
      User ? User.find({ _id: { $in: co.members.map((m) => m.user) } }).select("fullName name").lean() : [],
    ]);
    const tmap = new Map(tests.map((x) => [String(x._id), x]));
    const umap = new Map(users.map((u) => [String(u._id), u]));
    const meId = String(me);
    const mine = co.members.find((m) => String(m.user) === meId);
    const myTest = mine ? tmap.get(String(mine.test)) : null;
    const iDone = myTest?.status === "finished";
    const expired = now() >= new Date(co.expiresAt);
    const people = co.members.map((m, i) => {
      const x = tmap.get(String(m.test));
      const you = String(m.user) === meId;
      const answered = x ? x.items.filter((it) => it.answer !== null && it.answer !== undefined).length : 0;
      const p = {
        key: `p${i}`, name: you ? "You" : firstName(umap.get(String(m.user))), you, owner: String(m.user) === String(co.owner),
        status: !x ? "removed" : x.status === "finished" ? "finished" : answered ? "in_progress" : "not_started", answered,
      };
      // Scores only for people who have finished, and only to someone who has finished too.
      if (iDone && x?.status === "finished") {
        p.correct = x.score?.correct || 0;
        p.pct = pct(p.correct, x.items.length);
        p.avgTimeMs = x.items.length ? Math.round(x.items.reduce((s, it) => s + (it.timeMs || 0), 0) / x.items.length) : 0;
      }
      return p;
    });
    const view = {
      code, label: co.label, mode: co.mode, step: co.step, total: co.total, timeLimitMs: co.timeLimitMs,
      createdAt: co.createdAt, expiresAt: co.expiresAt, expired, full: co.members.length >= CO_MAX, max: CO_MAX,
      open: !expired && co.members.length < CO_MAX,
      ownerName: firstName(umap.get(String(co.owner))), ownerIsYou: String(co.owner) === meId,
      people,
      you: mine ? { testId: String(mine.test), status: people.find((p) => p.you).status, current: myTest?.current || 0 } : null,
      compare: null,
    };
    if (iDone) {
      const qmap = await loadQuestions(myTest.items.map((it) => it.q));
      const done = co.members.map((m, i) => ({ i, x: tmap.get(String(m.test)) })).filter((d) => d.x?.status === "finished");
      const items = myTest.items.map((it, k) => {
        const q = qmap.get(String(it.q));
        const ci = q ? q.options.indexOf(q.correctAnswer) : null;
        const answers = done.map(({ i, x }) => {
          const a = x.items[k]?.answer;
          const answer = a === undefined ? null : a;
          return { key: `p${i}`, answer, correct: answer === null ? null : answer === ci, timeMs: x.items[k]?.timeMs || 0 };
        });
        const right = answers.filter((a) => a.correct === true).length;
        const meAns = answers.find((a) => a.key === people.find((p) => p.you).key);
        return {
          index: k, qid: it.qid, systemName: nameOf(SYSTEMS, it.system), topicName: nameOf(TOPICS, it.topic),
          stem: q ? shortStem(q.questionText) : "This question has been removed.", options: q ? q.options : [], correctIndex: ci,
          answers,
          group: right === answers.length ? "all_right" : right === 0 ? "all_missed" : meAns?.correct ? "split" : "you_missed",
        };
      });
      const n = (g) => items.filter((x) => x.group === g).length;
      view.compare = {
        finished: done.length,
        items,
        counts: { all: items.length, all_missed: n("all_missed"), you_missed: n("you_missed"), split: n("split"), all_right: n("all_right") },
      };
    }
    return view;
  }

  router.get("/co", wrap(async (req, res) => {
    needCo();
    const list = await UsmleCoBlock.find({ "members.user": req.userId }).sort({ createdAt: -1 }).limit(30).lean();
    const meId = String(req.userId);
    const myTests = list.map((co) => co.members.find((m) => String(m.user) === meId)?.test).filter(Boolean);
    const tests = await UsmleTest.find({ _id: { $in: myTests } }).select("_id status").lean();
    const st = new Map(tests.map((x) => [String(x._id), x.status]));
    res.json({
      coblocks: list.map((co) => {
        const m = co.members.find((x) => String(x.user) === meId);
        return {
          code: co.code, label: co.label, mode: co.mode, total: co.total, people: co.members.length, owner: String(co.owner) === meId,
          createdAt: co.createdAt, expiresAt: co.expiresAt, open: now() < new Date(co.expiresAt) && co.members.length < CO_MAX,
          finished: st.get(String(m?.test)) === "finished",
        };
      }),
    });
  }));

  // Share one of your practice blocks (new or finished) as a Co-Block.
  router.post("/co", wrap(async (req, res) => {
    needCo();
    const b = req.body || {};
    if (!isId(b.testId)) throw httpError(400, "Pick a block to share.");
    const test = await UsmleTest.findOne({ _id: b.testId, user: req.userId }).lean();
    if (!test) throw httpError(404, "Block not found.");
    if (test.kind !== "practice" || test.filters?.by === "twin") throw httpError(400, "Only practice blocks can be shared.");
    if (test.coCode) return res.json(await coView(test.coCode, req.userId));
    const code = await newCoCode();
    const claimed = await UsmleTest.findOneAndUpdate({ _id: test._id, user: req.userId, coCode: null }, { $set: { coCode: code } }, { returnDocument: "after" }).lean();
    if (!claimed) {
      const again = await UsmleTest.findOne({ _id: test._id, user: req.userId }).select("coCode").lean();
      return res.json(await coView(again.coCode, req.userId));
    }
    const at = now();
    try {
      await UsmleCoBlock.create({
        code, owner: req.userId, step: test.step, mode: test.mode, label: test.label, total: test.items.length,
        timeLimitMs: test.timeLimitMs ?? null, expiresAt: new Date(at.getTime() + CO_HOURS * 3600000),
        members: [{ user: req.userId, test: test._id, joinedAt: at }],
      });
    } catch (e) {
      await UsmleTest.updateOne({ _id: test._id, user: req.userId }, { $set: { coCode: null } });
      throw e;
    }
    res.status(201).json(await coView(code, req.userId));
  }));

  router.get("/co/:code", wrap(async (req, res) => {
    needCo();
    const code = coCodeOf(req.params.code);
    if (!code) throw httpError(404, "No Co-Block with this code. Check the letters and try again.");
    res.json(await coView(code, req.userId));
  }));

  // Join: your own copy of the block, same questions in the same order, same mode and clock.
  router.post("/co/:code/join", wrap(async (req, res) => {
    needCo();
    const code = coCodeOf(req.params.code);
    const co = code ? await UsmleCoBlock.findOne({ code }).lean() : null;
    if (!co) throw httpError(404, "No Co-Block with this code. Check the letters and try again.");
    const meId = String(req.userId);
    const mine = co.members.find((m) => String(m.user) === meId);
    if (mine) return res.json({ testId: String(mine.test), joined: false });
    if (now() >= new Date(co.expiresAt)) throw httpError(410, `This Co-Block closed. Codes stay open for ${CO_HOURS} hours.`, { reason: "expired" });
    if (co.members.length >= CO_MAX) throw httpError(409, `This Co-Block is full (${CO_MAX} people).`, { reason: "full" });
    const src = await UsmleTest.findById(co.members[0].test).select("items").lean();
    if (!src) throw httpError(404, "The shared block was removed.");
    const items = src.items.map((x) => ({ q: x.q, qid: x.qid, system: x.system, topic: x.topic, subject: x.subject }));
    const test = await UsmleTest.create({
      user: req.userId, step: co.step, mode: co.mode, kind: "practice", label: co.label, filters: { by: "co", code },
      items, timeLimitMs: co.timeLimitMs ?? null, startedAt: now(), coCode: code,
    });
    const added = await UsmleCoBlock.findOneAndUpdate(
      { _id: co._id, "members.user": { $ne: req.userId } },
      { $push: { members: { user: req.userId, test: test._id, joinedAt: now() } } },
      { returnDocument: "after" },
    ).lean();
    if (!added) {
      // A second tap that raced the first: keep the first copy.
      await UsmleTest.deleteOne({ _id: test._id, user: req.userId });
      const again = await UsmleCoBlock.findOne({ code }).lean();
      const m = again.members.find((x) => String(x.user) === meId);
      return res.json({ testId: String(m.test), joined: false });
    }
    await markPending(req.userId, co.step, items.map((x) => ({ _id: x.q, qid: x.qid, system: x.system, topic: x.topic, subject: x.subject })));
    res.status(201).json({ testId: String(test._id), joined: true });
  }));

  // ---------- Self-assessment: 4 timed blocks of unused questions, explanations after the last ----------
  async function assessmentView(user, aid) {
    const blocks = await UsmleTest.find({ user, assessment: aid }).sort({ block: 1 }).lean();
    if (!blocks.length) throw httpError(404, "Assessment not found.");
    const finished = blocks.every((b) => b.status === "finished");
    const next = blocks.find((b) => b.status === "active");
    const out = {
      id: String(aid), finished, createdAt: blocks[0].createdAt || blocks[0].startedAt,
      finishedAt: finished ? blocks.map((b) => b.finishedAt).sort().at(-1) : null,
      next: next ? { id: String(next._id), block: next.block } : null,
      blocks: blocks.map((b) => ({
        id: String(b._id), block: b.block, status: b.status, total: b.items.length, timeLimitMs: b.timeLimitMs,
        answered: b.items.filter((x) => x.answer !== null && x.answer !== undefined).length,
        correct: finished ? b.score?.correct || 0 : null,
      })),
      report: null,
    };
    if (finished) {
      const items = blocks.flatMap((b) => b.items);
      const correct = items.filter((x) => x.correct === true).length;
      const bySystem = Object.entries(groupBy(items, "system"))
        .map(([id, l]) => ({ id, name: nameOf(SYSTEMS, id), total: l.length, missed: l.filter((x) => x.correct !== true).length, pct: pct(l.filter((x) => x.correct === true).length, l.length) }))
        .sort((a, b) => a.pct - b.pct || b.total - a.total);
      out.report = {
        correct, total: items.length, pct: pct(correct, items.length),
        avgTimeSec: items.length ? Math.round(items.reduce((s, x) => s + (x.timeMs || 0), 0) / items.length / 1000) : 0,
        missed: items.length - correct, bySystem,
        dipBlock: blocks.reduce((lo, b) => ((b.score?.correct || 0) < (lo.score?.correct || 0) ? b : lo), blocks[0]).block,
      };
    }
    return out;
  }
  router.get("/assessments", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const list = await UsmleTest.find({ user: req.userId, step, kind: "assessment" }).select("assessment").lean();
    const ids = [...new Set(list.map((t) => String(t.assessment)))];
    const views = await Promise.all(ids.map((id) => assessmentView(req.userId, id)));
    res.json({ assessments: views.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
  }));
  router.post("/assessments", wrap(async (req, res) => {
    const step = stepOf(req.body?.step);
    const open = await UsmleTest.findOne({ user: req.userId, step, kind: "assessment", status: "active" }).lean();
    if (open) return res.json(await assessmentView(req.userId, open.assessment));
    const { qs, rec } = await userState(req.userId, step);
    const need = assessment.blocks * assessment.perBlock;
    const unused = qs.filter((q) => !rec.get(String(q._id)));
    if (unused.length < need) throw httpError(400, `A self-assessment needs ${need} questions you haven't used. You have ${unused.length}.`, { reason: "not_enough", needed: need, available: unused.length });
    const picked = shuffle(unused, random).slice(0, need);
    const aid = new mongoose.Types.ObjectId();
    for (let b = 0; b < assessment.blocks; b++) {
      await UsmleTest.create({
        user: req.userId, step, mode: "timed", kind: "assessment", label: `Self-assessment · block ${b + 1}`,
        items: picked.slice(b * assessment.perBlock, (b + 1) * assessment.perBlock).map(itemOf),
        timeLimitMs: assessment.minutesPerBlock * 60000, assessment: aid, block: b + 1, startedAt: now(),
      });
    }
    await markPending(req.userId, step, picked);
    res.status(201).json(await assessmentView(req.userId, aid));
  }));
  router.get("/assessments/:id", wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Assessment not found.");
    res.json(await assessmentView(req.userId, req.params.id));
  }));

  return router;
}

function createDefaultUsmleRouter() {
  return createUsmleRouter({
    UsmleQuestion: require("../models/UsmleQuestion"),
    UsmleTest: require("../models/UsmleTest"),
    UsmleAnswer: require("../models/UsmleAnswer"),
    UsmleCard: require("../models/UsmleCard"),
    UsmleReport: require("../models/UsmleReport"),
    UsmleNote: require("../models/UsmleNote"),
    UsmleCoBlock: require("../models/UsmleCoBlock"),
    UsmleReading: require("../models/UsmleReading"),
    User: require("../models/User"),
  });
}

module.exports = { createUsmleRouter, createDefaultUsmleRouter };
