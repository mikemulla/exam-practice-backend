const express = require("express");
const { buildBoard } = require("./leaderboardRoutes");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { computeInsights } = require("./reportRoutes");
const { dayKey, lagosMidnight, statusOf, ONLINE_MS } = require("../utils/activity");
const { TEMPLATES, PLACEHOLDERS, varsFor, renderCheckIn } = require("../utils/checkIn");

const DAY = 24 * 60 * 60 * 1000;
const RANGES = { today: 1, 7: 7, 30: 30, 90: 90 };
const CACHE_MS = 60 * 1000;
const MAX_RESULTS = 20000;
const MAX_ANSWER_RESULTS = 3000;
const AREA_LABEL = {
  test: "Taking a test",
  review: "Reading a quick review",
  tutor: "Asking the tutor",
  leaderboard: "Looking at the leaderboard",
  results: "Checking results",
  app: "Browsing the app",
};
const CHECKIN_GAP_MS = 24 * 60 * 60 * 1000;
const MAX_CHECKIN_BATCH = 100;
const STATUSES = ["online", "today", "week", "inactive", "never"];

const isObjectId = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);
const pct = (score, total) => (Number(total) > 0 ? Number(score) / Number(total) : 0);
const isPerfect = (r) => Number(r.total) >= 5 && Number(r.score) === Number(r.total);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lagosParts(date) {
  const d = new Date(new Date(date).getTime() + 60 * 60 * 1000);
  return { weekday: (d.getUTCDay() + 6) % 7, hour: d.getUTCHours() }; // Monday = 0
}

function dayKeys(now, count) {
  const keys = [];
  for (let i = count - 1; i >= 0; i -= 1) keys.push(dayKey(new Date(now.getTime() - i * DAY)));
  return keys;
}

function userFilterFrom(query) {
  const filter = {};
  if (isObjectId(query.courseId)) filter.courseId = query.courseId;
  const level = Number(query.level);
  if ([100, 200, 300, 400, 500, 600].includes(level)) filter.level = level;
  return filter;
}

