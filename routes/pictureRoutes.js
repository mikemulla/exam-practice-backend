const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const AiPicture = require("../models/AiPicture");
const AiPictureUnlock = require("../models/AiPictureUnlock");
const EssayPaper = require("../models/EssayPaper");
const EssayQuestion = require("../models/EssayQuestion");
const QuickReview = require("../models/QuickReview");
const TestResult = require("../models/TestResult");
const TutorQuota = require("../models/TutorQuota");
const User = require("../models/User");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
const { canAccessSubject } = require("../utils/levelAccess");
const { take: takeQuota } = require("../utils/tutorQuota");
const {
  PICTURE_NEW_CREDITS, PICTURE_SAVED_CREDITS, picturesEnabled, makePicture, problem,
} = require("../utils/aiPictures");

const STUCK_MS = 6 * 60 * 1000; // a drawing that takes longer than this has died (e.g. a server restart)
const USER_DAILY_NEW = 10;
// Every student gets one free picture a day. Opening a saved one costs Bambo nothing; a new drawing is
// paid for by Bambo, so only this many a day are free across the whole site (FREE_PICTURES_DAILY on Render).
const FREE_NEW_PER_DAY = 20;
const lagosDay = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos" }).format(now);
const dayOf = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
const validId = (v) => typeof v === "string" && mongoose.isValidObjectId(v);
const clip = (s, n) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// Error text from the AI services, safe to show in admin: anything that looks like a key is hidden.
const redact = (text) => String(text || "").replace(/\b(sk|key|AIza)[-_A-Za-z0-9*]{6,}/g, "[key hidden]").slice(0, 400);
const envNumber = (env, name, fallback) => { const n = Number(env[name]); return Number.isFinite(n) && n > 0 ? n : fallback; };

// The material a picture is drawn from. Shared pictures (`key`) never include anything personal.
async function loadReview(topicId, userId) {
  if (!validId(topicId)) throw problem(400, "Invalid topic.");
  const review = await QuickReview.findOne({ topicId, isPublished: true })
    .populate("topicId", "name").populate("subjectId", "name level courseId").lean();
  if (!review) throw problem(404, "There's no quick review for this topic.");
  const user = await User.findById(userId).select("courseId level").lean();
  if (!user || !canAccessSubject(review.subjectId, user)) throw problem(404, "You can't open this quick review.");
  const text = [
    review.summary,
    ...(review.sections || []).map((s) => `## ${s.heading}\n${(s.points || []).map((p) => `- ${p}`).join("\n")}`),
    review.extraNotes,
  ].filter(Boolean).join("\n\n");
  return { key: `review:${review._id}`, kind: "review", title: review.topicId?.name || "Quick review", text, sourceRef: `topic:${topicId}` };
}

async function loadQuestion(resultId, questionId, userId) {
  if (!validId(resultId) || !validId(questionId)) throw problem(400, "Invalid question link.");
  const result = await TestResult.findOne({ _id: resultId, userId }).select("+answers").lean();
  if (!result?.answers?.length) throw problem(404, "Submit a new test to get pictures for its questions.");
  const q = result.answers.find((a) => String(a.questionId) === questionId);
  if (!q) throw problem(404, "This question is not part of that test.");
  const options = (q.options || []).map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join("\n");
  const text = `Question: ${q.questionText}\nOptions:\n${options}\nCorrect answer: ${q.correctAnswer}\nExplanation: ${q.explanation || "(none given)"}`;
  return { key: `question:${questionId}`, kind: "question", title: clip(q.questionText, 120), text, sourceRef: `result:${resultId}/${questionId}` };
}

