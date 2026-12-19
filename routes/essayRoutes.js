const crypto = require("crypto");
const express = require("express");
const multer = require("multer");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
const { validatePaper, answerWords } = require("../essay/validate.cjs");
const { IMAGE_TYPES, hasImageSignature } = require("../utils/imageFiles");
const { INVITE_BONUS } = require("../utils/invites");

// Essay past questions (Study ▾ → Essay past questions). Papers arrive from the paper pipeline
// through the admin upload, as drafts; an admin publishes them. Students read the detailed answers
// free. Bo's explanations, follow-ups and answer checks each use one credit from the same daily
// allowance as the mistake tutor. An explanation is written once per question and then shared.

const BO_KINDS = ["simple", "exam", "quiz"];
const MAX_PAPERS_PER_UPLOAD = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 8;
const SUBMISSIONS_PER_DAY = 5;
const FILE_TYPES = new Set([...IMAGE_TYPES, "application/pdf"]);

const isId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500 && !e.extra) console.error("Essay route error:", e);
    res.status(status).json({ message: status >= 500 && !e.extra ? "Something went wrong. Please try again." : e.message, ...(e.extra || {}) });
  }
};
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const hashOf = (q) => crypto.createHash("sha256").update(JSON.stringify([q.text, q.marks, q.parts, q.answer])).digest("hex").slice(0, 24);
const isPdf = (f) => f.mimetype === "application/pdf" && f.buffer?.subarray(0, 5).toString("latin1") === "%PDF-";

