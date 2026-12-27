const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const StudyPlan = require("../models/StudyPlan");
const StudyPlanDay = require("../models/StudyPlanDay");
const ClassEvent = require("../models/ClassEvent");
const User = require("../models/User");
const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
const { canAccessSubject } = require("../utils/levelAccess");
const sp = require("../utils/studyPlan");
const { EMAIL_CHOICES, runPlanEmails, verifyEmailOffToken } = require("../utils/planEmails");

// Study planner (Study ▾ → Study planner). Free for everyone, no AI.
// Never answers 403: the app signs the student out on 403.

const MAX_EXAMS = 8;
const MAX_SUBJECTS = 12;
const MAX_PINNED = 10;
const KEEP_PAST_EXAM_DAYS = 30;
const CATCH_UP_DAYS = 3;
const MAX_DAY_TASKS = 14;
const MAX_ESSAY_GROUPS = 60;
const validId = (v) => typeof v === "string" && mongoose.isValidObjectId(v);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    console.error("Study plan error:", error);
    res.status(500).json({ message: "Couldn't load your study plan. Please try again." });
  }
};
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
const plain = (d) => (d && typeof d.toObject === "function" ? d.toObject() : d);

// Everything a plan is built from, read from the database. Swapped out in tests.
async function loadPlanData(user, exam) {
  const Subject = require("../models/Subject");
  const Topic = require("../models/Topic");
  const Question = require("../models/Question");
  const QuickReview = require("../models/QuickReview");
  const TestResult = require("../models/TestResult");
  const EssayPaper = require("../models/EssayPaper");
  const EssayQuestion = require("../models/EssayQuestion");
  const EssayProgress = require("../models/EssayProgress");
  const subjects = (await Subject.find({ _id: { $in: exam.subjectIds || [] } }).select("name courseId level").lean())
    .filter((s) => canAccessSubject(s, user));
  const subjectIds = subjects.map((s) => s._id);
  const subjectNames = new Map(subjects.map((s) => [String(s._id), s.name]));
  if (!subjectIds.length) return { stats: [], subjectNames, hasMistakes: false, essays: [] };
  const topics = await Topic.find({ subjectId: { $in: subjectIds } }).select("name subjectId").lean();
  const topicIds = topics.map((t) => t._id);
  const since = new Date(Date.now() - 30 * 86400000);
  const [counts, reviews, results, papers] = await Promise.all([
    Question.aggregate([{ $match: { topicId: { $in: topicIds } } }, { $group: { _id: "$topicId", n: { $sum: 1 } } }]),
    QuickReview.find({ topicId: { $in: topicIds }, isPublished: true }).select("topicId").lean(),
    TestResult.find({ userId: user._id, subjectId: { $in: subjectIds } }).select("topicId subjectId score total mode createdAt").sort({ createdAt: -1 }).limit(2000).lean(),
    EssayPaper.find({ courseId: user.courseId, status: "published", level: { $lte: Number(user.level) } }).select("subject exam year level").lean(),
  ]);
  const stats = sp.topicStats({
    topics,
    questionCounts: new Map(counts.map((c) => [String(c._id), c.n])),
    reviewTopicIds: reviews.map((r) => r.topicId),
    results,
    subjectNames,
  });
  const hasMistakes = results.some((r) => new Date(r.createdAt) >= since && Number(r.score) < Number(r.total));
  // The questions of the essay papers the student picked for this exam.
  const picked = exam.essays && new Set(sp.essayKeys(exam.essays));
  const mine = papers.filter((p) => (picked ? picked.has(sp.essayKey(p)) : subjects.some((s) => sp.sameSubject(s.name, p.subject))));
  let essays = [];
  if (mine.length) {
    const [questions, read] = await Promise.all([
      EssayQuestion.find({ paper: { $in: mine.map((p) => p._id) }, hidden: { $ne: true } }).select("paper order label marks topic answerSource reviewed").lean(),
      EssayProgress.find({ user: user._id, read: true }).select("question").lean(),
    ]);
    const done = new Set(read.map((p) => String(p.question)));
    const byPaper = new Map();
    // Answers written by AI wait for an admin's check, the same rule as the essay pages.
    for (const q of questions) if (q.answerSource !== "written" || q.reviewed) byPaper.set(String(q.paper), [...(byPaper.get(String(q.paper)) || []), q]);
    essays = sp.shuffleEssays(mine.flatMap((p) => (byPaper.get(String(p._id)) || []).map((q) => ({
      id: String(q._id), topic: clip(q.topic, 60), read: done.has(String(q._id)),
      title: `${p.subject} · ${p.exam} ${p.year} · Question ${q.label}${q.marks ? ` · ${q.marks} marks` : ""}`,
    }))), String(exam._id));
  }
  return { stats, subjectNames, hasMistakes, essays };
}

async function loadResultsBetween(userId, start, end) {
  return require("../models/TestResult").find({ userId, createdAt: { $gte: start, $lt: end } }).select("topicId subjectId mode createdAt").lean();
}

// Essay questions (of these) whose answer the student opened between two times.
async function loadEssaysRead(userId, ids, start, end) {
  const rows = await require("../models/EssayProgress").find({ user: userId, question: { $in: ids.filter(validId) }, read: true, updatedAt: { $gte: start, $lt: end } }).select("question").lean();
  return rows.map((r) => String(r.question));
}

