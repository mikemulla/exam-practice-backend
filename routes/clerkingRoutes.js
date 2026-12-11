const express = require("express");
const { verifyUserToken } = require("../middleware/authMiddleware");
const library = require("../clerking");
const { publicCase, canSee, SYSTEM_LABELS, HISTORY_SECTIONS, POSTINGS } = require("../clerking/format");
const { matchInvestigations } = require("../clerking/investigations");
const { factList, generatePatientReply } = require("../clerking/ai");
const { markPresentation, vivaTurn } = require("../clerking/marking");
const { fullClerking } = require("../clerking/review");
const quota = require("../clerking/quota");

const LANGUAGES = ["english", "pidgin", "mixed"];
const MODES = ["guided", "blind"];
// Time spent clerking: gaps between actions count up to this much (longer gaps mean they left).
const IDLE_CAP_MS = 5 * 60000;
const DRAFT_FIELDS = { summary: 2500, differentials: 1200, investigations: 1200, management: 2000 };
// How many times the student can reply in the viva (each reply is one AI call).
const vivaReplies = () => Math.max(1, Math.min(10, Math.round(Number(process.env.CLERKING_VIVA_REPLIES)) || 4));

// The viva conversation: the opening question from marking, then student and consultant turns.
// Older sessions had a single reply (vivaReply); they show as a finished conversation.
function vivaChat(session) {
  const opening = session.marking?.viva;
  if (!opening) return { turns: [], done: true, left: 0 };
  const first = { role: "consultant", text: "", ask: opening, grade: null, at: session.finishedAt || null };
  if (session.vivaReply) {
    const v = session.vivaReply;
    return {
      turns: [first, { role: "student", text: v.answer, at: v.at }, { role: "consultant", text: v.reply, ask: "", grade: v.grade, at: v.at }],
      done: true, left: 0,
    };
  }
  const rest = (session.vivaTurns || []).map((t) => ({ role: t.role, text: t.text || "", ask: t.ask || "", grade: t.grade || null, at: t.at }));
  const left = Math.max(0, vivaReplies() - rest.filter((t) => t.role === "student").length);
  return { turns: [first, ...rest], done: Boolean(session.vivaDone) || left === 0, left };
}

// Active time on a case, from the times of its messages, examinations and tests.
function activeMs(session) {
  const times = [session.startedAt, ...(session.turns || []).map((t) => t.at), ...(session.events || []).map((e) => e.at), session.draftAt]
    .filter(Boolean).map((t) => new Date(t).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < times.length; i++) total += Math.min(times[i] - times[i - 1], IDLE_CAP_MS);
  return total;
}
const isObjectId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

function firstVivaReply(session) {
  const [a, b] = session.vivaTurns || [];
  return a && b ? { answer: a.text, reply: b.text, grade: b.grade === "question" ? "partly" : b.grade, at: b.at } : null;
}