function createEssayRouter({
  EssayPaper, EssayQuestion, EssayProgress, EssaySubmission, EssaySubmissionFile, Course, User,
  bo, reserve, allowance,
  authenticate = verifyUserToken, authenticateAdmin = verifyAdminToken, now = () => new Date(),
}) {
  const router = express.Router();
  // A student sees a question once its paper is published, unless an admin hid it or it still
  // waits for an admin to check an answer that was written without one from the paper.
  const visible = (q) => !q.hidden && (q.answerSource !== "written" || q.reviewed);
  const credits = async (user) => {
    const a = await allowance(user._id, user.tutorBonus || 0, now());
    return { left: a.leftToday + a.bonus, leftToday: a.leftToday, dailyLimit: a.dailyLimit, bonus: a.bonus };
  };
  const paperView = (p) => ({ id: String(p._id), subject: p.subject, exam: p.exam, year: p.year, level: p.level, credit: p.credit || "" });

  // ---------------------------------------------------------------- admin
  router.post("/admin/papers/bulk", authenticateAdmin, wrap(async (req, res) => {
    const papers = req.body?.papers;
    if (!Array.isArray(papers) || !papers.length) throw httpError(400, "Send { papers: [...] }.");
    if (papers.length > MAX_PAPERS_PER_UPLOAD) throw httpError(400, `Send at most ${MAX_PAPERS_PER_UPLOAD} papers per upload.`);
    const courses = await Course.find().select("_id name").lean();
    const courseOf = (name) => courses.find((c) => c.name.trim().toLowerCase() === String(name || "").trim().toLowerCase());
    let inserted = 0, updated = 0;
    const rejected = [];
    for (const [i, p] of papers.entries()) {
      const id = (p && typeof p.id === "string" && p.id) || `#${i + 1}`;
      const { errors } = validatePaper(p);
      const course = p && courseOf(p.course);
      if (!errors.length && !course) errors.push(`course "${p.course}" is not on Bambo. Use one of: ${courses.map((c) => c.name).join(", ")}`);
      if (errors.length) { rejected.push({ id, errors }); continue; }

      const totalMarks = p.questions.every((q) => q.marks) ? p.questions.reduce((s, q) => s + q.marks, 0) : null;
      const fields = {
        courseId: course._id, level: p.level, subject: p.subject.trim(), exam: p.exam.trim(), year: p.year,
        credit: str(p.credit, 120), questionCount: p.questions.length, totalMarks,
      };
      let paper = await EssayPaper.findOne({ pid: p.id }).lean();
      if (paper) { await EssayPaper.updateOne({ _id: paper._id }, { $set: fields }); updated++; }
      else { paper = await EssayPaper.create({ pid: p.id, status: "draft", ...fields }); inserted++; }
      const paperId = paper._id;

      const existing = new Map((await EssayQuestion.find({ paper: paperId }).select("_id label hash").lean()).map((q) => [q.label, q]));
      for (const [order, q] of p.questions.entries()) {
        const doc = {
          paper: paperId, order, label: q.label, text: q.text.trim(), marks: q.marks ?? null, topic: q.topic.trim(),
          parts: q.parts.map((x) => ({
            label: x.label, title: x.title.trim(), marks: x.marks ?? null,
            parts: (x.parts || []).map((c) => ({ label: c.label, title: c.title.trim(), marks: c.marks ?? null })),
          })),
          answer: q.answer, answerSource: q.answerSource, words: answerWords(q.answer), hash: hashOf(q),
        };
        const old = existing.get(q.label);
        if (!old) await EssayQuestion.create({ ...doc, reviewed: false, hidden: false, bo: {} });
        else if (old.hash !== doc.hash) await EssayQuestion.updateOne({ _id: old._id }, { $set: { ...doc, reviewed: false, bo: {} } }); // changed: Bo writes again
        else await EssayQuestion.updateOne({ _id: old._id }, { $set: { order, topic: doc.topic } });
        existing.delete(q.label);
      }
      for (const gone of existing.values()) {
        await EssayQuestion.deleteOne({ _id: gone._id });
        await EssayProgress.deleteMany({ question: gone._id });
      }
    }
    res.json({ inserted, updated, rejected });
  }));

  router.get("/admin/summary", authenticateAdmin, wrap(async (_req, res) => {
    const [drafts, toCheck, submissions] = await Promise.all([
      EssayPaper.find({ status: "draft" }).select("_id").lean(),
      EssayQuestion.find({ answerSource: "written", reviewed: false, hidden: false }).select("_id").lean(),
      EssaySubmission.find({ status: "new" }).select("_id").lean(),
    ]);
    res.json({ drafts: drafts.length, toCheck: toCheck.length, newSubmissions: submissions.length });
  }));

  router.get("/admin/papers", authenticateAdmin, wrap(async (_req, res) => {
    const [papers, courses, questions] = await Promise.all([
      EssayPaper.find().sort({ updatedAt: -1 }).lean(),
      Course.find().select("_id name").lean(),
      EssayQuestion.find().select("paper answerSource reviewed hidden").lean(),
    ]);
    const nameOf = new Map(courses.map((c) => [String(c._id), c.name]));
    res.json({
      papers: papers.map((p) => {
        const qs = questions.filter((q) => String(q.paper) === String(p._id));
        return {
          ...paperView(p), pid: p.pid, course: nameOf.get(String(p.courseId)) || "", status: p.status, updatedAt: p.updatedAt,
          questions: qs.length, toCheck: qs.filter((q) => q.answerSource === "written" && !q.reviewed && !q.hidden).length,
          hidden: qs.filter((q) => q.hidden).length, live: qs.filter(visible).length, totalMarks: p.totalMarks,
        };
      }),
    });
  }));

  router.get("/admin/papers/:id", authenticateAdmin, wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Paper not found.");
    const paper = await EssayPaper.findById(req.params.id).lean();
    if (!paper) throw httpError(404, "Paper not found.");
    const [questions, course] = await Promise.all([
      EssayQuestion.find({ paper: paper._id }).sort({ order: 1 }).lean(),
      Course.findById(paper.courseId).select("name").lean(),
    ]);
    res.json({
      paper: { ...paperView(paper), pid: paper.pid, status: paper.status, course: course?.name || "", totalMarks: paper.totalMarks },
      questions: questions.map((q) => ({
        id: String(q._id), label: q.label, text: q.text, marks: q.marks, topic: q.topic, parts: q.parts, answer: q.answer,
        answerSource: q.answerSource, reviewed: q.reviewed, hidden: q.hidden, words: q.words, live: visible(q),
        boWritten: BO_KINDS.filter((k) => q.bo && q.bo[k]),
      })),
    });
  }));

  router.put("/admin/papers/:id", authenticateAdmin, wrap(async (req, res) => {
    const status = req.body?.status;
    if (!["draft", "published", "hidden"].includes(status)) throw httpError(400, "Status must be draft, published or hidden.");
    if (!isId(req.params.id)) throw httpError(404, "Paper not found.");
    const paper = await EssayPaper.findById(req.params.id).lean();
    if (!paper) throw httpError(404, "Paper not found.");
    const set = { status };
    if (status === "published" && !paper.publishedAt) set.publishedAt = now();
    await EssayPaper.updateOne({ _id: paper._id }, { $set: set });
    res.json({ id: String(paper._id), status });
  }));

  router.delete("/admin/papers/:id", authenticateAdmin, wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Paper not found.");
    const paper = await EssayPaper.findById(req.params.id).lean();
    if (!paper) throw httpError(404, "Paper not found.");
    await Promise.all([
      EssayQuestion.deleteMany({ paper: paper._id }),
      EssayProgress.deleteMany({ paper: paper._id }),
      EssayPaper.deleteOne({ _id: paper._id }),
    ]);
    res.json({ deleted: true });
  }));

  router.put("/admin/questions/:id", authenticateAdmin, wrap(async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, "Question not found.");
    const q = await EssayQuestion.findById(req.params.id).select("_id").lean();
    if (!q) throw httpError(404, "Question not found.");
    const b = req.body || {}, set = {};
    if (typeof b.reviewed === "boolean") set.reviewed = b.reviewed;
    if (typeof b.hidden === "boolean") set.hidden = b.hidden;
    if (typeof b.topic === "string" && b.topic.trim().length >= 2) set.topic = str(b.topic, 60);
    if (b.clearBo === true) set.bo = {};
    if (!Object.keys(set).length) throw httpError(400, "Nothing to change.");
    await EssayQuestion.updateOne({ _id: q._id }, { $set: set });
    res.json({ id: String(q._id), ...set });
  }));

  router.get("/admin/submissions", authenticateAdmin, wrap(async (req, res) => {
    const status = ["new", "used", "not_usable"].includes(req.query.status) ? req.query.status : null;
    const [subs, courses] = await Promise.all([
      EssaySubmission.find(status ? { status } : {}).sort({ createdAt: -1 }).limit(200).lean(),
      Course.find().select("_id name").lean(),
    ]);
    const users = await User.find({ _id: { $in: subs.map((s) => s.user) } }).select("fullName email level").lean();
    const userOf = new Map(users.map((u) => [String(u._id), u]));
    const nameOf = new Map(courses.map((c) => [String(c._id), c.name]));
    res.json({
      submissions: subs.map((s) => ({
        id: String(s._id), subject: s.subject, exam: s.exam, year: s.year, level: s.level, note: s.note, status: s.status,
        course: nameOf.get(String(s.courseId)) || "", files: s.files, createdAt: s.createdAt,
        student: { name: userOf.get(String(s.user))?.fullName || "", email: userOf.get(String(s.user))?.email || "" },
      })),
    });
  }));

  router.get("/admin/submissions/:id/files/:index", authenticateAdmin, wrap(async (req, res) => {
    const index = Number(req.params.index);
    if (!isId(req.params.id) || !Number.isInteger(index) || index < 0) throw httpError(404, "File not found.");
    const file = await EssaySubmissionFile.findOne({ submission: req.params.id, index }).lean();
    if (!file) throw httpError(404, "File not found.");
    res.set("Content-Type", file.contentType);
    res.set("Content-Disposition", `inline; filename="paper-${req.params.id}-${index + 1}.${file.contentType === "application/pdf" ? "pdf" : file.contentType.split("/")[1]}"`);
    res.set("Cache-Control", "private, no-store");
    // Stored as a Buffer; a lean read gives Mongo's Binary, whose bytes are buffer[0..position).
    const raw = file.data;
    const bytes = Buffer.isBuffer(raw) ? raw : raw && raw.buffer && Number.isInteger(raw.position) ? Buffer.from(raw.buffer.subarray(0, raw.position)) : Buffer.from(raw);
    res.send(bytes);
  }));

  router.put("/admin/submissions/:id", authenticateAdmin, wrap(async (req, res) => {
    const status = req.body?.status;
    if (!["new", "used", "not_usable"].includes(status)) throw httpError(400, "Status must be new, used or not_usable.");
    if (!isId(req.params.id)) throw httpError(404, "Submission not found.");
    const s = await EssaySubmission.findById(req.params.id).select("_id").lean();
    if (!s) throw httpError(404, "Submission not found.");
    await EssaySubmission.updateOne({ _id: s._id }, { $set: { status } });
    res.json({ id: String(s._id), status });
  }));

  // ---------------------------------------------------------------- students
  router.use(authenticate);

  async function student(req) {
    const user = await User.findById(req.userId).select("_id courseId level tutorBonus").lean();
    if (!user) throw httpError(401, "Please log in again.");
    return user;
  }
  async function questionFor(req, user) {
    if (!isId(req.params.id)) throw httpError(404, "Question not found.");
    const q = await EssayQuestion.findById(req.params.id).lean();
    const paper = q && (await EssayPaper.findById(q.paper).lean());
    if (!q || !paper || paper.status !== "published" || String(paper.courseId) !== String(user.courseId) || !visible(q)) {
      throw httpError(404, "This question isn't available.");
    }
    return { q, paper };
  }
  const progressOf = (user, q) => EssayProgress.findOne({ user: user._id, question: q._id }).lean();
  const saveProgress = (user, q, set) =>
    EssayProgress.findOneAndUpdate(
      { user: user._id, question: q._id },
      { $set: set, $setOnInsert: { paper: q.paper } },
      { upsert: true, returnDocument: "after" },
    ).lean();
  async function needCredit(user) {
    const c = await credits(user);
    if (c.left < 1) throw httpError(429, `You've used today's AI credits. They come back tomorrow. You can buy more on the AI credits page, or invite a classmate and you both get ${INVITE_BONUS}.`, { reason: "no_credits", credits: c });
  }
  const spend = (user) => reserve(user._id, now());

  router.get("/papers", wrap(async (req, res) => {
    const user = await student(req);
    const papers = await EssayPaper.find({ courseId: user.courseId, status: "published" }).sort({ year: -1, subject: 1 }).lean();
    const levels = [...new Set(papers.map((p) => p.level))].sort((a, b) => a - b);
    const asked = Number(req.query.level);
    const level = levels.includes(asked) ? asked : levels.includes(user.level) ? user.level : levels[0] ?? user.level;
    const atLevel = papers.filter((p) => p.level === level);
    const subjects = [...new Set(atLevel.map((p) => p.subject))].sort();
    const years = [...new Set(atLevel.map((p) => p.year))].sort((a, b) => b - a);
    const subject = subjects.includes(req.query.subject) ? req.query.subject : "";
    const year = years.includes(Number(req.query.year)) ? Number(req.query.year) : null;
    let list = atLevel.filter((p) => (!subject || p.subject === subject) && (!year || p.year === year));

    const [questions, progress] = await Promise.all([
      EssayQuestion.find({ paper: { $in: list.map((p) => p._id) } }).select("_id paper order label text marks topic answerSource reviewed hidden").lean(),
      EssayProgress.find({ user: user._id }).select("question paper read saved updatedAt").sort({ updatedAt: -1 }).lean(),
    ]);
    const mine = new Map(progress.map((p) => [String(p.question), p]));
    const search = str(req.query.q, 80).toLowerCase();
    const filter = ["unread", "saved"].includes(req.query.filter) ? req.query.filter : "all";
    const out = [];
    for (const p of list) {
      let qs = questions.filter((q) => String(q.paper) === String(p._id) && visible(q)).sort((a, b) => a.order - b.order);
      if (!qs.length) continue;
      const view = qs.map((q) => ({ id: String(q._id), label: q.label, text: q.text, marks: q.marks, topic: q.topic, read: Boolean(mine.get(String(q._id))?.read), saved: Boolean(mine.get(String(q._id))?.saved) }));
      const read = view.filter((q) => q.read).length;
      let shown = view;
      if (search) {
        const hitPaper = `${p.subject} ${p.exam} ${p.year}`.toLowerCase().includes(search);
        shown = hitPaper ? view : view.filter((q) => `${q.text} ${q.topic}`.toLowerCase().includes(search));
        if (!shown.length) continue;
      }
      if (filter === "unread" && read > 0) continue;
      if (filter === "saved") { shown = shown.filter((q) => q.saved); if (!shown.length) continue; }
      out.push({ ...paperView(p), questions: view.length, read, preview: shown.slice(0, search || filter === "saved" ? 8 : 3), more: Math.max(0, shown.length - (search || filter === "saved" ? 8 : 3)) });
    }

    // "Continue where you stopped": the latest question the student opened, in a paper they can still see.
    let resume = null;
    for (const pr of progress.slice(0, 20)) {
      const paper = papers.find((p) => String(p._id) === String(pr.paper));
      if (!paper) continue;
      const qs = await EssayQuestion.find({ paper: paper._id }).select("_id order label answerSource reviewed hidden").lean();
      const live = qs.filter(visible).sort((a, b) => a.order - b.order);
      const at = live.findIndex((q) => String(q._id) === String(pr.question));
      if (at < 0) continue;
      resume = { questionId: String(live[at]._id), label: live[at].label, position: at + 1, total: live.length, ...paperView(paper) };
      break;
    }
    res.json({ level, levels, myLevel: user.level, subjects, years, subject, year, filter, papers: out, resume, credits: await credits(user) });
  }));

  router.get("/papers/:id", wrap(async (req, res) => {
    const user = await student(req);
    if (!isId(req.params.id)) throw httpError(404, "Paper not found.");
    const paper = await EssayPaper.findById(req.params.id).lean();
    if (!paper || paper.status !== "published" || String(paper.courseId) !== String(user.courseId)) throw httpError(404, "This paper isn't available.");
    const qs = (await EssayQuestion.find({ paper: paper._id }).select("_id order label text marks topic answerSource reviewed hidden").lean()).filter(visible).sort((a, b) => a.order - b.order);
    const mine = new Map((await EssayProgress.find({ user: user._id, paper: paper._id }).select("question read saved").lean()).map((p) => [String(p.question), p]));
    res.json({
      paper: paperView(paper),
      questions: qs.map((q) => ({ id: String(q._id), label: q.label, text: q.text, marks: q.marks, topic: q.topic, read: Boolean(mine.get(String(q._id))?.read), saved: Boolean(mine.get(String(q._id))?.saved) })),
    });
  }));

  router.get("/credits", wrap(async (req, res) => res.json(await credits(await student(req)))));

  router.get("/questions/:id", wrap(async (req, res) => {
    const user = await student(req);
    const { q, paper } = await questionFor(req, user);
    const [pr, siblings] = await Promise.all([
      progressOf(user, q),
      EssayQuestion.find({ paper: paper._id }).select("_id order label answerSource reviewed hidden").lean(),
    ]);
    const live = siblings.filter(visible).sort((a, b) => a.order - b.order);
    const at = live.findIndex((x) => String(x._id) === String(q._id));
    const opened = (pr?.opened || []).filter((k) => q.bo && q.bo[k]);
    res.json({
      paper: paperView(paper),
      question: { id: String(q._id), label: q.label, text: q.text, marks: q.marks, topic: q.topic, parts: q.parts, answer: q.answer },
      position: at + 1, total: live.length,
      prev: at > 0 ? String(live[at - 1]._id) : null, next: at < live.length - 1 ? String(live[at + 1]._id) : null,
      progress: {
        read: Boolean(pr?.read), saved: Boolean(pr?.saved), points: pr?.points || "",
        bo: Object.fromEntries(opened.map((k) => [k, q.bo[k]])), followups: pr?.followups || [], check: pr?.check || null,
      },
      credits: await credits(user),
    });
  }));

  router.put("/questions/:id/progress", wrap(async (req, res) => {
    const user = await student(req);
    const { q } = await questionFor(req, user);
    const b = req.body || {}, set = {};
    if (typeof b.read === "boolean") set.read = b.read;
    if (typeof b.saved === "boolean") set.saved = b.saved;
    if (typeof b.points === "string") set.points = b.points.slice(0, 5000);
    if (!Object.keys(set).length) throw httpError(400, "Nothing to save.");
    const pr = await saveProgress(user, q, set);
    res.json({ read: Boolean(pr.read), saved: Boolean(pr.saved), points: pr.points || "" });
  }));

  // One of Bo's explanations. Written once per question and kept; each student pays one credit
  // the first time they open it, and never again for that question.
  router.post("/questions/:id/bo", wrap(async (req, res) => {
    const kind = req.body?.kind;
    if (!BO_KINDS.includes(kind)) throw httpError(400, "Choose simple, exam or quiz.");
    const user = await student(req);
    const { q } = await questionFor(req, user);
    const pr = await progressOf(user, q);
    if (pr?.opened?.includes(kind) && q.bo?.[kind]) return res.json({ kind, content: q.bo[kind], credits: await credits(user) });
    await needCredit(user);
    let content = q.bo?.[kind];
    if (!content) {
      content = { ...(await bo.explain(q, kind)), at: now() };
      await EssayQuestion.updateOne({ _id: q._id }, { $set: { [`bo.${kind}`]: content } });
    }
    await spend(user);
    await saveProgress(user, q, { opened: [...new Set([...(pr?.opened || []), kind])] });
    res.json({ kind, content, credits: await credits(user) });
  }));

  router.post("/questions/:id/ask", wrap(async (req, res) => {
    const text = str(req.body?.text, 500);
    if (text.length < 2) throw httpError(400, "Type your question for Bo.");
    const user = await student(req);
    const { q } = await questionFor(req, user);
    const pr = await progressOf(user, q);
    await needCredit(user);
    const a = await bo.followup(q, pr?.followups || [], text);
    await spend(user);
    const followups = [...(pr?.followups || []), { q: text, a, at: now() }].slice(-20);
    await saveProgress(user, q, { followups });
    res.json({ followups, credits: await credits(user) });
  }));

  router.post("/questions/:id/check", wrap(async (req, res) => {
    const answer = typeof req.body?.answer === "string" ? req.body.answer.trim().slice(0, 5000) : "";
    if (answer.split(/\s+/).filter(Boolean).length < 5) throw httpError(400, "Write a few points first, then Bo can check them.");
    const user = await student(req);
    const { q } = await questionFor(req, user);
    await needCredit(user);
    const result = await bo.check(q, answer);
    await spend(user);
    const check = { ...result, answer, at: now() };
    await saveProgress(user, q, { check, points: answer });
    res.json({ check, credits: await credits(user) });
  }));

  // "Send a paper": photos or a PDF of a past paper, for the team to add.
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
    fileFilter: (_req, file, cb) => cb(null, FILE_TYPES.has(file.mimetype)),
  }).array("files", MAX_FILES);
  const receive = (req, res, next) => upload(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE" ? "Each file must be 5 MB or smaller." : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE" ? `Send at most ${MAX_FILES} files.` : "Couldn't read the upload.";
    res.status(400).json({ message });
  });

  router.post("/submissions", receive, wrap(async (req, res) => {
    const user = await student(req);
    const files = req.files || [];
    if (!files.length) throw httpError(400, "Add at least one photo or PDF of the paper.");
    if (files.some((f) => !(isPdf(f) || hasImageSignature(f)))) throw httpError(400, "Send photos (JPG, PNG or WebP) or a PDF.");
    const subject = str(req.body?.subject, 80);
    if (subject.length < 2) throw httpError(400, "Which subject is the paper?");
    const since = new Date(now().getTime() - 24 * 3600 * 1000);
    const recent = await EssaySubmission.find({ user: user._id, createdAt: { $gte: since } }).select("_id").lean();
    if (recent.length >= SUBMISSIONS_PER_DAY) throw httpError(429, "Thanks! You've sent several papers today. Please send more tomorrow.");
    const level = [100, 200, 300, 400, 500, 600].includes(Number(req.body?.level)) ? Number(req.body.level) : user.level;
    const year = Number(req.body?.year);
    const sub = await EssaySubmission.create({
      user: user._id, courseId: user.courseId, level, subject, exam: str(req.body?.exam, 100),
      year: Number.isInteger(year) && year >= 1980 && year <= now().getFullYear() ? year : null,
      note: str(req.body?.note, 500), status: "new",
      files: files.map((f) => ({ name: str(f.originalname, 120), contentType: f.mimetype, size: f.size })),
    });
    for (const [index, f] of files.entries()) {
      await EssaySubmissionFile.create({ submission: sub._id, index, contentType: f.mimetype, data: f.buffer });
    }
    res.status(201).json({ id: String(sub._id), files: files.length });
  }));

  router.get("/submissions/mine", wrap(async (req, res) => {
    const user = await student(req);
    const subs = await EssaySubmission.find({ user: user._id }).sort({ createdAt: -1 }).limit(20).lean();
    res.json({ submissions: subs.map((s) => ({ id: String(s._id), subject: s.subject, exam: s.exam, year: s.year, status: s.status, files: s.files.length, createdAt: s.createdAt })) });
  }));

  return router;
}

function createDefaultEssayRouter() {
  const { createEssayBo } = require("../utils/essayBo");
  const { reserveTutorQuota, tutorAllowance } = require("../utils/tutorQuota");
  const TutorQuota = require("../models/TutorQuota");
  const User = require("../models/User");
  return createEssayRouter({
    EssayPaper: require("../models/EssayPaper"),
    EssayQuestion: require("../models/EssayQuestion"),
    EssayProgress: require("../models/EssayProgress"),
    EssaySubmission: require("../models/EssaySubmission"),
    EssaySubmissionFile: require("../models/EssaySubmissionFile"),
    Course: require("../models/Course"),
    User,
    bo: createEssayBo(),
    // The same allowance as the mistake tutor; invite bonus questions are used once today's run out.
    reserve: (userId, at) => reserveTutorQuota(userId, at, TutorQuota, User),
    allowance: (userId, bonus, at) => tutorAllowance(userId, bonus, at, TutorQuota),
  });
}

module.exports = { createEssayRouter, createDefaultEssayRouter };