// The essay papers of a student's class and earlier levels, grouped by subject and kind of exam.
async function loadEssayGroups(user, subjects = []) {
  const EssayPaper = require("../models/EssayPaper");
  const papers = await EssayPaper.find({ courseId: user.courseId, status: "published", level: { $lte: Number(user.level) } }).select("subject exam year level questionCount").lean();
  const groups = new Map();
  for (const p of papers) {
    const key = sp.essayKey(p);
    const g = groups.get(key) || { key, level: p.level, subject: p.subject, exam: sp.examKind(p.exam), papers: 0, questions: 0, from: p.year, to: p.year };
    g.papers += 1; g.questions += Number(p.questionCount || 0);
    g.from = Math.min(g.from, p.year); g.to = Math.max(g.to, p.year);
    groups.set(key, g);
  }
  // `matches`: the subjects these papers belong to, so the form can put them first.
  return [...groups.values()]
    .sort((a, b) => b.level - a.level || a.subject.localeCompare(b.subject) || a.exam.localeCompare(b.exam))
    .map((g) => ({ ...g, matches: subjects.filter((x) => sp.sameSubject(x.name, g.subject)).map((x) => x.id) }));
}

async function loadSubjects(user) {
  const Subject = require("../models/Subject");
  const Topic = require("../models/Topic");
  const subjects = await Subject.find({ courseId: user.courseId, level: { $lte: Number(user.level) } }).select("name level source").sort({ level: -1, name: 1 }).lean();
  const counts = await Topic.aggregate([{ $match: { subjectId: { $in: subjects.map((s) => s._id) } } }, { $group: { _id: "$subjectId", n: { $sum: 1 } } }]);
  const topicCount = new Map(counts.map((c) => [String(c._id), c.n]));
  return subjects.map((s) => ({ id: String(s._id), name: s.name, level: s.level, practice: s.source === "practice", topics: topicCount.get(String(s._id)) || 0 }));
}

/* ---------- "Add to my phone calendar" ----------
   The page links to a calendar file served from here. Phones open a linked .ics file straight in
   their calendar app; a file the page builds itself is blocked on iPhone. The link is signed, so it
   only ever describes an exam the student saw in their own planner. */
