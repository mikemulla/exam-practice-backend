const express = require("express");
const mongoose = require("mongoose");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
const bankData = require("../usmle");
const srs = require("../usmle/srs");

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

function createUsmleRouter({
  UsmleQuestion, UsmleTest, UsmleAnswer, UsmleCard,
  data = bankData, now = () => new Date(), random = Math.random,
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
  function publicItem(it, i, q, reveal, cardSet) {
    if (!q) return { index: i, qid: it.qid, missing: true, answer: it.answer, marked: Boolean(it.marked), reveal: null };
    const out = {
      index: i, qid: q.qid,
      system: q.system, systemName: nameOf(SYSTEMS, q.system),
      topic: q.topic, topicName: nameOf(TOPICS, q.topic),
      subject: q.subject, subjectName: nameOf(SUBJECTS, q.subject),
      questionText: q.questionText, table: q.table || null, labs: q.labs || [], options: q.options,
      answer: it.answer, marked: Boolean(it.marked), note: it.note || "", strikes: it.strikes || [], highlights: it.highlights || [],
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
      educationalObjective: q.educationalObjective || "",
      smartCard: q.smartCard || null,
      peer: answered >= PEER_MIN
        ? { answered, pct: (st.choices || []).slice(0, q.options.length).map((c) => Math.round((100 * c) / answered)), avgTimeMs: Math.round((st.timeMs || 0) / answered) }
        : { answered, needed: PEER_MIN },
      cardSaved: cardSet.has(String(q._id)),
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
    const [qmap, all, cards] = await Promise.all([
      loadQuestions(ids),
      allRevealed(test),
      UsmleCard.find({ user: test.user, q: { $in: ids } }).select("q").lean(),
    ]);
    const cardSet = new Set(cards.map((c) => String(c.q)));
    const items = test.items.map((it, i) =>
      publicItem(it, i, qmap.get(String(it.q)), all || (test.mode === "tutor" && test.kind === "practice" && it.answer !== null && it.answer !== undefined), cardSet),
    );
    const answered = test.items.filter((x) => x.answer !== null && x.answer !== undefined).length;
    return {
      id: String(test._id), step: test.step, mode: test.mode, kind: test.kind, label: test.label, status: test.status, filters: test.filters || {},
      current: test.current || 0, total: test.items.length, answered,
      timeLimitMs: test.timeLimitMs, timeUsedMs: test.timeUsedMs || 0,
      remainingMs: test.timeLimitMs ? Math.max(0, test.timeLimitMs - (test.timeUsedMs || 0)) : null,
      assessment: test.assessment ? String(test.assessment) : null, block: test.block, revealed: all,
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

  // ---------- Students ----------
  router.use(authenticate);

  router.get("/labs", (_req, res) => res.json(labs));

  router.get("/overview", wrap(async (req, res) => {
    const step = stepOf(req.query.step);
    const user = req.userId;
    const { qs, answers } = await userState(user, step);
    const inBank = new Set(qs.map((q) => String(q._id)));
    const used = answers.filter((a) => inBank.has(String(a.q)));
    const first = (s) => used.filter((a) => a.firstStatus === s).length;
    const correct = first("correct"), incorrect = first("incorrect"), omitted = first("omitted");
    const [active, cards, assessments] = await Promise.all([
      UsmleTest.find({ user, step, kind: "practice", status: "active" }).sort({ updatedAt: -1 }).limit(20).lean(),
      UsmleCard.find({ user, step }).select("due").lean(),
      UsmleTest.find({ user, step, kind: "assessment" }).select("assessment block status score createdAt").lean(),
    ]);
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
      cardsDue: cards.filter((c) => new Date(c.due) <= now()).length,
      cardsTotal: cards.length,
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

  router.post("/tests", wrap(async (req, res) => {
    const b = req.body || {};
    const step = stepOf(b.step);
    const mode = MODES.includes(b.mode) ? b.mode : null;
    if (!mode) throw httpError(400, "Choose tutor or timed mode.");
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
      timeUsedMs: t.timeUsedMs || 0, createdAt: t.createdAt || t.startedAt, finishedAt: t.finishedAt,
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
    if (typeof b.note === "string") set[`items.${i}.note`] = b.note.slice(0, 2000);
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
  });
}

module.exports = { createUsmleRouter, createDefaultUsmleRouter };