function createClerkingRouter({
  User, ClerkingSession, cases = library, generate = generatePatientReply, mark = markPresentation, viva = vivaTurn,
  reserveCase = quota.reserveCase, reserveMessage = quota.reserveMessage, casesLeftToday = quota.casesLeftToday,
  now = () => new Date(), authenticate = verifyUserToken,
}) {
  const router = express.Router();
  router.use(authenticate);

  const send = (res, error, fallback) => {
    if (error.status) return res.status(error.status).json({ message: error.message, ...(error.reason ? { reason: error.reason } : {}), ...error.extra });
    console.error(fallback, error);
    res.status(500).json({ message: fallback });
  };

  // What the student sees for a session (never the answer, checklist or unrequested findings).
  function view(session) {
    const c = cases.getCase(session.caseId);
    const facts = factList(c);
    const covered = new Set(session.covered || []);
    const done = new Set(facts.filter((f, i) => covered.has(i)).map((f) => (f.section === "negatives" ? "hpc" : f.section)));
    return {
      id: String(session._id),
      status: session.status,
      language: session.language,
      mode: session.mode || "guided",
      startedAt: session.startedAt,
      activeMs: activeMs(session),
      draft: session.status === "clerking" ? session.draft || null : undefined,
      consultants: session.status === "clerking" ? cases.consultants() : undefined,
      case: {
        ...publicCase(c),
        postingName: POSTINGS[c.posting],
        speakerName: c.speaker.name || null,
      },
      turns: (session.turns || []).map((t) => ({ role: t.role, text: t.text, at: t.at })),
      progress: HISTORY_SECTIONS.map(([key, label]) => ({ key, label, done: done.has(key) })),
      systems: Object.keys(c.examination).map((key) => ({ key, label: SYSTEM_LABELS[key] })),
      findings: (session.examined || []).map((key) => ({ key, label: SYSTEM_LABELS[key], text: c.examination[key] })),
      results: (session.requested || []).filter((k) => c.investigations[k]).map((test) => ({ test, result: c.investigations[test] })),
      // Examinations and results in the order they happened, to show inside the chat.
      events: (session.events || [])
        .map((e) => (e.kind === "exam"
          ? c.examination[e.key] && { kind: "exam", key: e.key, label: SYSTEM_LABELS[e.key], text: c.examination[e.key], at: e.at }
          : c.investigations[e.key] && { kind: "lab", key: e.key, label: e.key, text: c.investigations[e.key], at: e.at }))
        .filter(Boolean),
      messagesLeft: Math.max(0, quota.LIMITS.messagesPerCase() - (session.turns || []).filter((t) => t.role === "student").length),
      // Only after marking: the score, the consultant's feedback and the full answer.
      result: session.status === "marked" && session.marking ? {
        score: session.score,
        consultant: cases.consultants().find((x) => x.id === session.consultantId) || null,
        sections: session.marking.sections,
        items: session.marking.items,
        feedback: session.marking.feedback,
        missed: session.marking.missed,
        viva: session.marking.viva,
        vivaChat: vivaChat(session),
        // The first exchange in the old one-reply shape, for pages loaded before this update.
        vivaReply: session.vivaReply || firstVivaReply(session),
        presentation: session.presentation,
        answer: { diagnosis: c.answer.diagnosis, differentials: c.answer.differentials, management: c.answer.management },
        vivaQuestions: c.viva,
        teaching: c.teaching,
        // The complete clerking of this patient, with what came up in theirs.
        clerking: fullClerking(c, session),
      } : null,
    };
  }

  async function mine(req) {
    if (!isObjectId(req.params.id)) throw httpError(404, "That clerking session was not found.");
    const session = await ClerkingSession.findOne({ _id: req.params.id, userId: req.userId });
    if (!session) throw httpError(404, "That clerking session was not found.");
    return session;
  }
  const open = (session) => {
    if (session.status === "abandoned") throw httpError(409, "You started this patient again. Open the new attempt from the case list.", { reason: "restarted" });
    if (session.status !== "clerking") throw httpError(409, "You've already presented this patient.", { reason: "presented" });
  };

  // The case they were last working on, for "Continue where you stopped".
  async function latestOpen(userId) {
    const rows = await ClerkingSession.find({ userId, status: "clerking" }).sort({ updatedAt: -1 }).limit(1).lean();
    const s = rows[0];
    const c = s && cases.getCase(s.caseId);
    if (!c) return null;
    const last = [s.startedAt, ...(s.turns || []).map((t) => t.at), ...(s.events || []).map((e) => e.at), s.draftAt]
      .filter(Boolean).map((t) => new Date(t).getTime()).reduce((m, t) => Math.max(m, t), 0);
    return {
      id: String(s._id),
      caseId: c.id,
      title: c.title,
      avatar: c.avatar,
      firstName: c.patient.firstName,
      age: c.patient.age,
      postingName: POSTINGS[c.posting],
      asked: (s.turns || []).filter((t) => t.role === "student").length,
      examined: (s.examined || []).length,
      tests: (s.requested || []).length,
      drafting: Boolean(s.draft && Object.values(s.draft).some((v) => typeof v === "string" && v.trim())),
      lastActiveAt: last ? new Date(last) : null,
    };
  }

  // The case picker: postings for the student's level, their past scores, today's allowance.
  router.get("/cases", async (req, res) => {
    try {
      const user = await User.findById(req.userId).select("level").lean();
      if (!user) throw httpError(404, "User not found");
      const lists = cases.casesForLevel(user.level);
      const past = await ClerkingSession.find({ userId: req.userId }).select("caseId status startedAt score").sort({ startedAt: -1 }).limit(300).lean();
      const mark = (list) => list.map((p) => ({
        ...p,
        cases: p.cases.map((c) => {
          const mineFor = past.filter((s) => s.caseId === c.id);
          const best = mineFor.filter((s) => typeof s.score === "number").reduce((m, s) => Math.max(m, s.score), -1);
          const inProgress = mineFor.find((s) => s.status === "clerking");
          return { ...c, attempts: mineFor.length, best: best >= 0 ? best : null, inProgress: inProgress ? String(inProgress._id) : null };
        }),
      }));
      res.json({
        level: user.level,
        main: mark(lists.main),
        other: mark(lists.other),
        consultants: cases.consultants(),
        casesLeftToday: await casesLeftToday(req.userId, now()),
        resume: await latestOpen(req.userId),
      });
    } catch (error) {
      send(res, error, "Couldn't load the cases");
    }
  });

  // Start a case, or carry on with one they started and haven't presented yet (that never uses today's
  // allowance, however long ago they started). restart: true abandons it and starts a fresh attempt.
  router.post("/sessions", async (req, res) => {
    try {
      const { caseId } = req.body || {};
      const language = LANGUAGES.includes(req.body?.language) ? req.body.language : "english";
      const mode = MODES.includes(req.body?.mode) ? req.body.mode : "guided";
      const c = typeof caseId === "string" ? cases.getCase(caseId) : null;
      if (!c) throw httpError(404, "That case was not found.");
      const user = await User.findById(req.userId).select("level").lean();
      if (!user) throw httpError(404, "User not found");
      if (!canSee(c, user.level)) throw httpError(409, "This case opens at a higher level.", { reason: "level" });
      const existing = await ClerkingSession.findOne({ userId: req.userId, caseId: c.id, status: "clerking" }, null, { sort: { startedAt: -1 } });
      if (existing && req.body?.restart !== true) return res.json(view(existing));
      await reserveCase(req.userId, now());
      if (existing) await ClerkingSession.updateMany({ userId: req.userId, caseId: c.id, status: "clerking" }, { $set: { status: "abandoned", finishedAt: now() } });
      const opening = language === "english" ? c.speaker.opening.english : c.speaker.opening.pidgin;
      const session = await ClerkingSession.create({
        userId: req.userId, caseId: c.id, language, mode, startedAt: now(),
        turns: [{ role: "patient", text: opening, at: now() }],
      });
      res.status(201).json(view(session));
    } catch (error) {
      send(res, error, "Couldn't start the case");
    }
  });

  router.get("/sessions/:id", async (req, res) => {
    try {
      res.json(view(await mine(req)));
    } catch (error) {
      send(res, error, "Couldn't load the case");
    }
  });

  // Ask the patient a question.
  router.post("/sessions/:id/messages", async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text.trim().replace(/\s+/g, " ") : "";
    let claimed = null;
    try {
      if (!text || text.length > 500) throw httpError(400, "Type a question for the patient (up to 500 characters).");
      const session = await mine(req);
      open(session);
      const asked = session.turns.filter((t) => t.role === "student").length;
      if (asked >= quota.LIMITS.messagesPerCase()) throw httpError(409, "You've asked a lot of questions on this case. Time to examine and present.", { reason: "case_limit" });
      // One question at a time per session.
      claimed = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId, status: "clerking", busyUntil: { $lt: now() } },
        { $set: { busyUntil: new Date(now().getTime() + 30000) } },
        { new: true },
      );
      if (!claimed) throw httpError(409, "The patient is still answering your last question.", { reason: "busy" });
      await reserveMessage(req.userId, now());
      const c = cases.getCase(session.caseId);
      const turns = [...claimed.turns.map((t) => ({ role: t.role, text: t.text })), { role: "student", text }];
      const { reply, covered } = await generate({ c, language: claimed.language, turns });
      const at = now();
      const saved = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId },
        {
          $push: { turns: { $each: [{ role: "student", text, at }, { role: "patient", text: reply, at }] } },
          $addToSet: { covered: { $each: covered } },
          $inc: { aiCalls: 1 },
          $set: { busyUntil: new Date(0) },
        },
        { new: true },
      );
      claimed = null;
      res.json(view(saved));
    } catch (error) {
      if (claimed) await ClerkingSession.updateOne({ _id: claimed._id }, { $set: { busyUntil: new Date(0) } }).catch(() => {});
      send(res, error, "The patient couldn't answer. Please ask again.");
    }
  });

  // Examine one system: the findings come from the case, never from the AI.
  router.post("/sessions/:id/examine", async (req, res) => {
    try {
      const session = await mine(req);
      open(session);
      const c = cases.getCase(session.caseId);
      const system = req.body?.system;
      if (typeof system !== "string" || !c.examination[system]) throw httpError(400, "Choose a part of the examination.");
      const saved = (session.examined || []).includes(system)
        ? session
        : await ClerkingSession.findOneAndUpdate(
          { _id: session._id, userId: req.userId },
          { $addToSet: { examined: system }, $push: { events: { kind: "exam", key: system, at: now() } } },
          { new: true },
        );
      res.json({ ...view(saved), finding: { key: system, label: SYSTEM_LABELS[system], text: c.examination[system] } });
    } catch (error) {
      send(res, error, "Couldn't examine the patient");
    }
  });

  // Request investigations by name ("FBC, E/U/Cr, chest X-ray").
  router.post("/sessions/:id/investigations", async (req, res) => {
    try {
      const request = typeof req.body?.request === "string" ? req.body.request.trim() : "";
      if (!request || request.length > 200) throw httpError(400, "Type the tests you want, e.g. FBC, E/U/Cr, chest X-ray.");
      const session = await mine(req);
      open(session);
      const c = cases.getCase(session.caseId);
      const found = matchInvestigations(c, request);
      const fresh = found.filter((k) => !(session.requested || []).includes(k));
      const saved = fresh.length
        ? await ClerkingSession.findOneAndUpdate(
          { _id: session._id, userId: req.userId },
          { $addToSet: { requested: { $each: fresh } }, $push: { events: { $each: fresh.map((key) => ({ kind: "lab", key, at: now() })) } } },
          { new: true },
        )
        : session;
      res.json({
        ...view(saved),
        matched: found.map((test) => ({ test, result: c.investigations[test] })),
        note: found.length ? null : "That isn't available for this patient. If it matters, say why you'd request it when you present.",
      });
    } catch (error) {
      send(res, error, "Couldn't get the results");
    }
  });

  // Save the Present form as they type. No AI call, so it doesn't use any allowance.
  router.put("/sessions/:id/draft", async (req, res) => {
    try {
      const session = await mine(req);
      open(session);
      const draft = {};
      for (const [k, n] of Object.entries(DRAFT_FIELDS)) draft[k] = typeof req.body?.[k] === "string" ? req.body[k].slice(0, n) : "";
      draft.consultant = cases.CONSULTANTS[req.body?.consultant] ? req.body.consultant : null;
      await ClerkingSession.updateOne({ _id: session._id, userId: req.userId, status: "clerking" }, { $set: { draft, draftAt: now() } });
      res.json({ saved: true, at: now() });
    } catch (error) {
      send(res, error, "Couldn't save your notes");
    }
  });

  // For the dashboard card: today's allowance, the student's best score, and the case to continue.
  router.get("/summary", async (req, res) => {
    try {
      const marked = await ClerkingSession.find({ userId: req.userId, status: "marked" }).select("score").lean();
      res.json({
        casesLeftToday: await casesLeftToday(req.userId, now()),
        marked: marked.length,
        best: marked.length ? Math.max(...marked.map((s) => Number(s.score) || 0)) : null,
        resume: await latestOpen(req.userId),
      });
    } catch (error) {
      send(res, error, "Couldn't load clerking");
    }
  });

  // The viva after marking: the student replies (an answer, or a question of their own) and the
  // consultant reacts and asks the next question, up to vivaReplies() times. It doesn't change the score.
  router.post("/sessions/:id/viva", async (req, res) => {
    let claimed = null;
    try {
      const raw = typeof req.body?.message === "string" ? req.body.message : req.body?.answer;
      const text = typeof raw === "string" ? raw.trim() : "";
      if (text.length < 2 || text.length > 400) throw httpError(400, "Reply in a sentence or two.");
      const session = await mine(req);
      if (session.status !== "marked" || !session.marking?.viva) throw httpError(409, "Present the patient first.", { reason: "not_marked" });
      if (vivaChat(session).done) throw httpError(409, "The viva is over.", { reason: "viva_over" });
      // One reply at a time per session.
      claimed = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId, status: "marked", busyUntil: { $lt: now() } },
        { $set: { busyUntil: new Date(now().getTime() + 30000) } },
        { new: true },
      );
      if (!claimed) throw httpError(409, "The consultant is still replying.", { reason: "busy" });
      const chat = vivaChat(claimed);
      if (chat.done) throw httpError(409, "The viva is over.", { reason: "viva_over" });
      await reserveMessage(req.userId, now());
      const final = chat.left <= 1;
      const out = await viva({
        c: cases.getCase(claimed.caseId), consultantId: claimed.consultantId, turns: chat.turns, message: text, final,
        missed: claimed.marking.missed || [], presentation: claimed.presentation,
      });
      const at = now();
      const saved = await ClerkingSession.findOneAndUpdate(
        { _id: claimed._id, userId: req.userId },
        {
          $push: { vivaTurns: { $each: [{ role: "student", text, at }, { role: "consultant", text: out.reply, ask: final ? "" : out.ask, grade: out.grade, at }] } },
          $set: { busyUntil: new Date(0), ...(final || !out.ask ? { vivaDone: true } : {}) },
          $inc: { aiCalls: 1 },
        },
        { new: true },
      );
      claimed = null;
      res.json(view(saved));
    } catch (error) {
      if (claimed) await ClerkingSession.updateOne({ _id: claimed._id }, { $set: { busyUntil: new Date(0) } }).catch(() => {});
      send(res, error, "The consultant couldn't reply. Please try again.");
    }
  });

  // The student ends the viva early. No AI call.
  router.post("/sessions/:id/viva/end", async (req, res) => {
    try {
      const session = await mine(req);
      if (session.status !== "marked") throw httpError(409, "Present the patient first.", { reason: "not_marked" });
      const saved = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId, status: "marked" },
        { $set: { vivaDone: true } },
        { new: true },
      );
      res.json(view(saved || session));
    } catch (error) {
      send(res, error, "Couldn't end the viva.");
    }
  });

  // Present to the chosen consultant and get marked.
  router.post("/sessions/:id/present", async (req, res) => {
    let claimed = null;
    try {
      const consultantId = req.body?.consultant;
      if (!cases.CONSULTANTS[consultantId]) throw httpError(400, "Choose a consultant.");
      const field = (k, n) => (typeof req.body?.[k] === "string" ? req.body[k].trim().slice(0, n) : "");
      const presentation = {
        summary: field("summary", 2500),
        differentials: field("differentials", 1200),
        investigations: field("investigations", 1200),
        management: field("management", 2000),
      };
      if (presentation.summary.length < 20) throw httpError(400, "Write your summary first: who the patient is, the main complaints and key findings.");
      const session = await mine(req);
      open(session);
      claimed = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId, status: "clerking", busyUntil: { $lt: now() } },
        { $set: { busyUntil: new Date(now().getTime() + 60000) } },
        { new: true },
      );
      if (!claimed) throw httpError(409, "The consultant is still marking.", { reason: "busy" });
      await reserveMessage(req.userId, now());
      const c = cases.getCase(session.caseId);
      const marking = await mark({ c, session: claimed, consultantId, presentation });
      const saved = await ClerkingSession.findOneAndUpdate(
        { _id: session._id, userId: req.userId },
        {
          $set: {
            status: "marked", consultantId, presentation, score: marking.total, finishedAt: now(), busyUntil: new Date(0),
            marking: { items: marking.items, sections: marking.sections, feedback: marking.feedback, missed: marking.missed, viva: marking.viva },
          },
          $inc: { aiCalls: 1 },
        },
        { new: true },
      );
      claimed = null;
      res.json(view(saved));
    } catch (error) {
      if (claimed) await ClerkingSession.updateOne({ _id: claimed._id }, { $set: { busyUntil: new Date(0) } }).catch(() => {});
      send(res, error, "Couldn't mark your presentation. Please try again.");
    }
  });

  return router;
}

function createDefaultClerkingRouter() {
  return createClerkingRouter({ User: require("../models/User"), ClerkingSession: require("../models/ClerkingSession") });
}

module.exports = { createClerkingRouter, createDefaultClerkingRouter };