const icsText = (v) => String(v || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
function calendarPath(item) {
  const token = jwt.sign({ p: "ics", i: String(item.id), n: String(item.name).slice(0, 80), d: item.date, e: item.endDate || null }, process.env.JWT_SECRET, { expiresIn: "400d" });
  return `/api/study-plan/calendar/${token}.ics`;
}
function calendarFile({ id, name, date, endDate }, now = new Date()) {
  const compact = (day) => day.replace(/-/g, "");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const site = (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bambo//Study planner//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:bambo-${id}@bamboapp.me`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${compact(date)}`,
    `DTEND;VALUE=DATE:${compact(sp.addDays(endDate || date, 1))}`,
    `SUMMARY:${icsText(name)}`,
    `DESCRIPTION:${icsText(`Your study plan: ${site}/study-plan`)}`,
    "BEGIN:VALARM", "TRIGGER:-PT15H", "ACTION:DISPLAY", `DESCRIPTION:${icsText(`${name} tomorrow`)}`, "END:VALARM",
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
}

const EVENT_KINDS = ["exam", "test", "deadline", "other"];
const KIND_LABEL = { exam: "Exam", test: "Test", deadline: "Deadline", other: "Event" };
const LEVELS = [100, 200, 300, 400, 500, 600];
const EVENTS_AHEAD_DAYS = 180;

// Subjects of a course at some levels (admin picks an event's subjects from these).
async function loadClassSubjects(courseId, levels) {
  const Subject = require("../models/Subject");
  const rows = await Subject.find({ courseId, level: { $in: levels } }).select("_id").lean();
  return rows.map((r) => String(r._id));
}
async function loadCourseExists(courseId) {
  return Boolean(await require("../models/Course").exists({ _id: courseId }));
}
// App notification to every student in the class who turned notifications on. Returns how many.
async function notifyClass(event) {
  const PushSubscription = require("../models/PushSubscription");
  const { sendToUser, pushConfigured } = require("../utils/pushReminders");
  if (!pushConfigured()) return { students: 0, note: "Push is not configured" };
  const users = await User.find({ courseId: event.courseId, level: { $in: event.levels } }).select("_id").lean();
  const subs = await PushSubscription.find({ userId: { $in: users.map((u) => u._id) } }).select("userId").lean();
  const ids = [...new Set(subs.map((x) => String(x.userId)))];
  const when = event.endDate ? `${sp.longDay(event.date)} to ${sp.longDay(event.endDate)}` : sp.longDay(event.date);
  const payload = { title: `${KIND_LABEL[event.kind] || "Event"}: ${event.title}`, body: `${when}. Add it to your study plan and get a plan for every day until then.`, url: "/study-plan", tag: `bambo-event-${event._id}` };
  let sent = 0;
  for (const id of ids) sent += (await sendToUser({ PushSubscription }, id, payload)).sent ? 1 : 0;
  return { students: ids.length, sent };
}

function createStudyPlanRouter({
  Plans = StudyPlan,
  Days = StudyPlanDay,
  Users = User,
  authenticate = verifyUserToken,
  load = loadPlanData,
  resultsBetween = loadResultsBetween,
  essaysRead = loadEssaysRead,
  subjectsFor = loadSubjects,
  essayGroupsFor = loadEssayGroups,
  sendEmail = (...args) => require("../utils/emailClient").sendEmail(...args),
  Events = ClassEvent,
  adminAuth = verifyAdminToken,
  classSubjects = loadClassSubjects,
  courseExists = loadCourseExists,
  notify = notifyClass,
  runLater = (fn) => setImmediate(() => fn().catch((e) => console.error("Class event notification failed:", e))),
  env = process.env,
  now = () => new Date(),
} = {}) {
  const router = express.Router();

  const student = async (userId) => {
    const user = await Users.findById(userId).select("courseId level email").lean();
    if (!user) throw httpError(404, "Account not found.");
    return user;
  };
  const examView = (e, today) => ({
    id: String(e._id), name: e.name, date: e.date, minutesPerDay: e.minutesPerDay, essays: e.essays ? sp.essayKeys(e.essays) : null,
    subjectIds: (e.subjectIds || []).map(String), daysLeft: sp.daysBetween(today, e.date),
    eventId: e.eventId ? String(e.eventId) : null,
    calendarUrl: calendarPath({ id: e._id, name: e.name, date: e.date }),
  });

  // Upcoming class events for a student (their department and level).
  async function classEvents(user, today, plan) {
    if (!user?.courseId || !user?.level) return [];
    const until = sp.addDays(today, EVENTS_AHEAD_DAYS);
    const rows = await Events.find({ courseId: user.courseId, levels: Number(user.level) }).lean();
    const added = new Set((plan?.exams || []).filter((e) => e.eventId).map((e) => String(e.eventId)));
    return rows
      .filter((e) => (e.endDate || e.date) >= today && e.date <= until)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .slice(0, 10)
      .map((e) => ({
        id: String(e._id), title: e.title, kind: e.kind, date: e.date, endDate: e.endDate || null,
        daysLeft: sp.daysBetween(today, e.date), note: e.note || "", subjectIds: (e.subjectIds || []).map(String),
        added: added.has(String(e._id)),
        calendarUrl: calendarPath({ id: `event-${e._id}`, name: e.title, date: e.date, endDate: e.endDate }),
      }));
  }

  // Today's tasks with what's done. Builds (and saves) today's plan if needed.
  async function today(userId, at = now()) {
    const day = sp.lagosDay(at);
    const plan = await Plans.findOne({ userId }).lean();
    const exam = plan && sp.activeExam(plan.exams, day);
    if (!exam) return { plan, exam: null, day, doc: null };
    const stamp = sp.planStamp(exam, plan.pinned);
    let doc = await Days.findOne({ userId, day }).lean();
    let data = null;
    if (!doc || doc.stamp !== stamp) {
      const user = await student(userId);
      data = await load(user, exam);
      const tasks = sp.planForDay({ exam, today: day, stats: data.stats, pinned: plan.pinned, hasMistakes: data.hasMistakes, subjectNames: data.subjectNames, essays: data.essays });
      if (doc) {
        // Settings changed: rebuild, but keep ticks, essays they added and tasks moved here from earlier days.
        const carried = (doc.tasks || []).filter((t) => (t.carried || t.added) && !tasks.some((x) => x.key === t.key));
        const all = [...tasks, ...carried];
        const keys = new Set(all.map((t) => t.key));
        doc = plain(await Days.findOneAndUpdate(
          { userId, day },
          { $set: { examId: String(exam._id), examName: exam.name, stamp, tasks: all, done: (doc.done || []).filter((k) => keys.has(k)) } },
          { new: true },
        ));
      } else {
        try {
          doc = plain(await Days.create({ userId, day, examId: String(exam._id), examName: exam.name, stamp, tasks, done: [] }));
        } catch (error) {
          if (error?.code !== 11000) throw error;
          doc = await Days.findOne({ userId, day }).lean(); // built at the same moment by another request
        }
      }
    }
    doc = await settle(userId, doc);
    return { plan, exam, day, doc, data };
  }

  // Works out which tasks the student's tests finished, and saves whether the day is complete.
  async function settle(userId, doc) {
    if (!doc) return doc;
    const { start, end } = sp.dayRange(doc.day);
    const essayIds = doc.tasks.filter((t) => t.type === "essay" && t.auto).map((t) => t.key.slice(6));
    const [results, read] = await Promise.all([resultsBetween(userId, start, end), essayIds.length ? essaysRead(userId, essayIds, start, end) : []]);
    const auto = [...sp.autoDone(doc.tasks, results, new Set(read))];
    const done = new Set([...(doc.done || []), ...auto]);
    const complete = doc.tasks.length > 0 && doc.tasks.every((t) => done.has(t.key));
    const sameAuto = auto.length === (doc.autoDone || []).length && auto.every((k) => doc.autoDone.includes(k));
    if (complete !== Boolean(doc.completedAt) || !sameAuto) {
      const set = { autoDone: auto, completedAt: complete ? doc.completedAt || now() : null };
      await Days.updateOne({ _id: doc._id }, { $set: set });
      doc = { ...doc, ...set };
    }
    return doc;
  }

  const taskViews = (doc) => {
    const done = new Set([...(doc?.done || []), ...(doc?.autoDone || [])]);
    const auto = new Set(doc?.autoDone || []);
    return (doc?.tasks || []).map((t) => ({
      ...t,
      // Built here, not read from the saved day, so days saved before the limit existed also open 10 questions.
      ...(t.type === "mcq" && t.topicId ? { link: sp.mcqLink(t.topicId) } : {}),
      done: done.has(t.key),
      doneByTest: auto.has(t.key),
    }));
  };
  const progress = (tasks) => ({ total: tasks.length, done: tasks.filter((t) => t.done).length, minutes: tasks.reduce((n, t) => n + (t.minutes || 0), 0) });

  // The most recent earlier day (within CATCH_UP_DAYS) that has unfinished tasks to move.
  async function catchUpFrom(userId, day) {
    const earliest = sp.addDays(day, -CATCH_UP_DAYS);
    const past = (await Days.find({ userId, day: { $gte: earliest, $lt: day } }).sort({ day: -1 }).lean())
      .sort((a, b) => (a.day < b.day ? 1 : -1));
    for (const d of past) {
      if (d.carriedAt || d.completedAt) continue;
      const settled = await settle(userId, d);
      const left = taskViews(settled).filter((t) => !t.done);
      if (left.length) return { doc: settled, left };
    }
    return null;
  }

  /* ---------- admin: upcoming events per department and level ---------- */

  async function eventInput(body, { creating }) {
    const title = clip(body?.title, 80);
    if (title.length < 2) throw httpError(400, "Give the event a name, like \"O&G end of posting exam\".");
    const kind = EVENT_KINDS.includes(body?.kind) ? body.kind : "exam";
    const day = sp.lagosDay(now());
    const date = String(body?.date || "");
    if (!sp.validDay(date)) throw httpError(400, "Pick the date.");
    if (creating && date < day) throw httpError(400, "That date has passed.");
    if (sp.daysBetween(day, date) > 400) throw httpError(400, "Pick a date within the next year.");
    let endDate = body?.endDate ? String(body.endDate) : null;
    if (endDate === date) endDate = null;
    if (endDate && (!sp.validDay(endDate) || endDate < date)) throw httpError(400, "The last day must be on or after the first day.");
    if (endDate && sp.daysBetween(date, endDate) > 30) throw httpError(400, "An event can last at most 30 days.");
    const courseId = String(body?.courseId || "");
    if (!validId(courseId) || !(await courseExists(courseId))) throw httpError(400, "Pick the department.");
    const levels = [...new Set((Array.isArray(body?.levels) ? body.levels : []).map(Number))].filter((l) => LEVELS.includes(l)).sort();
    if (!levels.length) throw httpError(400, "Pick at least one level.");
    const subjectIds = [...new Set((Array.isArray(body?.subjectIds) ? body.subjectIds : []).map(String))];
    if (subjectIds.length > MAX_SUBJECTS) throw httpError(400, `Pick at most ${MAX_SUBJECTS} subjects.`);
    if (subjectIds.length) {
      if (!subjectIds.every(validId)) throw httpError(400, "Invalid subject.");
      const allowed = new Set(await classSubjects(courseId, levels));
      if (!subjectIds.every((id) => allowed.has(id))) throw httpError(400, "Those subjects must belong to this department and these levels.");
    }
    const note = clip(body?.note, 300);
    return { title, kind, date, endDate, courseId, levels, subjectIds, note };
  }
  const adminEventView = (e, inPlans = 0) => ({
    id: String(e._id), title: e.title, kind: e.kind, date: e.date, endDate: e.endDate || null,
    courseId: String(e.courseId), levels: e.levels, subjectIds: (e.subjectIds || []).map(String), note: e.note || "",
    inPlans, createdAt: e.createdAt,
  });

  router.get("/admin/events", adminAuth, wrap(async (req, res) => {
    const day = sp.lagosDay(now());
    const filter = {};
    if (req.query.courseId) {
      if (!validId(String(req.query.courseId))) throw httpError(400, "Invalid department.");
      filter.courseId = String(req.query.courseId);
    }
    const when = ["upcoming", "past", "all"].includes(req.query.when) ? req.query.when : "upcoming";
    const rows = (await Events.find(filter).lean())
      .filter((e) => when === "all" || (when === "upcoming" ? (e.endDate || e.date) >= day : (e.endDate || e.date) < day))
      .sort((a, b) => (when === "past" ? (a.date < b.date ? 1 : -1) : (a.date < b.date ? -1 : 1)))
      .slice(0, 200);
    const ids = rows.map((e) => String(e._id));
    const plans = ids.length ? await Plans.find({ "exams.eventId": { $in: ids } }).select("exams.eventId").lean() : [];
    const counts = new Map();
    for (const p of plans) for (const e of p.exams || []) if (e.eventId) counts.set(String(e.eventId), (counts.get(String(e.eventId)) || 0) + 1);
    res.json({ today: day, events: rows.map((e) => adminEventView(e, counts.get(String(e._id)) || 0)) });
  }));

  router.post("/admin/events", adminAuth, wrap(async (req, res) => {
    const input = await eventInput(req.body, { creating: true });
    const saved = plain(await Events.create(input));
    let notifying = false;
    if (req.body?.notify === true) { notifying = true; runLater(() => notify(saved)); }
    res.status(201).json({ event: adminEventView(saved), notifying });
  }));

  router.put("/admin/events/:id", adminAuth, wrap(async (req, res) => {
    if (!validId(req.params.id)) throw httpError(400, "Invalid event.");
    const old = await Events.findOne({ _id: req.params.id }).lean();
    if (!old) throw httpError(404, "That event no longer exists.");
    const input = await eventInput(req.body, { creating: false });
    await Events.updateOne({ _id: req.params.id }, { $set: input });
    // Students who added it keep their own subjects and minutes; the name and date follow the event.
    let moved = 0;
    if (old.title !== input.title || old.date !== input.date) {
      const plans = await Plans.find({ "exams.eventId": req.params.id }).lean();
      for (const p of plans) {
        const exams = p.exams.map((e) => (String(e.eventId) === req.params.id ? { ...e, name: input.title.slice(0, 60), date: input.date } : e));
        await Plans.updateOne({ _id: p._id }, { $set: { exams } });
        moved += 1;
      }
    }
    let notifying = false;
    if (req.body?.notify === true) { notifying = true; runLater(() => notify({ ...old, ...input, _id: old._id })); }
    res.json({ event: adminEventView({ ...old, ...input }), updatedPlans: moved, notifying });
  }));

  router.delete("/admin/events/:id", adminAuth, wrap(async (req, res) => {
    if (!validId(req.params.id)) throw httpError(400, "Invalid event.");
    if (!(await Events.findOne({ _id: req.params.id }).lean())) throw httpError(404, "That event no longer exists.");
    await Events.deleteOne({ _id: req.params.id });
    res.json({ ok: true }); // students who added it keep the exam in their own planner
  }));

  // The calendar file behind "Add to my phone calendar". No login: the signed link is the permission.
  router.get("/calendar/:file", (req, res) => {
    let d = null;
    try { d = jwt.verify(String(req.params.file || "").replace(/\.ics$/, ""), process.env.JWT_SECRET); } catch { d = null; }
    if (!d || d.p !== "ics" || !sp.validDay(d.d) || (d.e && !sp.validDay(d.e))) {
      return res.status(404).type("text/plain").send("This calendar link has expired. Open your study planner and tap Add to my phone calendar again.");
    }
    const name = String(d.n || "Exam");
    const file = name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "exam";
    res.set("Content-Type", "text/calendar; charset=utf-8");
    res.set("Content-Disposition", `inline; filename="${file}.ics"`);
    res.set("Cache-Control", "private, max-age=300");
    res.send(calendarFile({ id: d.i, name, date: d.d, endDate: d.e }, now()));
  });

  // From the link in a study plan email: no login needed, the signed link proves who it is.
  router.post("/email-off", wrap(async (req, res) => {
    let userId;
    try { userId = verifyEmailOffToken(req.body?.token); } catch {
      throw httpError(400, "This link is invalid or has expired. You can change study plan emails in the Study planner after logging in.");
    }
    const emails = req.body?.on === true ? "countdown" : "off";
    await Plans.updateOne({ userId }, { $set: { emails } });
    res.json({ ok: true, planEmails: emails !== "off" });
  }));

  // For an outside scheduler at 7pm Lagos time (the push run also sends these).
  router.post("/run-reminders", wrap(async (req, res) => {
    const secret = env.PUSH_CRON_SECRET;
    const given = String(req.get("x-cron-secret") || "");
    if (!secret || secret.length < 16 || given.length !== secret.length || !require("crypto").timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      throw httpError(401, "Wrong scheduler secret.");
    }
    res.json(await router.runEmails({ now: now() }));
  }));

  router.use(authenticate);

  // Reminder settings (the 7pm app notification is turned on per browser, in the page).
  router.put("/settings", wrap(async (req, res) => {
    const emails = String(req.body?.emails || "");
    if (!EMAIL_CHOICES.includes(emails)) throw httpError(400, "Pick how often to get study plan emails.");
    if (!(await Plans.findOne({ userId: req.userId }).lean())) {
      try { await Plans.create({ userId: req.userId, exams: [], pinned: [], emails }); } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    await Plans.updateOne({ userId: req.userId }, { $set: { emails } });
    res.json({ emails });
  }));

  // Full planner page. ?brief=1 for the dashboard card (today and the countdown only).
  router.get("/", wrap(async (req, res) => {
    const at = now();
    const { plan, exam, day, doc, data: built } = await today(req.userId, at);
    const exams = [...(plan?.exams || [])]
      .filter((e) => sp.daysBetween(e.date, day) <= KEEP_PAST_EXAM_DAYS)
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((e) => examView(e, day));
    const tasks = taskViews(doc);
    const me = await student(req.userId);
    const events = await classEvents(me, day, plan);
    const examToday = (plan?.exams || []).find((e) => e.date === day);
    const out = {
      today: day,
      weekday: sp.weekday(day),
      exam: exam ? examView(exam, day) : null,
      examToday: examToday ? { id: String(examToday._id), name: examToday.name } : null,
      exams,
      tasks,
      progress: progress(tasks),
      minuteChoices: sp.MINUTE_CHOICES,
    };
    if (req.query.brief === "1") {
      const next = events.find((e) => !e.added && ["exam", "test"].includes(e.kind) && e.daysLeft > 0);
      out.nextEvent = next ? { id: next.id, title: next.title, date: next.date, daysLeft: next.daysLeft } : null;
      return res.json(out);
    }
    out.events = events;
    out.reminders = { emails: plan?.emails || "countdown", email: me.email || "" };
    if (!exam) return res.json(out);

    const data = built || await load(me, exam);
    out.canAddEssay = sp.nextEssays(data.essays, 1, { skip: new Set(tasks.map((t) => t.key)) }).length > 0;
    const practised = data.stats.filter((t) => t.attempts > 0).length;
    out.coverage = { practised, total: data.stats.length };
    const pinned = new Set((plan.pinned || []).map(String));
    out.priority = data.stats
      .filter((t) => t.attempts === 0 || t.lastPct < sp.WEAK_BELOW)
      .sort((a, b) => (a.attempts === 0) - (b.attempts === 0) || (a.lastPct ?? 0) - (b.lastPct ?? 0))
      .slice(0, 8)
      .map((t) => ({ topicId: t.topicId, name: t.name, subjectName: t.subjectName, lastPct: t.lastPct, attempts: t.attempts, pinned: pinned.has(t.topicId), inToday: tasks.some((x) => x.topicId === t.topicId) }));
    out.pinned = data.stats.filter((t) => pinned.has(t.topicId)).map((t) => ({ topicId: t.topicId, name: t.name }));

    // Week strip: yesterday, today and the next five days.
    const ahead = sp.forecast({ exam, today: day, stats: data.stats, days: 5 });
    const yesterday = sp.addDays(day, -1);
    const yDoc = await Days.findOne({ userId: req.userId, day: yesterday }).lean();
    const ySettled = yDoc ? await settle(req.userId, yDoc) : null;
    const yTasks = taskViews(ySettled);
    const examDays = new Map((plan.exams || []).map((e) => [e.date, e.name]));
    const eventOn = (d) => events.find((e) => e.date <= d && d <= (e.endDate || e.date));
    out.week = [
      { day: yesterday, weekday: sp.weekday(yesterday), kind: "past", total: yTasks.length, done: yTasks.filter((t) => t.done).length },
      { day, weekday: sp.weekday(day), kind: "today", total: tasks.length, done: out.progress.done },
      ...ahead.map((a) => ({ ...a, weekday: sp.weekday(a.day) })),
    ].map((w) => ({ ...w, examName: examDays.get(w.day) || null, eventName: examDays.has(w.day) ? null : eventOn(w.day)?.title || null }));

    const catchUp = await catchUpFrom(req.userId, day);
    out.catchUp = catchUp ? { day: catchUp.doc.day, weekday: sp.weekday(catchUp.doc.day), count: catchUp.left.length } : null;
    res.json(out);
  }));

  // Month view: which days the plan was finished, practised, or missed. ?month=YYYY-MM
  router.get("/month", wrap(async (req, res) => {
    const day = sp.lagosDay(now());
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? req.query.month : day.slice(0, 7);
    const first = `${month}-01`;
    if (!sp.validDay(first)) throw httpError(400, "Invalid month.");
    const next = sp.addDays(first, 32).slice(0, 7) + "-01";
    const [plan, docs, results, me] = await Promise.all([
      Plans.findOne({ userId: req.userId }).lean(),
      Days.find({ userId: req.userId, day: { $gte: first, $lt: next } }).lean(),
      resultsBetween(req.userId, sp.dayRange(first).start, sp.dayRange(next).start),
      Users.findById(req.userId).select("courseId level").lean(),
    ]);
    const classRows = me?.courseId ? await Events.find({ courseId: me.courseId, levels: Number(me.level) }).lean() : [];
    const events = classRows
      .filter((e) => e.date < next && (e.endDate || e.date) >= first)
      .map((e) => ({ id: String(e._id), title: e.title, kind: e.kind, date: e.date, endDate: e.endDate || null }));
    const practised = new Set(results.map((r) => sp.lagosDay(new Date(r.createdAt))));
    const byDay = new Map(docs.map((d) => [d.day, d]));
    const days = [];
    for (let d = first; d < next; d = sp.addDays(d, 1)) {
      const doc = byDay.get(d);
      let status = null;
      if (doc && doc.completedAt) status = "done";
      else if (doc && d < day) status = practised.has(d) ? "partial" : "missed";
      else if (practised.has(d)) status = "practised";
      days.push({ day: d, status });
    }
    const exams = (plan?.exams || []).filter((e) => e.date >= first && e.date < next).map((e) => ({ id: String(e._id), name: e.name, date: e.date }));
    res.json({ month, today: day, days, exams, events });
  }));

  // Subjects the student can add to an exam (their level and earlier ones).
  router.get("/subjects", wrap(async (req, res) => {
    const user = await student(req.userId);
    const subjects = await subjectsFor(user);
    res.json({ level: user.level, subjects, essays: await essayGroupsFor(user, subjects) });
  }));

  async function examInput(body, user) {
    const name = clip(body?.name, 60);
    if (name.length < 2) throw httpError(400, "Give the exam a name, like \"O&G end of posting\".");
    const date = String(body?.date || "");
    const day = sp.lagosDay(now());
    if (!sp.validDay(date)) throw httpError(400, "Pick the exam date.");
    if (date < day) throw httpError(400, "That date has passed. Pick a date from today on.");
    if (sp.daysBetween(day, date) > 400) throw httpError(400, "Pick a date within the next year.");
    const ids = [...new Set((Array.isArray(body?.subjectIds) ? body.subjectIds : []).map(String))];
    if (!ids.length) throw httpError(400, "Pick at least one subject this exam covers.");
    if (ids.length > MAX_SUBJECTS) throw httpError(400, `Pick at most ${MAX_SUBJECTS} subjects.`);
    if (!ids.every(validId)) throw httpError(400, "Invalid subject.");
    const allowed = new Set((await subjectsFor(user)).map((s) => s.id));
    if (!ids.every((id) => allowed.has(id))) throw httpError(400, "One of those subjects isn't available for your course and level.");
    const minutes = Number(body?.minutesPerDay);
    const minutesPerDay = sp.MINUTE_CHOICES.includes(minutes) ? minutes : 45;
    // Essay papers are optional. A choice whose papers were since taken down is dropped, not refused.
    const essays = {};
    if (Array.isArray(body?.essays)) {
      const open = new Set((await essayGroupsFor(user)).map((g) => g.key));
      essays.essays = sp.essayKeys(body.essays).filter((k) => open.has(k)).slice(0, MAX_ESSAY_GROUPS);
    }
    return { name, date, subjectIds: ids, minutesPerDay, ...essays };
  }

  // "Add to my plan" on a class event: the event must be for this student's class.
  async function eventFor(user, eventId) {
    if (!eventId) return null;
    if (!validId(String(eventId))) throw httpError(400, "Invalid event.");
    const event = await Events.findOne({ _id: String(eventId) }).lean();
    if (!event || String(event.courseId) !== String(user.courseId) || !(event.levels || []).includes(Number(user.level))) {
      throw httpError(404, "That event isn't for your class.");
    }
    return event;
  }

  router.post("/exams", wrap(async (req, res) => {
    const user = await student(req.userId);
    const exam = await examInput(req.body, user);
    const event = await eventFor(user, req.body?.eventId);
    if (!(await Plans.findOne({ userId: req.userId }).lean())) {
      try { await Plans.create({ userId: req.userId, exams: [], pinned: [] }); } catch (error) {
        if (error?.code !== 11000) throw error; // made at the same moment by another request
      }
    }
    const day = sp.lagosDay(now());
    const current = await Plans.findOne({ userId: req.userId }).lean();
    if (event && (current.exams || []).some((e) => String(e.eventId) === String(event._id))) throw httpError(409, "This event is already in your planner.");
    const upcoming = (current.exams || []).filter((e) => e.date >= day);
    if (upcoming.length >= MAX_EXAMS) throw httpError(409, `You can plan for up to ${MAX_EXAMS} exams at a time.`);
    // Drop exams that ended more than a month ago, then add the new one.
    const keep = (current.exams || []).filter((e) => sp.daysBetween(e.date, day) <= KEEP_PAST_EXAM_DAYS);
    const added = { _id: new mongoose.Types.ObjectId(), ...exam, subjectIds: exam.subjectIds.map((id) => new mongoose.Types.ObjectId(id)), eventId: event ? event._id : null };
    await Plans.updateOne({ userId: req.userId }, { $set: { exams: [...keep, added] } });
    res.status(201).json({ exam: examView(added, day) });
  }));

  router.put("/exams/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) throw httpError(400, "Invalid exam.");
    const user = await student(req.userId);
    const plan = await Plans.findOne({ userId: req.userId }).lean();
    const old = plan?.exams?.find((e) => String(e._id) === req.params.id);
    if (!old) throw httpError(404, "That exam isn't in your planner.");
    const exam = await examInput(req.body, user);
    const updated = { ...old, ...exam, subjectIds: exam.subjectIds.map((id) => new mongoose.Types.ObjectId(id)) };
    await Plans.updateOne({ userId: req.userId }, { $set: { exams: plan.exams.map((e) => (String(e._id) === req.params.id ? updated : e)) } });
    res.json({ exam: examView(updated, sp.lagosDay(now())) });
  }));

  router.delete("/exams/:id", wrap(async (req, res) => {
    if (!validId(req.params.id)) throw httpError(400, "Invalid exam.");
    const plan = await Plans.findOne({ userId: req.userId }).lean();
    if (!plan?.exams?.some((e) => String(e._id) === req.params.id)) throw httpError(404, "That exam isn't in your planner.");
    await Plans.updateOne({ userId: req.userId }, { $set: { exams: plan.exams.filter((e) => String(e._id) !== req.params.id) } });
    // Today's plan for that exam goes with it; earlier days stay for the calendar.
    const day = sp.lagosDay(now());
    await Days.deleteOne({ userId: req.userId, day, examId: req.params.id, completedAt: null });
    res.json({ ok: true });
  }));

  // Tick or untick one of today's tasks.
  router.put("/today/:key", wrap(async (req, res) => {
    const key = String(req.params.key || "");
    const { doc } = await today(req.userId);
    if (!doc || !doc.tasks.some((t) => t.key === key)) throw httpError(404, "That task isn't in today's plan.");
    const done = req.body?.done !== false;
    await Days.updateOne({ _id: doc._id }, done ? { $addToSet: { done: key } } : { $pull: { done: key } });
    const after = await settle(req.userId, await Days.findOne({ _id: doc._id }).lean());
    const tasks = taskViews(after);
    res.json({ tasks, progress: progress(tasks), completed: Boolean(after.completedAt) });
  }));

  // "Add an essay question": one more for today, the next one they haven't read.
  router.post("/today/essay", wrap(async (req, res) => {
    const { doc, exam } = await today(req.userId);
    if (!doc) throw httpError(404, "Add an exam first.");
    if (doc.tasks.length >= MAX_DAY_TASKS) throw httpError(409, "Today's plan is full. Finish a few tasks first.");
    const { essays } = await load(await student(req.userId), exam);
    const [next] = sp.nextEssays(essays, 1, { skip: new Set(doc.tasks.map((t) => t.key)) });
    if (!next) throw httpError(404, "There are no more questions in the essay papers you picked. Edit the exam to pick more.");
    const task = { ...sp.essayTask(next), added: true };
    await Days.updateOne({ _id: doc._id }, { $push: { tasks: { $each: [task] } } });
    const tasks = taskViews(await settle(req.userId, await Days.findOne({ _id: doc._id }).lean()));
    res.json({ tasks, progress: progress(tasks), title: task.title });
  }));

  // "Missed a day? Move to today": brings an earlier day's unfinished tasks into today.
  router.post("/catch-up", wrap(async (req, res) => {
    const { doc } = await today(req.userId);
    if (!doc) throw httpError(404, "Add an exam first.");
    const found = await catchUpFrom(req.userId, doc.day);
    if (!found) throw httpError(409, "Nothing left over to move.");
    const have = new Set(doc.tasks.map((t) => t.key));
    const moved = found.left.filter((t) => !have.has(t.key)).map(({ done, doneByTest, ...t }) => ({ ...t, carried: found.doc.day }));
    await Days.updateOne({ _id: found.doc._id, carriedAt: null }, { $set: { carriedAt: now() } });
    if (moved.length) await Days.updateOne({ _id: doc._id }, { $push: { tasks: { $each: moved } } });
    const after = await settle(req.userId, await Days.findOne({ _id: doc._id }).lean());
    const tasks = taskViews(after);
    res.json({ moved: moved.length, tasks, progress: progress(tasks) });
  }));

  // "Add to plan" for a topic (it's put in every day's plan until they remove it).
  router.post("/pinned", wrap(async (req, res) => {
    const topicId = String(req.body?.topicId || "");
    if (!validId(topicId)) throw httpError(400, "Invalid topic.");
    const plan = await Plans.findOne({ userId: req.userId }).lean();
    if (!plan) throw httpError(404, "Add an exam first.");
    const pinned = (plan.pinned || []).map(String);
    if (!pinned.includes(topicId)) {
      if (pinned.length >= MAX_PINNED) throw httpError(409, `You can add up to ${MAX_PINNED} topics. Remove one first.`);
      await Plans.updateOne({ userId: req.userId }, { $set: { pinned: [...pinned, topicId] } });
    }
    res.json({ ok: true });
  }));

  router.delete("/pinned/:topicId", wrap(async (req, res) => {
    const plan = await Plans.findOne({ userId: req.userId }).lean();
    if (plan) await Plans.updateOne({ userId: req.userId }, { $set: { pinned: (plan.pinned || []).map(String).filter((id) => id !== req.params.topicId) } });
    res.json({ ok: true });
  }));

  // For the 7pm reminder: what's left on today's plan (null when there's no plan).
  router.reminderFor = async (userId, at) => {
    const { exam, day, doc } = await today(userId, at);
    if (!exam || !doc?.tasks?.length) return null;
    const left = taskViews(doc).filter((t) => !t.done);
    return {
      examName: exam.name, daysLeft: sp.daysBetween(day, exam.date), total: doc.tasks.length, left: left.length, next: left[0]?.title || "",
      tasksLeft: left.map((t) => ({ title: t.title, detail: t.detail, link: t.link })),
    };
  };

  // The study plan emails (see utils/planEmails.js).
  router.runEmails = (opts = {}) => runPlanEmails({ Plans, Users, sendEmail, reminderFor: router.reminderFor }, { now: now(), ...opts });

  return router;
}

let defaultRouter = null;
function createDefaultStudyPlanRouter() {
  if (!defaultRouter) defaultRouter = createStudyPlanRouter();
  return defaultRouter;
}
// The 7pm reminder asks these. Safe to call before the router is mounted.
const reminderFor = (userId, at) => createDefaultStudyPlanRouter().reminderFor(userId, at);
const runEmails = (opts) => createDefaultStudyPlanRouter().runEmails(opts);

module.exports = { createStudyPlanRouter, createDefaultStudyPlanRouter, reminderFor, runEmails, loadPlanData };