// A diagram the detailed answer of an essay question asks for. Shared by everyone, so it is drawn once.
async function loadDiagram(questionId, section, block, userId) {
  if (!validId(questionId)) throw problem(400, "Invalid question link.");
  const q = await EssayQuestion.findById(questionId).lean();
  const paper = q && (await EssayPaper.findById(q.paper).lean());
  const user = await User.findById(userId).select("courseId").lean();
  const visible = q && !q.hidden && (q.answerSource !== "written" || q.reviewed);
  if (!visible || !paper || paper.status !== "published" || !user || String(paper.courseId) !== String(user.courseId)) throw problem(404, "This question isn't available.");
  return diagramMaterial(q, paper, section, block);
}
function diagramMaterial(q, paper, section, block) {
  const s = q.answer?.sections?.[section];
  const note = s?.body?.[block];
  if (note?.type !== "note" || !/diagram/i.test(note.label || "")) throw problem(404, "There's no diagram here.");
  // If the answer is edited, its diagram gets a fresh drawing.
  const version = crypto.createHash("sha256").update(note.text).digest("hex").slice(0, 10);
  return {
    key: `essay:${q._id}:${section}:${block}:${version}`, kind: "essay", title: clip(q.topic || paper.subject, 120),
    // Only the words in the diagram box are drawn, not the rest of the essay.
    text: `Draw exactly this diagram, with every step and label it names, and nothing else:\n${note.text.replace(/\*\*/g, "")}\n\n(Topic, for context only: ${clip(q.topic || paper.subject, 120)})`,
    sourceRef: `essay:${q._id}/${section}/${block}`,
  };
}

