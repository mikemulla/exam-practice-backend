const express = require("express");
const { systemPrompt } = require("../utils/supportKnowledge");

// Support chat: a floating chat for logged-in students. Bo, Bambo's AI assistant (gpt-4.1-mini), answers
// while the chat is in "ai" mode; a student can ask for a person at any time, and the assistant hands
// over on its own when it can't help. The admin is emailed once per chat until they reply.
const LIMITS = {
  textMax: 1000,
  studentPerHour: 30, // messages a student can send in an hour
  aiPerStudentDay: 25, // assistant replies per student per day
  aiPerSiteDay: 800, // assistant replies for the whole site per day (cost ceiling)
  keepMessages: 300,
  historyForAi: 14,
};
const TEAM_REPLY = "I've passed your chat to the Bambo team. A person will reply right here, usually within a day. You can close this window; a red dot will show when they answer.";

function httpError(status, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((e) => {
    if (!e.status || e.status >= 500) console.error("support:", e.message);
    res.status(e.status || 500).json({ message: e.status ? e.message : "Something went wrong. Try again.", ...(e.reason ? { reason: e.reason } : {}) });
  });
const dayKey = (d) => d.toISOString().slice(0, 10);
const firstName = (u) => String(u?.fullName || u?.name || "").trim().split(/\s+/)[0] || "";
const cleanText = (t) => String(t || "").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

const VALID_POSES = new Set(["wave", "think", "explain", "celebrate", "envelope"]);
const SAFE_ACTION_PATH = /^\/(user-dashboard|user|settings|ad-free|mistakes|clerking|anatomy|usmle|subject|quick-review|request-subject|results|leaderboard|essays|study-plan|pq-insights)(\/[A-Za-z0-9._-]+)*$/;
const cleanPage = (p) => {
  const s = String(p || "").trim().slice(0, 120);
  return s.startsWith("/") ? s : "";
};
const sanitizePose = (p) => (VALID_POSES.has(p) ? p : undefined);
const sanitizeActions = (list) => {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    const label = cleanText(a.label).slice(0, 80);
    const sub = cleanText(a.sub).slice(0, 120);
    const to = String(a.to || "").trim().slice(0, 160);
    if (!label || !SAFE_ACTION_PATH.test(to)) continue;
    if (out.some((x) => x.to === to)) continue;
    out.push({ label, sub, to });
    if (out.length >= 2) break;
  }
  return out.length ? out : undefined;
};