function createAdminRouter({
  User,
  TestResult,
  Subject,
  Topic,
  Question,
  QuestionReport,
  SubjectRequest,
  QuickReview,
  UserActivityDay,
  UserLogin,
  CheckInEmail = null, // keeps a record of each check-in, for "who came back"
  forgetSession = () => {},
  sendEmail = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => new Date(),
}) {
  const router = express.Router();
  router.use(verifyAdminToken);
  const cache = new Map();

  // ---------- Overview analytics ----------
  router.get("/analytics", async (req, res) => {
    try {
      const rangeKey = String(req.query.range || "30");
      const days = RANGES[rangeKey] || 30;
      const userFilter = userFilterFrom(req.query);
      const cacheKey = JSON.stringify([rangeKey, userFilter]);
      const hit = cache.get(cacheKey);
      if (hit && now().getTime() - hit.at < CACHE_MS) return res.json(hit.body);

      const t = now();
      const since = rangeKey === "today" ? lagosMidnight(t) : new Date(t.getTime() - days * DAY);
      const span = t.getTime() - since.getTime();
      const prevSince = new Date(since.getTime() - span);
      const chartDays = Math.max(days, 7);
      const allKeys = dayKeys(t, Math.max(chartDays, 14));
      const chartKeys = allKeys.slice(-chartDays);
      const chartSince = new Date(Date.parse(`${allKeys[0]}T00:00:00Z`) - 60 * 60 * 1000);
      const filtered = Object.keys(userFilter).length > 0;

      const users = await User.find(userFilter)
        .select("fullName level courseId createdAt lastSeenAt lastArea weeklyDigest")
        .lean();
      const userIds = users.map((u) => u._id);
      const scope = filtered ? { userId: { $in: userIds } } : {};
      const earliest = new Date(Math.min(prevSince.getTime(), chartSince.getTime()));

      const [results, testedIds, activityRows, openReports, pendingRequests, topicIds, reviewedTopicIds, firstTracked] =
        await Promise.all([
          TestResult.find({ ...scope, createdAt: { $gte: earliest } })
            .select("userId subjectId score total createdAt mode")
            .sort({ createdAt: -1 })
            .limit(MAX_RESULTS)
            .lean(),
          TestResult.distinct("userId", scope),
          UserActivityDay.find({ ...scope, day: { $gte: allKeys[0] } }).select("userId day").lean(),
          QuestionReport.countDocuments({ status: "open" }),
          SubjectRequest.countDocuments({ status: "pending" }),
          Topic.distinct("_id"),
          QuickReview.distinct("topicId"),
          UserActivityDay.findOne({}).sort({ day: 1 }).select("day").lean(),
        ]);

      const inRange = results.filter((r) => new Date(r.createdAt) >= since);
      const inPrev = results.filter((r) => new Date(r.createdAt) >= prevSince && new Date(r.createdAt) < since);
      const avg = (rows) => (rows.length ? Math.round((rows.reduce((s, r) => s + pct(r.score, r.total), 0) / rows.length) * 100) : null);
      const tested = new Set(testedIds.map(String));
      const tms = t.getTime();
      const seen = (u) => (u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : 0);
      const midnight = lagosMidnight(t).getTime();

      // Daily activity: tracked active days, plus anyone who finished a test that day (covers the time before tracking).
      const activeByDay = new Map(allKeys.map((k) => [k, new Set()]));
      const testsByDay = new Map(allKeys.map((k) => [k, 0]));
      for (const row of activityRows) activeByDay.get(row.day)?.add(String(row.userId));
      for (const r of results) {
        const k = dayKey(r.createdAt);
        if (!activeByDay.has(k)) continue;
        activeByDay.get(k).add(String(r.userId));
        testsByDay.set(k, testsByDay.get(k) + 1);
      }
      const signupsByDay = new Map(chartKeys.map((k) => [k, 0]));
      for (const u of users) {
        const k = dayKey(u.createdAt);
        if (signupsByDay.has(k)) signupsByDay.set(k, signupsByDay.get(k) + 1);
      }

      const activeIn = (keys) => {
        const ids = new Set();
        for (const k of keys) activeByDay.get(k)?.forEach((id) => ids.add(id));
        return ids.size;
      };

      // Busiest hours: 7 days x 12 two-hour blocks, Lagos time.
      const heat = Array.from({ length: 7 }, () => Array(12).fill(0));
      for (const r of inRange) {
        const { weekday, hour } = lagosParts(r.createdAt);
        heat[weekday][Math.floor(hour / 2)] += 1;
      }

      const scoreBuckets = Array(10).fill(0);
      for (const r of inRange) scoreBuckets[Math.min(9, Math.floor(pct(r.score, r.total) * 10))] += 1;

      const bySubject = new Map();
      for (const r of inRange) {
        const id = String(r.subjectId);
        const row = bySubject.get(id) || { subjectId: id, tests: 0, sum: 0 };
        row.tests += 1;
        row.sum += pct(r.score, r.total);
        bySubject.set(id, row);
      }
      const topSubjects = [...bySubject.values()].sort((a, b) => b.tests - a.tests).slice(0, 6);
      const subjectDocs = topSubjects.length
        ? await Subject.find({ _id: { $in: topSubjects.map((s) => s.subjectId) } }).select("name level").lean()
        : [];
      const subjectName = new Map(subjectDocs.map((s) => [String(s._id), s]));

      // Hardest questions in the range (20+ attempts).
      const withAnswers = await TestResult.find({ ...scope, createdAt: { $gte: since }, "answers.0": { $exists: true } })
        .select("+answers score total mode")
        .sort({ createdAt: -1 })
        .limit(MAX_ANSWER_RESULTS)
        .lean();
      const hardRows = computeInsights(withAnswers, { minAttempts: 20 })
        .sort((a, b) => a.correctRate - b.correctRate)
        .slice(0, 5);
      const hardDocs = hardRows.length
        ? await Question.find({ _id: { $in: hardRows.map((r) => r.questionId) } })
            .select("questionText topicId subjectId")
            .populate("topicId", "name")
            .populate("subjectId", "name")
            .lean()
        : [];
      const hardById = new Map(hardDocs.map((q) => [String(q._id), q]));

      const online = users
        .filter((u) => seen(u) && tms - seen(u) <= ONLINE_MS)
        .sort((a, b) => seen(b) - seen(a));

      const reviewed = new Set(reviewedTopicIds.map(String));
      const body = {
        range: rangeKey,
        generatedAt: t.toISOString(),
        trackingSince: firstTracked?.day || null,
        kpis: {
          students: users.length,
          newStudents: users.filter((u) => new Date(u.createdAt) >= since).length,
          newStudentsBefore: users.filter((u) => new Date(u.createdAt) >= prevSince && new Date(u.createdAt) < since).length,
          onlineNow: online.length,
          activeToday: users.filter((u) => seen(u) >= midnight).length,
          activeWeek: activeIn(allKeys.slice(-7)),
          activeWeekBefore: activeIn(allKeys.slice(-14, -7)),
          tests: inRange.length,
          averageScore: avg(inRange),
          averageScoreBefore: avg(inPrev),
          perfectScores: inRange.filter(isPerfect).length,
          neverCameBack: users.filter((u) => !tested.has(String(u._id)) && !u.lastSeenAt && tms - new Date(u.createdAt).getTime() > DAY).length,
        },
        daily: chartKeys.map((k) => ({ day: k, active: activeByDay.get(k).size, tests: testsByDay.get(k), signups: signupsByDay.get(k) })),
        heat,
        scoreBuckets,
        subjects: topSubjects.map((s) => ({
          subjectId: s.subjectId,
          name: subjectName.get(s.subjectId)?.name || "Deleted subject",
          level: subjectName.get(s.subjectId)?.level || null,
          tests: s.tests,
          averageScore: Math.round((s.sum / s.tests) * 100),
        })),
        hardest: hardRows.map((r) => {
          const q = hardById.get(r.questionId);
          return {
            questionId: r.questionId,
            questionText: q?.questionText || "Deleted question",
            topic: q?.topicId?.name || "",
            subject: q?.subjectId?.name || "",
            attempts: r.attempts,
            correctRate: r.correctRate,
          };
        }),
        online: online.slice(0, 8).map((u) => ({
          id: String(u._id),
          fullName: u.fullName,
          level: u.level,
          doing: AREA_LABEL[u.lastArea] || AREA_LABEL.app,
          lastSeenAt: u.lastSeenAt,
        })),
        attention: {
          openReports,
          pendingRequests,
          topicsWithoutReview: topicIds.filter((id) => !reviewed.has(String(id))).length,
          weeklyEmailSubscribers: users.filter((u) => u.weeklyDigest !== false).length,
        },
      };
      cache.set(cacheKey, { at: now().getTime(), body });
      res.json(body);
    } catch (error) {
      console.error("Admin analytics error:", error);
      res.status(500).json({ message: "Couldn't load analytics" });
    }
  });

  // ---------- Students with login status ----------
  // ---------- Leaderboard (one class, with names; students only ever see positions) ----------
  router.get("/leaderboard", async (req, res) => {
    try {
      const courseId = String(req.query.courseId || "");
      const level = Number(req.query.level);
      if (!/^[a-f0-9]{24}$/i.test(courseId)) return res.status(400).json({ message: "Choose a course" });
      if (![100, 200, 300, 400, 500, 600].includes(level)) return res.status(400).json({ message: "Choose a level" });
      const period = req.query.period === "month" ? "month" : "all";
      const board = await buildBoard({ User, TestResult, Subject, courseId, level, period, now: now() });
      const top = board.rows.slice(0, 100);
      const people = await User.find({ _id: { $in: top.map((r) => r.userId) } }).select("fullName email lastSeenAt").lean();
      const byId = new Map(people.map((u) => [String(u._id), u]));
      res.json({
        period,
        level,
        classSize: board.classSize,
        rankedCount: board.rows.length,
        rows: top.map((r) => {
          const u = byId.get(r.userId) || {};
          return { rank: r.rank, perfects: r.perfects, reachedAt: new Date(r.reachedAt), userId: r.userId, fullName: u.fullName || "Deleted student", email: u.email || "", lastSeenAt: u.lastSeenAt || null };
        }),
      });
    } catch (error) {
      console.error("Admin leaderboard error:", error);
      res.status(500).json({ message: "Couldn't load the leaderboard" });
    }
  });

  router.get("/students", async (req, res) => {
    try {
      const t = now();
      const filter = userFilterFrom(req.query);
      const q = String(req.query.q || "").trim().slice(0, 80);
      if (q) filter.$or = [{ fullName: new RegExp(escapeRegex(q), "i") }, { email: new RegExp(escapeRegex(q), "i") }];
      const status = STATUSES.includes(req.query.status) ? req.query.status : "all";
      const sort = ["lastSeen", "name", "joined"].includes(req.query.sort) ? req.query.sort : "lastSeen";
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 5), 100);
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

      const users = await User.find(filter)
        .select("fullName email level courseId createdAt lastSeenAt lastSeenEstimated lastArea lastDevice lastInstalled lastLoginAt loginCount")
        .populate("courseId", "name")
        .lean();
      const tested = new Set((await TestResult.distinct("userId", { userId: { $in: users.map((u) => u._id) } })).map(String));

      const withStatus = users.map((u) => {
        let s = statusOf(u, t, { hasTests: tested.has(String(u._id)) });
        if (s === "never" && t.getTime() - new Date(u.createdAt).getTime() < DAY) s = "week"; // just signed up
        return { ...u, status: s };
      });
      const counts = { all: withStatus.length, online: 0, today: 0, week: 0, inactive: 0, never: 0 };
      for (const u of withStatus) {
        if (u.status === "online") counts.online += 1;
        if (["online", "today"].includes(u.status)) counts.today += 1;
        if (["online", "today", "week"].includes(u.status)) counts.week += 1;
        if (u.status === "inactive") counts.inactive += 1;
        if (u.status === "never") counts.never += 1;
      }
      const matches = (u) =>
        status === "all" ||
        (status === "online" && u.status === "online") ||
        (status === "today" && ["online", "today"].includes(u.status)) ||
        (status === "week" && ["online", "today", "week"].includes(u.status)) ||
        u.status === status;
      const seen = (u) => (u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : 0);
      const sorted = withStatus.filter(matches).sort((a, b) => {
        if (sort === "name") return String(a.fullName).localeCompare(String(b.fullName));
        if (sort === "joined") return new Date(b.createdAt) - new Date(a.createdAt);
        return seen(b) - seen(a) || new Date(b.createdAt) - new Date(a.createdAt);
      });
      const pageRows = sorted.slice((page - 1) * limit, page * limit);
      const ids = pageRows.map((u) => u._id);

      const [results, logins] = await Promise.all([
        ids.length ? TestResult.find({ userId: { $in: ids } }).select("userId score total").lean() : [],
        ids.length ? UserLogin.find({ userId: { $in: ids }, at: { $gte: new Date(t.getTime() - 30 * DAY) } }).select("userId").lean() : [],
      ]);
      const stats = new Map();
      for (const r of results) {
        const s = stats.get(String(r.userId)) || { tests: 0, sum: 0, perfect: 0 };
        s.tests += 1;
        s.sum += pct(r.score, r.total);
        if (isPerfect(r)) s.perfect += 1;
        stats.set(String(r.userId), s);
      }
      const loginCount = new Map();
      for (const l of logins) loginCount.set(String(l.userId), (loginCount.get(String(l.userId)) || 0) + 1);

      res.json({
        counts,
        page,
        limit,
        total: sorted.length,
        totalPages: Math.max(1, Math.ceil(sorted.length / limit)),
        students: pageRows.map((u) => {
          const s = stats.get(String(u._id)) || { tests: 0, sum: 0, perfect: 0 };
          return {
            id: String(u._id),
            fullName: u.fullName,
            email: u.email,
            course: u.courseId ? { id: String(u.courseId._id), name: u.courseId.name } : null,
            level: u.level,
            joinedAt: u.createdAt,
            status: u.status,
            lastSeenAt: u.lastSeenAt,
            lastSeenEstimated: Boolean(u.lastSeenEstimated),
            doing: u.status === "online" ? AREA_LABEL[u.lastArea] || AREA_LABEL.app : null,
            lastLoginAt: u.lastLoginAt,
            loginsLast30Days: loginCount.get(String(u._id)) || 0,
            device: u.lastDevice,
            installed: Boolean(u.lastInstalled),
            tests: s.tests,
            averageScore: s.tests ? Math.round((s.sum / s.tests) * 100) : null,
            perfectScores: s.perfect,
          };
        }),
      });
    } catch (error) {
      console.error("Admin students error:", error);
      res.status(500).json({ message: "Couldn't load students" });
    }
  });

  router.get("/students/:id", async (req, res) => {
    try {
      if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid student" });
      const t = now();
      const u = await User.findById(req.params.id)
        .select("fullName email level courseId createdAt lastSeenAt lastSeenEstimated lastArea lastDevice lastInstalled lastLoginAt loginCount weeklyDigest lastCheckInAt")
        .populate("courseId", "name")
        .lean();
      if (!u) return res.status(404).json({ message: "Student not found" });
      const keys = dayKeys(t, 35);
      const [results, activity, logins] = await Promise.all([
        TestResult.find({ userId: u._id }).select("subjectId topicId score total createdAt mode").populate("topicId", "name").sort({ createdAt: -1 }).lean(),
        UserActivityDay.find({ userId: u._id, day: { $gte: keys[0] } }).select("day").lean(),
        UserLogin.find({ userId: u._id }).sort({ at: -1 }).limit(5).lean(),
      ]);
      const activeDays = new Set(activity.map((a) => a.day));
      for (const r of results) activeDays.add(dayKey(r.createdAt));
      const status = statusOf(u, t, { hasTests: results.length > 0 });
      res.json({
        id: String(u._id),
        fullName: u.fullName,
        email: u.email,
        course: u.courseId ? { id: String(u.courseId._id), name: u.courseId.name } : null,
        level: u.level,
        joinedAt: u.createdAt,
        status,
        doing: status === "online" ? AREA_LABEL[u.lastArea] || AREA_LABEL.app : null,
        lastSeenAt: u.lastSeenAt,
        lastSeenEstimated: Boolean(u.lastSeenEstimated),
        lastLoginAt: u.lastLoginAt,
        loginCount: u.loginCount || 0,
        device: u.lastDevice,
        installed: Boolean(u.lastInstalled),
        weeklyDigest: u.weeklyDigest !== false,
        lastCheckInAt: u.lastCheckInAt || null,
        tests: results.length,
        averageScore: results.length ? Math.round((results.reduce((s, r) => s + pct(r.score, r.total), 0) / results.length) * 100) : null,
        perfectScores: results.filter(isPerfect).length,
        activeDays: keys.map((k) => ({ day: k, active: activeDays.has(k) })),
        recentLogins: logins.map((l) => ({ at: l.at, device: l.device })),
        recentTests: results.slice(0, 5).map((r) => ({ topic: r.topicId?.name || "Mixed test", score: r.score, total: r.total, at: r.createdAt })),
      });
    } catch (error) {
      console.error("Admin student detail error:", error);
      res.status(500).json({ message: "Couldn't load this student" });
    }
  });

  router.post("/students/:id/logout-all", async (req, res) => {
    try {
      if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid student" });
      const result = await User.updateOne({ _id: req.params.id }, { $set: { sessionsRevokedAt: now() } });
      if (!result.matchedCount) return res.status(404).json({ message: "Student not found" });
      forgetSession(req.params.id);
      res.json({ message: "Signed out of all devices" });
    } catch (error) {
      console.error("Logout-all error:", error);
      res.status(500).json({ message: "Couldn't sign this student out" });
    }
  });

  // ---------- Check-in / reminder emails ----------
  router.get("/check-in/templates", (req, res) => {
    res.json({ templates: TEMPLATES, placeholders: PLACEHOLDERS });
  });

  const loadForEmail = async (ids) => {
    const users = await User.find({ _id: { $in: ids } }).select("fullName email weeklyDigest lastSeenAt lastCheckInAt").lean();
    const results = ids.length
      ? await TestResult.find({ userId: { $in: ids } }).select("userId topicId score total createdAt").populate("topicId", "name").sort({ createdAt: -1 }).limit(5000).lean()
      : [];
    const byUser = new Map();
    for (const r of results) {
      const k = String(r.userId);
      if (!byUser.has(k)) byUser.set(k, []);
      byUser.get(k).push(r);
    }
    return users.map((u) => ({ user: u, results: byUser.get(String(u._id)) || [] }));
  };

  const cleanDraft = (body) => {
    const subject = String(body?.subject || "").trim().slice(0, 150);
    const message = String(body?.message || "").trim().slice(0, 5000);
    const rawImg = String(body?.imageUrl || "").trim().slice(0, 1000);
    let imageUrl = "";
    if (rawImg) {
      try {
        const u = new URL(rawImg);
        if (u.protocol !== "https:" && u.protocol !== "http:") {
          throw new Error("bad proto");
        }
        imageUrl = u.href;
      } catch {
        throw Object.assign(new Error("Image URL must be a valid https:// link."), { status: 400 });
      }
    }
    const imageAlt = String(body?.imageAlt || "").trim().slice(0, 160);
    if (!subject || !message) throw Object.assign(new Error("Write a subject and a message."), { status: 400 });
    return { subject, message, imageUrl, imageAlt };
  };

  router.post("/check-in/preview", async (req, res) => {
    try {
      const { subject, message, imageUrl, imageAlt } = cleanDraft(req.body);
      if (!isObjectId(req.body?.userId)) return res.status(400).json({ message: "Choose a student" });
      const [row] = await loadForEmail([req.body.userId]);
      if (!row) return res.status(404).json({ message: "Student not found" });
      const out = renderCheckIn({ subject, message, imageUrl, imageAlt, vars: varsFor(row.user, row.results, now()), userId: row.user._id });
      res.json({ to: row.user.email, subject: out.subject, message: out.message, imageUrl: out.imageUrl, emailsOff: row.user.weeklyDigest === false });
    } catch (error) {
      res.status(error.status || 500).json({ message: error.status ? error.message : "Couldn't build the preview" });
    }
  });

  router.post("/check-in/send", async (req, res) => {
    try {
      const { subject, message, imageUrl, imageAlt } = cleanDraft(req.body);
      const ids = [...new Set((Array.isArray(req.body?.userIds) ? req.body.userIds : []).filter(isObjectId))];
      if (!ids.length) return res.status(400).json({ message: "Choose at least one student" });
      if (ids.length > MAX_CHECKIN_BATCH) return res.status(400).json({ message: `Send to at most ${MAX_CHECKIN_BATCH} students at a time` });
      if (!sendEmail) return res.status(503).json({ message: "Email isn't set up on the server" });
      const t = now();
      const rows = await loadForEmail(ids);
      const kind = Object.hasOwn(TEMPLATES, String(req.body?.kind)) ? String(req.body.kind) : "checkin";
      const out = { sent: 0, skippedEmailsOff: 0, skippedRecent: 0, failed: 0 };
      for (const { user, results } of rows) {
        if (user.weeklyDigest === false) { out.skippedEmailsOff += 1; continue; }
        if (user.lastCheckInAt && t.getTime() - new Date(user.lastCheckInAt).getTime() < CHECKIN_GAP_MS) { out.skippedRecent += 1; continue; }
        const mail = renderCheckIn({ subject, message, imageUrl, imageAlt, vars: varsFor(user, results, t), userId: user._id });
        try {
          await sendEmail({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text });
          await User.updateOne({ _id: user._id }, { $set: { lastCheckInAt: t } });
          out.sent += 1;
          if (CheckInEmail) await CheckInEmail.create({ userId: user._id, kind, auto: false, sentAt: t }).catch((error) => console.error("Check-in record not saved:", error.message));
          if (rows.length > 1) await sleep(120);
        } catch (error) {
          console.error("Check-in email failed:", user.email, error.message);
          out.failed += 1;
        }
      }
      res.json(out);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ message: error.message });
      console.error("Check-in send error:", error);
      res.status(500).json({ message: "Couldn't send the emails" });
    }
  });

  // ---------- Content overview for Courses & subjects ----------
  router.get("/content", async (req, res) => {
    try {
      const filter = userFilterFrom(req.query); // courseId + level, same shape as users
      const subjects = await Subject.find(filter).select("name level duration courseId source createdAt").populate("courseId", "name").lean();
      const ids = subjects.map((s) => s._id);
      const [topics, questions, reviews] = await Promise.all([
        ids.length ? Topic.find({ subjectId: { $in: ids } }).select("subjectId").lean() : [],
        ids.length ? Question.find({ subjectId: { $in: ids } }).select("subjectId").lean() : [],
        ids.length ? QuickReview.find({ subjectId: { $in: ids } }).select("subjectId isPublished").lean() : [],
      ]);
      const count = (rows, pick = () => true) => {
        const m = new Map();
        for (const r of rows) if (pick(r)) m.set(String(r.subjectId), (m.get(String(r.subjectId)) || 0) + 1);
        return m;
      };
      const t = count(topics), q = count(questions), rv = count(reviews, (r) => r.isPublished !== false);
      res.json({
        subjects: subjects
          .map((s) => ({
            id: String(s._id),
            name: s.name,
            level: s.level,
            duration: s.duration,
            source: s.source || "school",
            course: s.courseId ? { id: String(s.courseId._id), name: s.courseId.name } : null,
            topics: t.get(String(s._id)) || 0,
            questions: q.get(String(s._id)) || 0,
            publishedReviews: rv.get(String(s._id)) || 0,
          }))
          .sort((a, b) => a.level - b.level || a.name.localeCompare(b.name)),
      });
    } catch (error) {
      console.error("Admin content error:", error);
      res.status(500).json({ message: "Couldn't load subjects" });
    }
  });

  router.get("/subjects/:id/topics", async (req, res) => {
    try {
      if (!isObjectId(req.params.id)) return res.status(400).json({ message: "Invalid subject" });
      const subjectId = req.params.id;
      const [topics, questions, reviews, results] = await Promise.all([
        Topic.find({ subjectId }).select("name createdAt").lean(),
        Question.find({ subjectId }).select("topicId").lean(),
        QuickReview.find({ subjectId }).select("topicId isPublished").lean(),
        TestResult.find({ subjectId, topicId: { $ne: null } }).select("topicId score total").sort({ createdAt: -1 }).limit(MAX_RESULTS).lean(),
      ]);
      const qCount = new Map();
      for (const q of questions) qCount.set(String(q.topicId), (qCount.get(String(q.topicId)) || 0) + 1);
      const review = new Map(reviews.map((r) => [String(r.topicId), { id: String(r._id), published: r.isPublished !== false }]));
      const scores = new Map();
      for (const r of results) {
        const k = String(r.topicId);
        const s = scores.get(k) || { n: 0, sum: 0 };
        s.n += 1;
        s.sum += pct(r.score, r.total);
        scores.set(k, s);
      }
      res.json({
        topics: topics
          .map((tp) => {
            const s = scores.get(String(tp._id));
            const rv = review.get(String(tp._id));
            return {
              id: String(tp._id),
              name: tp.name,
              questions: qCount.get(String(tp._id)) || 0,
              review: rv ? (rv.published ? "published" : "draft") : "missing",
              reviewId: rv?.id || null,
              tests: s?.n || 0,
              averageScore: s ? Math.round((s.sum / s.n) * 100) : null,
            };
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
      });
    } catch (error) {
      console.error("Admin topics error:", error);
      res.status(500).json({ message: "Couldn't load topics" });
    }
  });

  // ---------- Per-question stats for the Questions page ----------
  router.get("/question-stats", async (req, res) => {
    try {
      const { subjectId, topicId } = req.query;
      if (!isObjectId(subjectId)) return res.status(400).json({ message: "Choose a subject" });
      const results = await TestResult.find({ subjectId, "answers.0": { $exists: true }, createdAt: { $gte: new Date(now().getTime() - 365 * DAY) } })
        .select("+answers score total mode")
        .sort({ createdAt: -1 })
        .limit(MAX_ANSWER_RESULTS)
        .lean();
      let rows = computeInsights(results, { minAttempts: 1 });
      if (isObjectId(topicId)) {
        const ids = new Set((await Question.find({ topicId }).select("_id").lean()).map((q) => String(q._id)));
        rows = rows.filter((r) => ids.has(r.questionId));
      }
      const stats = {};
      for (const r of rows) stats[r.questionId] = { attempts: r.attempts, correctRate: r.correctRate, commonWrong: r.commonWrong, flags: r.flags };
      res.json({ stats });
    } catch (error) {
      console.error("Question stats error:", error);
      res.status(500).json({ message: "Couldn't load question stats" });
    }
  });

  return router;
}

function createDefaultAdminRouter({ forgetSession } = {}) {
  return createAdminRouter({
    User: require("../models/User"),
    TestResult: require("../models/TestResult"),
    Subject: require("../models/Subject"),
    Topic: require("../models/Topic"),
    Question: require("../models/Question"),
    QuestionReport: require("../models/QuestionReport"),
    SubjectRequest: require("../models/SubjectRequest"),
    QuickReview: require("../models/QuickReview"),
    UserActivityDay: require("../models/UserActivityDay"),
    UserLogin: require("../models/UserLogin"),
    CheckInEmail: require("../models/CheckInEmail"),
    sendEmail: require("../utils/emailClient").sendEmail,
    forgetSession,
  });
}

module.exports = { createAdminRouter, createDefaultAdminRouter, AREA_LABEL };