function createPictureRouter({
  Picture = AiPicture,
  Unlock = AiPictureUnlock,
  Users = User,
  authenticate = verifyUserToken,
  adminAuth = verifyAdminToken,
  load = { review: loadReview, question: loadQuestion, diagram: loadDiagram },
  take = (id, max, now) => takeQuota(TutorQuota, id, max, now),
  taken = async (id) => Number((await TutorQuota.findById(id).select("count").lean())?.count || 0),
  maker = makePicture,
  env = process.env,
  now = () => new Date(),
  runJob = (fn) => setImmediate(fn),
  dbStats = async () => {
    const s = await mongoose.connection.db.stats();
    return (s.dataSize || 0) + (s.indexSize || 0);
  },
} = {}) {
  const router = express.Router();
  const storageCap = () => envNumber(env, "PICTURE_STORAGE_MB", 150) * 1024 * 1024;
  const keepDays = () => envNumber(env, "PICTURE_KEEP_DAYS", 30);

  // Deletes the image of every picture nobody has opened for keepDays() days, to keep the free
  // database plan from filling up. Pictures the admin approved are kept. Runs at most once an hour,
  // when a student asks for a new picture or the admin opens the pictures page (no cron needed).
  let lastCleanup = 0;
  async function cleanup(force = false) {
    const t = now().getTime();
    if (!force && t - lastCleanup < 60 * 60 * 1000) return 0;
    lastCleanup = t;
    const cutoff = new Date(t - keepDays() * 24 * 60 * 60 * 1000);
    const result = await Picture.updateMany(
      { status: "ready", approved: false, lastOpenedAt: { $lt: cutoff } },
      {
        $set: { status: "expired", size: 0, failMessage: `This picture was cleared because nobody opened it for ${keepDays()} days. Ask Dr. Bo to draw it again.` },
        $unset: { data: 1, key: 1 },
      },
    );
    return result?.modifiedCount || 0;
  }
  const touch = (id) => Picture.updateOne(
    { _id: id, lastOpenedAt: { $lt: new Date(now().getTime() - 60 * 60 * 1000) } },
    { $set: { lastOpenedAt: now() } },
  ).catch(() => {});

  function source(input, userId) {
    if (input.kind === "review") return load.review(String(input.topicId || ""), userId);
    if (input.kind === "question") return load.question(String(input.resultId || ""), String(input.questionId || ""), userId);
    if (input.kind === "essay") return load.diagram(String(input.questionId || ""), Number(input.section), Number(input.block), userId);
    throw problem(400, "Choose a quick review or a question to draw.");
  }

  async function balanceOf(userId) {
    const user = await Users.findById(userId).select("tutorBonus").lean();
    return Math.max(0, Number(user?.tutorBonus || 0));
  }
  const hasFree = async (userId) => !(await Unlock.exists({ userId, freeDay: lagosDay(now()) }));
  const freeNewKey = () => `pic-free-day:${lagosDay(now())}`;
  const freeNewMax = () => envNumber(env, "FREE_PICTURES_DAILY", FREE_NEW_PER_DAY);

  // Charge for a picture and record that this student may open it. One a day is free.
  async function payFor(userId, pictureId, price, mayBeFree = true, onlyFree = false) {
    if (mayBeFree && (await hasFree(userId))) {
      try {
        await Unlock.create({ userId, pictureId, credits: 0, freeDay: lagosDay(now()) });
        return { credits: 0, free: true };
      } catch (error) {
        if (error.code !== 11000) throw error; // lost a race for the free picture: pay instead
      }
    }
    if (onlyFree) throw problem(409, "You've already used today's free picture. The next one is free tomorrow.", { reason: "free_used" });
    const spent = await Users.findOneAndUpdate({ _id: userId, tutorBonus: { $gte: price } }, { $inc: { tutorBonus: -price } }, { new: true });
    if (!spent) {
      const balance = await balanceOf(userId);
      throw problem(402, `This picture needs ${price} AI credits and you have ${balance}. Buy credits on the AI credits page.`, { reason: "credits" });
    }
    try {
      await Unlock.create({ userId, pictureId, credits: price, free: false });
    } catch (error) {
      await Users.updateOne({ _id: userId }, { $inc: { tutorBonus: price } });
      if (error.code === 11000) return { credits: 0, free: false }; // already theirs
      throw error;
    }
    return { credits: price, free: false };
  }

  // A picture that didn't work: refund everyone who paid, and free its key for a fresh drawing.
  async function failPicture(id, reason, message, extra = {}) {
    const updated = await Picture.findOneAndUpdate(
      { _id: id, status: "drawing" },
      { $set: { status: "failed", stage: "done", failReason: reason, failMessage: message, ...extra }, $unset: { key: 1 } },
      { new: true },
    );
    if (!updated) return;
    const unlocks = await Unlock.find({ pictureId: id }).lean();
    for (const u of unlocks) {
      if (u.credits > 0) await Users.updateOne({ _id: u.userId }, { $inc: { tutorBonus: u.credits } });
    }
    await Unlock.deleteMany({ pictureId: id });
  }

  async function runPictureJob(id, material) {
    const tally = { cost: 0 };
    try {
      const result = await maker(material, {
        env,
        tally,
        onStage: (stage) => Picture.updateOne({ _id: id, status: "drawing" }, { $set: { stage } }),
      });
      if (result.ok) {
        await Picture.updateOne({ _id: id, status: "drawing" }, {
          $set: {
            status: "ready", stage: "done", data: result.b64, contentType: result.contentType,
            size: Math.floor((result.b64.length * 3) / 4), brief: result.brief, check: result.check,
            attempts: result.attempts, costUsd: tally.cost,
          },
        });
      } else {
        if (result.error) console.error("Picture job error:", redact(result.error));
        await failPicture(id, result.reason, result.message, {
          costUsd: tally.cost, errorDetail: redact(result.error),
          ...(result.brief ? { brief: result.brief } : {}), ...(result.check ? { check: result.check } : {}),
        });
      }
    } catch (error) {
      console.error("Picture job crashed:", error);
      await failPicture(id, "error", "Dr. Bo couldn't finish the picture. Your credits are back; please try again later.", { costUsd: tally.cost, errorDetail: redact(error.message) }).catch(() => {});
    }
  }

  const publicPicture = (p, extra = {}) => ({
    id: String(p._id), status: p.status, stage: p.stage, title: p.title, kind: p.kind,
    request: p.request || "", approved: Boolean(p.approved), removed: Boolean(p.hidden),
    failReason: p.failReason || "", failMessage: p.failMessage || "", keepDays: keepDays(), ...extra,
  });

  async function storageUsed() {
    const rows = await Picture.find({ status: "ready", size: { $gt: 0 } }).select("size").lean();
    return rows.reduce((n, r) => n + (r.size || 0), 0);
  }

  // ---------- admin ----------
  router.get("/admin/stats", adminAuth, async (req, res) => {
    try {
      await cleanup().catch((error) => console.error("Picture cleanup failed:", error));
      const all = await Picture.find({}).select("status size costUsd createdAt reportCount approved hidden").lean();
      const t = now();
      const today = dayOf(t);
      const month = today.slice(0, 7);
      const sum = (rows, f) => rows.reduce((n, r) => n + (Number(r[f]) || 0), 0);
      const inDay = all.filter((r) => dayOf(new Date(r.createdAt)) === today);
      const inMonth = all.filter((r) => dayOf(new Date(r.createdAt)).startsWith(month));
      let databaseBytes = null;
      try { databaseBytes = await dbStats(); } catch { databaseBytes = null; }
      res.json({
        enabled: picturesEnabled(env),
        ready: all.filter((r) => r.status === "ready" && !r.hidden).length,
        failed: all.filter((r) => r.status === "failed").length,
        expired: all.filter((r) => r.status === "expired").length,
        keepDays: keepDays(),
        reported: all.filter((r) => r.reportCount > 0 && !r.hidden).length,
        unchecked: all.filter((r) => r.status === "ready" && !r.approved && !r.hidden).length,
        storageBytes: sum(all.filter((r) => r.status === "ready"), "size"),
        storageCapBytes: storageCap(),
        databaseBytes,
        databaseCapBytes: 512 * 1024 * 1024,
        costTodayUsd: sum(inDay, "costUsd"),
        costMonthUsd: sum(inMonth, "costUsd"),
        drawnToday: inDay.length,
        prices: { newPicture: PICTURE_NEW_CREDITS, savedPicture: PICTURE_SAVED_CREDITS },
      });
    } catch (error) { respond(error, res); }
  });

  router.get("/admin/list", adminAuth, async (req, res) => {
    try {
      const filter = String(req.query.filter || "all");
      const query = {
        reported: { reportCount: { $gt: 0 }, hidden: false },
        unchecked: { status: "ready", approved: false, hidden: false },
        failed: { status: "failed" },
        all: {},
      }[filter];
      if (!query) throw problem(400, "Unknown filter.");
      const page = Math.max(1, Number(req.query.page) || 1);
      const rows = await Picture.find(query).select("-data").sort({ createdAt: -1 }).skip((page - 1) * 30).limit(30).lean();
      const total = await Picture.countDocuments(query);
      res.json({ pictures: rows.map((p) => ({ ...publicPicture(p), sourceRef: p.sourceRef, size: p.size, costUsd: p.costUsd, attempts: p.attempts, check: p.check, brief: p.brief, reports: p.reports, errorDetail: p.errorDetail || "", unlocks: p.unlocks, createdAt: p.createdAt, hidden: p.hidden })), total, page });
    } catch (error) { respond(error, res); }
  });

  router.get("/admin/:id/image", adminAuth, async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      const p = await Picture.findById(req.params.id).select("+data contentType").lean();
      if (!p?.data) throw problem(404, "No picture stored.");
      res.set("Cache-Control", "private, max-age=3600").type(p.contentType || "image/webp").send(Buffer.from(p.data, "base64"));
    } catch (error) { respond(error, res); }
  });

  router.put("/admin/:id/approve", adminAuth, async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      const approved = req.body?.approved !== false;
      const p = await Picture.findOneAndUpdate({ _id: req.params.id, status: "ready" }, { $set: { approved } }, { new: true });
      if (!p) throw problem(404, "Picture not found.");
      res.json({ ok: true, approved });
    } catch (error) { respond(error, res); }
  });

  // Removes a wrong picture: deletes the image (frees storage) and lets the next request draw a new one.
  router.put("/admin/:id/remove", adminAuth, async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      const p = await Picture.findOneAndUpdate({ _id: req.params.id }, { $set: { hidden: true, size: 0, approved: false }, $unset: { key: 1, data: 1 } }, { new: true });
      if (!p) throw problem(404, "Picture not found.");
      res.json({ ok: true });
    } catch (error) { respond(error, res); }
  });

  // ---------- students ----------
  router.use(authenticate);

  router.get("/quote", async (req, res) => {
    try {
      const ctx = await source(req.query, req.userId);
      const saved = await Picture.findOne({ key: ctx.key, status: { $in: ["ready", "drawing"] } }).select("_id status").lean();
      const mine = saved ? await Unlock.exists({ userId: req.userId, pictureId: saved._id }) : null;
      res.json({
        enabled: picturesEnabled(env),
        saved: Boolean(saved),
        pictureId: mine ? String(saved._id) : null,
        priceNew: PICTURE_NEW_CREDITS,
        priceSaved: PICTURE_SAVED_CREDITS,
        firstFree: (await hasFree(req.userId)) && (Boolean(saved) || (await taken(freeNewKey())) < freeNewMax()),
        freeDaily: true,
        freeFull: !saved && (await taken(freeNewKey())) >= freeNewMax(), // today's free drawings are used up, site-wide
        balance: await balanceOf(req.userId),
      });
    } catch (error) { respond(error, res); }
  });

  router.post("/", async (req, res) => {
    try {
      if (!picturesEnabled(env)) throw problem(503, "Dr. Bo's pictures aren't switched on yet.");
      const body = req.body || {};
      if (body.request !== undefined && typeof body.request !== "string") throw problem(400, "Send what you'd like drawn as text.");
      const request = clip(body.request || "", 300);
      const ctx = await source(body, req.userId);
      const key = request ? null : ctx.key;

      const openSaved = async (existing) => {
        const mine = await Unlock.exists({ userId: req.userId, pictureId: existing._id });
        let paid = { credits: 0, free: false };
        if (!mine) {
          paid = await payFor(req.userId, existing._id, PICTURE_SAVED_CREDITS, true, body.free === true);
          await Picture.updateOne({ _id: existing._id }, { $inc: { unlocks: 1 }, $set: { lastOpenedAt: now() } });
        }
        return res.json(publicPicture(existing, { saved: true, charged: paid.credits, free: paid.free }));
      };

      if (key) {
        const existing = await Picture.findOne({ key, status: { $in: ["ready", "drawing"] } }).select("-data").lean();
        if (existing) return await openSaved(existing);
      }

      // A new drawing.
      let freeLeft = (await hasFree(req.userId)) && (await taken(freeNewKey())) < freeNewMax();
      // They tapped "free": never charge credits instead without asking.
      if (body.free === true && !freeLeft) throw problem(409, "Today's free drawings have just run out. Saved pictures still open free, and there are more free drawings tomorrow.", { reason: "free_full" });
      if (!freeLeft) {
        const balance = await balanceOf(req.userId);
        if (balance < PICTURE_NEW_CREDITS) {
          throw problem(402, `A new picture needs ${PICTURE_NEW_CREDITS} AI credits and you have ${balance}. Buy credits on the AI credits page.`, { reason: "credits" });
        }
      }
      await cleanup().catch((error) => console.error("Picture cleanup failed:", error));
      if ((await storageUsed()) >= storageCap()) {
        throw problem(507, "Dr. Bo's picture shelf is full right now, so he can't draw new pictures. Saved pictures still open. Please try again later.");
      }
      const t = now();
      const day = dayOf(t);
      if (!(await take(`pic-user-day:${req.userId}:${day}`, USER_DAILY_NEW, t))) {
        throw problem(429, `You've asked for ${USER_DAILY_NEW} new pictures today. Saved pictures still open; new ones are back tomorrow.`);
      }
      if (!(await take(`pic-day:${day}`, envNumber(env, "PICTURE_DAILY_LIMIT", 150), t))) {
        throw problem(429, "Dr. Bo has drawn all the pictures he can for today. Please try again tomorrow.");
      }

      if (freeLeft) freeLeft = await take(freeNewKey(), freeNewMax(), t);
      if (body.free === true && !freeLeft) throw problem(409, "Today's free drawings have just run out. Saved pictures still open free, and there are more free drawings tomorrow.", { reason: "free_full" });

      let pic;
      try {
        pic = await Picture.create({
          ...(key ? { key } : {}), kind: request ? "custom" : ctx.kind, title: ctx.title, request,
          sourceRef: ctx.sourceRef, createdBy: req.userId, status: "drawing", stage: "planning", lastOpenedAt: now(),
        });
      } catch (error) {
        if (error.code !== 11000 || !key) throw error;
        // Another student started this exact picture a moment ago: share theirs.
        const existing = await Picture.findOne({ key, status: { $in: ["ready", "drawing"] } }).select("-data").lean();
        if (existing) return await openSaved(existing);
        throw error;
      }
      let paid;
      try {
        paid = await payFor(req.userId, pic._id, PICTURE_NEW_CREDITS, freeLeft, body.free === true);
      } catch (error) {
        await Picture.deleteOne({ _id: pic._id });
        throw error;
      }
      await Picture.updateOne({ _id: pic._id }, { $inc: { unlocks: 1 } });
      runJob(() => runPictureJob(pic._id, { title: ctx.title, text: ctx.text, request }));
      res.status(202).json(publicPicture(pic, { saved: false, charged: paid.credits, free: paid.free }));
    } catch (error) { respond(error, res); }
  });

  router.get("/:id", async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      let p = await Picture.findById(req.params.id).select("-data").lean();
      if (!p) throw problem(404, "Picture not found.");
      if (p.status === "drawing" && now().getTime() - new Date(p.updatedAt || p.createdAt).getTime() > STUCK_MS) {
        await failPicture(p._id, "stuck", "Dr. Bo got interrupted while drawing. Your credits are back; please try again.");
        p = await Picture.findById(req.params.id).select("-data").lean();
      }
      if (p.status === "failed" || p.status === "expired") return res.json(publicPicture(p));
      if (!(await Unlock.exists({ userId: req.userId, pictureId: p._id }))) throw problem(404, "Open this picture from its quick review or question first.");
      res.json(publicPicture(p));
    } catch (error) { respond(error, res); }
  });

  router.get("/:id/image", async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      if (!(await Unlock.exists({ userId: req.userId, pictureId: req.params.id }))) throw problem(404, "Open this picture from its quick review or question first.");
      const p = await Picture.findById(req.params.id).select("+data contentType status hidden").lean();
      if (!p || p.hidden || p.status !== "ready" || !p.data) throw problem(404, "This picture isn't available.");
      touch(p._id);
      res.set("Cache-Control", "private, max-age=86400").type(p.contentType || "image/webp").send(Buffer.from(p.data, "base64"));
    } catch (error) { respond(error, res); }
  });

  router.post("/:id/report", async (req, res) => {
    try {
      if (!validId(req.params.id)) throw problem(400, "Invalid picture.");
      const note = clip(req.body?.note || "", 500);
      if (!(await Unlock.exists({ userId: req.userId, pictureId: req.params.id }))) throw problem(404, "Open this picture first.");
      const p = await Picture.findOneAndUpdate(
        { _id: req.params.id, "reports.userId": { $ne: req.userId } },
        { $push: { reports: { userId: req.userId, note, at: now() } }, $inc: { reportCount: 1 } },
        { new: true },
      );
      res.json({ ok: true, alreadyReported: !p });
    } catch (error) { respond(error, res); }
  });

  router.runPictureJob = runPictureJob; // for tests
  router.cleanup = cleanup;
  return router;
}

function respond(error, res) {
  if (!error.status) console.error("Picture route error:", error);
  res.status(error.status || 500).json({
    message: error.status ? error.message : "Something went wrong with Dr. Bo's pictures. Please try again.",
    ...(error.reason ? { reason: error.reason } : {}),
  });
}

const createDefaultPictureRouter = () => createPictureRouter();
module.exports = { createPictureRouter, createDefaultPictureRouter, loadReview, loadQuestion, diagramMaterial };