// The assistant. Returns { reply, handoff, reason, pose, actions }.
function createOpenAiSupport({ apiKey, model = "gpt-4.1-mini", fetchImpl = globalThis.fetch }) {
  return async function answer({ history, name, context = null }) {
    const messages = [{ role: "system", content: systemPrompt(name, { context }) }];
    for (const m of history) {
      if (m.from === "student") messages.push({ role: "user", content: m.text });
      else if (m.from === "ai") messages.push({ role: "assistant", content: JSON.stringify({ reply: m.text, handoff: false, reason: "" }) });
      else if (m.from === "admin") messages.push({ role: "assistant", content: JSON.stringify({ reply: `(A member of the Bambo team wrote:) ${m.text}`, handoff: false, reason: "" }) });
    }
    let res;
    try {
      res = await fetchImpl("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 520, response_format: { type: "json_object" } }),
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw httpError(502, "assistant unreachable");
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw httpError(502, `assistant error ${res.status}`);
    let out = {};
    try { out = JSON.parse(json.choices?.[0]?.message?.content || "{}"); } catch { /* handled below */ }
    const reply = cleanText(out.reply).slice(0, 1500);
    if (!reply) throw httpError(502, "assistant gave no reply");
    const pose = sanitizePose(out.pose);
    const actions = sanitizeActions(out.actions);
    return {
      reply,
      handoff: out.handoff === true,
      reason: cleanText(out.reason).slice(0, 200),
      ...(pose ? { pose } : {}),
      ...(actions ? { actions } : {}),
    };
  };
}

function createSupportRouter({
  SupportChat, SupportUsage, User = null, Course = null, SubjectRequest = null,
  UsmleTest = null, TestResult = null, getTutorAllowance = null, Subject = null, ClassLead = null,
  authenticate, authenticateAdmin,
  ai = null, notify = async () => {}, now = () => new Date(), limits = {},
  adminUrl = "https://www.bamboapp.me/admin-support",
}) {
  const L = { ...LIMITS, ...limits };
  const router = express.Router();

  const pub = (m) => ({
    id: String(m._id), from: m.from, text: m.text, at: m.at,
    ...(m.pose ? { pose: m.pose } : {}),
    ...(Array.isArray(m.actions) && m.actions.length ? { actions: m.actions } : {}),
  });
  const studentView = (chat) => ({
    exists: Boolean(chat),
    status: chat?.status || "ai",
    unread: chat?.studentUnread || 0,
    messages: (chat?.messages || []).slice(-120).map(pub),
    assistant: Boolean(ai),
  });
  const msg = (from, text, extra = {}) => ({
    from, text, at: now(),
    ...(extra.pose ? { pose: extra.pose } : {}),
    ...(Array.isArray(extra.actions) && extra.actions.length ? { actions: extra.actions } : {}),
  });
  const push = (list) => ({ $each: list, $slice: -L.keepMessages });

  async function resolveCourseName(u) {
    if (!u) return "";
    if (typeof u.course === "string" && u.course.trim()) return u.course.trim();
    if (Course && u.courseId) {
      const c = await Course.findById(u.courseId).select("name").lean().catch(() => null);
      if (c?.name) return c.name;
    }
    return "";
  }

  async function loadStudentContext(userId, page = "") {
    if (!User || !userId) return page ? { page } : null;
    const u = await User.findById(userId).select("fullName level courseId course tutorBonus").lean().catch(() => null);
    if (!u) return page ? { page } : null;
    const [courseName, allowance, reqs, paused, classSubjects, lead] = await Promise.all([
      resolveCourseName(u),
      getTutorAllowance ? getTutorAllowance(userId, u.tutorBonus || 0, now()).catch(() => null) : Promise.resolve(null),
      SubjectRequest ? SubjectRequest.find({ userId }).sort({ createdAt: -1 }).limit(4).select("subject topic status").lean().catch(() => []) : Promise.resolve([]),
      UsmleTest ? UsmleTest.findOne({ user: userId, status: "active" }).sort({ updatedAt: -1 }).select("label mode items").lean().catch(() => null) : Promise.resolve(null),
      // Does their class (course + level) have any subjects yet? If not, the dashboard asks for the course rep's details.
      Subject && u.courseId && u.level ? Subject.countDocuments({ courseId: u.courseId, level: u.level }).catch(() => null) : Promise.resolve(null),
      ClassLead ? ClassLead.findOne({ userId }).select("_id").lean().catch(() => null) : Promise.resolve(null),
    ]);
    let pausedUsmle = null;
    if (paused && Array.isArray(paused.items) && paused.items.length) {
      const answered = paused.items.filter((x) => x.answer !== null && x.answer !== undefined).length;
      if (answered < paused.items.length) {
        pausedUsmle = { id: String(paused._id), label: paused.label || "USMLE Block", mode: paused.mode, answered, total: paused.items.length };
      }
    }
    let testsToday = 0;
    if (TestResult) {
      const startOfDay = new Date(now());
      startOfDay.setUTCHours(0, 0, 0, 0);
      testsToday = await TestResult.countDocuments({ userId, createdAt: { $gte: startOfDay } }).catch(() => 0);
    }
    return {
      page: cleanPage(page),
      course: courseName,
      level: u.level || null,
      tutorLeft: allowance ? allowance.leftToday + allowance.bonus : null,
      pausedUsmle,
      testsToday,
      requests: (reqs || []).map((r) => ({ subject: r.subject, topic: r.topic, status: r.status })),
      classSubjects: typeof classSubjects === "number" ? classSubjects : null,
      sentClassDetails: Boolean(lead),
    };
  }

  async function alertAdmin(chat, why) {
    if (chat.alertedAt) return;
    const claimed = await SupportChat.findOneAndUpdate({ _id: chat._id, alertedAt: null }, { $set: { alertedAt: now() } }, { returnDocument: "after" }).lean();
    if (!claimed) return;
    const user = User ? await User.findById(chat.user).select("fullName email").lean() : null;
    const last = [...claimed.messages].reverse().find((m) => m.from === "student");
    // Sent in the background. If the email fails, clear the mark so the next student message tries again.
    Promise.resolve()
      .then(() => notify({ chatId: String(claimed._id), name: user?.fullName || "A student", email: user?.email || "", why, lastText: last?.text || "", link: `${adminUrl}?chat=${claimed._id}` }))
      .catch(async (e) => {
        console.error("support alert email failed:", e.message);
        await SupportChat.updateOne({ _id: claimed._id, alertedAt: claimed.alertedAt }, { $set: { alertedAt: null } }).catch(() => {});
      });
  }

  // ---------------- admin (before the student login check) ----------------
  router.get("/admin/summary", authenticateAdmin, wrap(async (_req, res) => {
    const [waiting, replied] = await Promise.all([
      SupportChat.find({ status: "waiting" }).select("_id").lean(),
      SupportChat.find({ status: "human", adminUnread: { $gt: 0 } }).select("_id").lean(),
    ]);
    res.json({ needsYou: waiting.length + replied.length, waiting: waiting.length, assistant: Boolean(ai) });
  }));

  router.get("/admin/chats", authenticateAdmin, wrap(async (req, res) => {
    const filter = String(req.query.filter || "needs");
    const q = filter === "needs" ? { $or: [{ status: "waiting" }, { status: "human", adminUnread: { $gt: 0 } }] }
      : filter === "human" ? { status: "human" }
      : filter === "ai" ? { status: "ai" }
      : {};
    const chats = await SupportChat.find(q).sort({ lastMessageAt: -1 }).limit(150).select("-messages").lean();
    const lastOf = await SupportChat.find({ _id: { $in: chats.map((c) => c._id) } }).select("messages").lean();
    const lastMap = new Map(lastOf.map((c) => [String(c._id), c.messages?.[c.messages.length - 1]]));
    const users = User && chats.length ? await User.find({ _id: { $in: chats.map((c) => c.user) } }).select("fullName email level course").lean() : [];
    const umap = new Map(users.map((u) => [String(u._id), u]));
    const term = String(req.query.q || "").trim().toLowerCase();
    let list = chats.map((c) => {
      const u = umap.get(String(c.user));
      const last = lastMap.get(String(c._id));
      return {
        id: String(c._id), status: c.status, adminUnread: c.adminUnread || 0, handoffReason: c.handoffReason || "",
        lastMessageAt: c.lastMessageAt, lastFrom: last?.from || "", lastText: String(last?.text || "").slice(0, 140),
        user: { id: String(c.user), name: u?.fullName || "Student", email: u?.email || "", level: u?.level || null },
      };
    });
    if (term) list = list.filter((c) => `${c.user.name} ${c.user.email}`.toLowerCase().includes(term));
    res.json({ chats: list });
  }));

  router.get("/admin/chats/:id", authenticateAdmin, wrap(async (req, res) => {
    const chat = await SupportChat.findOneAndUpdate({ _id: req.params.id }, { $set: { adminUnread: 0 } }, { returnDocument: "after" }).lean().catch(() => null);
    if (!chat) throw httpError(404, "Chat not found.");
    const u = User ? await User.findById(chat.user).select("fullName email level courseId course tutorBonus createdAt").lean() : null;
    const courseName = await resolveCourseName(u);
    let snapshot = null;
    if (u && (SubjectRequest || TestResult || getTutorAllowance)) {
      const weekAgo = new Date(now().getTime() - 7 * 86400000);
      const [reqs, tests7d, allowance] = await Promise.all([
        SubjectRequest ? SubjectRequest.find({ userId: chat.user }).select("status").lean().catch(() => []) : Promise.resolve([]),
        TestResult ? TestResult.countDocuments({ userId: chat.user, createdAt: { $gte: weekAgo } }).catch(() => 0) : Promise.resolve(null),
        getTutorAllowance ? getTutorAllowance(chat.user, u.tutorBonus || 0, now()).catch(() => null) : Promise.resolve(null),
      ]);
      snapshot = {
        requestsLive: reqs.filter((r) => r.status === "reviewed").length,
        requestsPending: reqs.filter((r) => r.status === "pending").length,
        tests7d,
        tutorLeft: allowance ? allowance.leftToday + allowance.bonus : null,
      };
    }
    res.json({
      id: String(chat._id), status: chat.status, handoffReason: chat.handoffReason || "", handoffAt: chat.handoffAt,
      lastPage: chat.lastPage || "",
      aiToday: chat.aiDay === dayKey(now()) ? chat.aiToday : 0, createdAt: chat.createdAt,
      user: { id: String(chat.user), name: u?.fullName || "Student", email: u?.email || "", level: u?.level || null, course: courseName || null, joinedAt: u?.createdAt || null },
      snapshot,
      messages: chat.messages.map(pub),
    });
  }));

  router.post("/admin/chats/:id/messages", authenticateAdmin, wrap(async (req, res) => {
    const text = cleanText(req.body?.text);
    const handBack = req.body?.handBack === true;
    if (!text) throw httpError(400, "Write a reply first.");
    if (text.length > 3000) throw httpError(400, "That reply is too long.");
    const toPush = [msg("admin", text)];
    const set = { status: handBack ? "ai" : "human", lastMessageAt: now(), lastFrom: "admin", adminUnread: 0, alertedAt: null };
    if (handBack) {
      Object.assign(set, { handoffReason: "", handoffAt: null });
      toPush.push(msg("system", "Dr. Bo is back to help. Tap “Talk to a person” any time you want the team."));
    }
    const chat = await SupportChat.findOneAndUpdate(
      { _id: req.params.id },
      { $push: { messages: push(toPush) }, $set: set, $inc: { studentUnread: 1 } },
      { returnDocument: "after" },
    ).lean().catch(() => null);
    if (!chat) throw httpError(404, "Chat not found.");
    res.json({ ok: true, status: chat.status, message: pub(chat.messages[chat.messages.length - (handBack ? 2 : 1)]) });
  }));

  router.post("/admin/chats/:id/status", authenticateAdmin, wrap(async (req, res) => {
    const to = String(req.body?.status || "");
    const notes = {
      human: "A member of the Bambo team has joined the chat.",
      ai: "Bo is back to help. Tap “Talk to a person” any time you want the team.",
      resolved: "The Bambo team marked this as solved. Ask here any time if you need more help.",
    };
    if (!notes[to]) throw httpError(400, "Unknown status.");
    const set = { status: to === "human" ? "human" : "ai", adminUnread: 0, alertedAt: null, lastMessageAt: now(), lastFrom: "system" };
    if (to !== "human") Object.assign(set, { handoffReason: "", handoffAt: null });
    if (to === "resolved") set.resolvedAt = now();
    const chat = await SupportChat.findOneAndUpdate(
      { _id: req.params.id },
      { $set: set, $push: { messages: push([msg("system", notes[to])]) }, $inc: { studentUnread: 1 } },
      { returnDocument: "after" },
    ).lean().catch(() => null);
    if (!chat) throw httpError(404, "Chat not found.");
    res.json({ ok: true, status: chat.status });
  }));

  // ---------------- students ----------------
  router.use(authenticate);

  router.get("/chat/unread", wrap(async (req, res) => {
    const chat = await SupportChat.findOne({ user: req.userId }).select("studentUnread status").lean();
    res.json({ unread: chat?.studentUnread || 0, status: chat?.status || "ai" });
  }));

  router.get("/chat", wrap(async (req, res) => {
    let chat = await SupportChat.findOne({ user: req.userId }).lean();
    if (chat && req.query.read === "1" && chat.studentUnread) {
      chat = await SupportChat.findOneAndUpdate({ _id: chat._id }, { $set: { studentUnread: 0 } }, { returnDocument: "after" }).lean();
    }
    res.json(studentView(chat));
  }));

  async function ensureChat(userId) {
    const found = await SupportChat.findOne({ user: userId }).lean();
    if (found) return found;
    try {
      return (await SupportChat.create({ user: userId, status: "ai", messages: [], lastMessageAt: now() })).toObject?.() || SupportChat.findOne({ user: userId }).lean();
    } catch (e) {
      if (e.code !== 11000) throw e;
      return SupportChat.findOne({ user: userId }).lean();
    }
  }

  router.get("/context", wrap(async (req, res) => {
    const ctx = await loadStudentContext(req.userId, req.query.page || "");
    res.json(ctx || {});
  }));

  router.post("/chat/reset", wrap(async (req, res) => {
    const chat = await ensureChat(req.userId);
    await SupportChat.updateOne({ _id: chat._id }, { $set: { topicResetAt: now() } });
    res.json({ ok: true });
  }));

  // Talk to a person.
  router.post("/chat/person", wrap(async (req, res) => {
    let chat = await ensureChat(req.userId);
    const page = cleanPage(req.body?.pathname);
    if (chat.status === "ai") {
      chat = await SupportChat.findOneAndUpdate(
        { _id: chat._id, status: "ai" },
        { $set: { status: "waiting", handoffReason: "Student asked for a person", handoffAt: now(), lastMessageAt: now(), lastFrom: "system", studentUnread: 0, ...(page ? { lastPage: page } : {}) }, $inc: { adminUnread: 1 }, $push: { messages: push([msg("system", TEAM_REPLY)]) } },
        { returnDocument: "after" },
      ).lean() || await SupportChat.findOne({ _id: chat._id }).lean();
      await alertAdmin(chat, "asked to talk to a person");
    }
    res.json(studentView(await SupportChat.findOne({ _id: chat._id }).lean()));
  }));

  router.post("/chat/messages", wrap(async (req, res) => {
    const text = cleanText(req.body?.text);
    const requestId = String(req.body?.requestId || "");
    const page = cleanPage(req.body?.pathname);
    if (!text) throw httpError(400, "Write a message first.");
    if (text.length > L.textMax) throw httpError(400, `Keep messages under ${L.textMax} characters.`);
    if (!/^[A-Za-z0-9-]{8,80}$/.test(requestId)) throw httpError(400, "Refresh the page and try again.");
    let chat = await ensureChat(req.userId);
    if (chat.lastRequestId === requestId) return res.json(studentView(chat));
    const hourAgo = new Date(now().getTime() - 3600000);
    if (chat.messages.filter((m) => m.from === "student" && new Date(m.at) > hourAgo).length >= L.studentPerHour) {
      throw httpError(429, "You've sent a lot of messages this hour. Wait a little, then try again.");
    }
    chat = await SupportChat.findOneAndUpdate(
      { _id: chat._id },
      { $push: { messages: push([msg("student", text)]) }, $set: { lastMessageAt: now(), lastFrom: "student", lastRequestId: requestId, studentUnread: 0, ...(page ? { lastPage: page } : {}) }, $inc: { adminUnread: 1 } },
      { returnDocument: "after" },
    ).lean();

    if (chat.status !== "ai") {
      await alertAdmin(chat, chat.status === "waiting" ? "is waiting for you" : "replied in a chat you took over");
      return res.json(studentView(chat));
    }
    if (!ai) {
      chat = await SupportChat.findOneAndUpdate(
        { _id: chat._id, status: "ai" },
        { $set: { status: "waiting", handoffReason: "Bo is switched off", handoffAt: now() }, $push: { messages: push([msg("system", TEAM_REPLY)]) } },
        { returnDocument: "after" },
      ).lean() || chat;
      await alertAdmin(chat, "sent a message (Bo is switched off)");
      return res.json(studentView(chat));
    }

    // Limits: per student per day, and for the whole site per day.
    const today = dayKey(now());
    const usedToday = chat.aiDay === today ? chat.aiToday : 0;
    const site = await SupportUsage.findOne({ day: today }).lean();
    if (usedToday >= L.aiPerStudentDay || (site?.aiCalls || 0) >= L.aiPerSiteDay) {
      chat = await SupportChat.findOneAndUpdate(
        { _id: chat._id },
        { $push: { messages: push([msg("system", "Bo has reached today's limit. Tap “Talk to a person” and the Bambo team will reply here.")]) } },
        { returnDocument: "after" },
      ).lean();
      return res.json(studentView(chat));
    }
    // One assistant reply at a time per chat.
    const locked = await SupportChat.findOneAndUpdate(
      { _id: chat._id, aiBusyUntil: { $lte: now() } },
      { $set: { aiBusyUntil: new Date(now().getTime() + 40000) } },
      { returnDocument: "after" },
    ).lean();
    if (!locked) return res.json(studentView(chat));

    let out = null;
    try {
      const user = User ? await User.findById(req.userId).select("fullName").lean() : null;
      const resetAt = locked.topicResetAt ? new Date(locked.topicResetAt).getTime() : 0;
      const history = locked.messages
        .filter((m) => m.from !== "system" && (!resetAt || new Date(m.at).getTime() >= resetAt))
        .slice(-L.historyForAi);
      const context = await loadStudentContext(req.userId, page || locked.lastPage || "");
      out = await ai({ history, name: firstName(user), context });
      await SupportUsage.updateOne({ day: today }, { $inc: { aiCalls: 1 } }, { upsert: true });
    } catch (e) {
      console.error("support assistant:", e.message);
    }
    const set = { aiBusyUntil: new Date(0), lastMessageAt: now() };
    const inc = {};
    const add = [];
    if (out) {
      add.push(msg("ai", out.reply, { pose: out.pose, actions: out.actions }));
      Object.assign(set, { lastFrom: "ai", aiDay: today, aiToday: usedToday + 1 });
      inc.aiTotal = 1;
      if (out.handoff) {
        add.push(msg("system", TEAM_REPLY));
        Object.assign(set, { status: "waiting", handoffReason: out.reason || "Bo couldn't help", handoffAt: now(), lastFrom: "system" });
      }
    } else {
      add.push(msg("system", "Dr. Bo couldn't reply just now. Try again in a moment, or tap “Talk to a person”."));
    }
    chat = await SupportChat.findOneAndUpdate(
      { _id: chat._id },
      { $set: set, $push: { messages: push(add) }, ...(Object.keys(inc).length ? { $inc: inc } : {}) },
      { returnDocument: "after" },
    ).lean();
    if (out?.handoff) await alertAdmin(chat, `was handed to you by Bo (${out.reason || "Bo couldn't help"})`);
    res.json(studentView(chat));
  }));

  return router;
}

function createDefaultSupportRouter() {
  const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
  const { sendEmail } = require("../utils/emailClient");
  const key = String(process.env.OPENAI_API_KEY || "").trim();
  const to = process.env.SUPPORT_ALERT_EMAIL || process.env.REQUEST_RECEIVER_EMAIL || process.env.EMAIL_USER;
  // One line at startup, so it's easy to see whether Bo and the alert emails are set up.
  console.log(`Help chat: Bo is ${key ? "ON" : "OFF (no OPENAI_API_KEY; messages go straight to the team)"}; alert emails go to ${to || "nobody (set SUPPORT_ALERT_EMAIL)"}${process.env.BREVO_API_KEY && process.env.EMAIL_FROM_EMAIL ? "" : " but Brevo isn't set up (BREVO_API_KEY / EMAIL_FROM_EMAIL)"}.`);
  const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
  const { tutorAllowance } = require("../utils/tutorQuota");
  return createSupportRouter({
    SupportChat: require("../models/SupportChat"),
    SupportUsage: require("../models/SupportUsage"),
    User: require("../models/User"),
    Course: require("../models/Course"),
    SubjectRequest: require("../models/SubjectRequest"),
    UsmleTest: require("../models/UsmleTest"),
    TestResult: require("../models/TestResult"),
    Subject: require("../models/Subject"),
    ClassLead: require("../models/ClassLead"),
    getTutorAllowance: tutorAllowance,
    authenticate: verifyUserToken,
    authenticateAdmin: verifyAdminToken,
    ai: key ? createOpenAiSupport({ apiKey: key, model: process.env.SUPPORT_AI_MODEL || "gpt-4.1-mini" }) : null,
    adminUrl: `${String(process.env.APP_URL || "https://www.bamboapp.me").replace(/\/+$/, "")}/admin-support`,
    notify: async ({ name, email, why, lastText, link }) => {
      if (!to) throw new Error("no inbox set: add SUPPORT_ALERT_EMAIL (or REQUEST_RECEIVER_EMAIL) on the server");
      await sendEmail({
        to,
        subject: `Bambo chat: ${name} ${why}`.slice(0, 150),
        text: `${name} (${email}) ${why}.\n\nLast message:\n${lastText}\n\nReply here: ${link}\n\nYou'll get one email per chat until you reply.`,
        html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><h2 style="color:#0f172a;margin:0 0 8px">${esc(name)} ${esc(why)}</h2><p style="color:#475569;margin:0 0 12px">${esc(email)}</p><blockquote style="margin:0 0 16px;padding:10px 14px;background:#f1f5f9;border-radius:10px;white-space:pre-line;color:#0f172a">${esc(lastText)}</blockquote><p><a href="${esc(link)}" style="display:inline-block;background:#185FA5;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:600">Open the chat</a></p><p style="color:#64748b;font-size:13px">You'll get one email per chat until you reply.</p></div>`,
      });
    },
  });
}

module.exports = { createSupportRouter, createDefaultSupportRouter, createOpenAiSupport, LIMITS };
