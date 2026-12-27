const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const sp = require("../utils/studyPlan");
const { createStudyPlanRouter } = require("../routes/studyPlanRoutes");
const { planMessage } = require("../utils/pushReminders");
const { renderPlanEmail, emailOffToken } = require("../utils/planEmails");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";

const oid = (n) => String(n).padStart(24, "0");
// JSON round trip: ObjectIds become their hex strings, as they print from Mongo.
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

// ---------- plan building ----------

function topics(n, subjectId = "s1", prefix = "Topic", offset = 0) {
  return Array.from({ length: n }, (_, i) => ({ _id: oid(100 + offset + i), name: `${prefix} ${i + 1}`, subjectId }));
}
const NAMES = new Map([["s1", "Obstetrics"], ["s2", "Gynaecology"], [oid(1), "Obstetrics"], [oid(2), "Gynaecology"]]);
function statsFor(list, results = [], { reviews = [] } = {}) {
  return sp.topicStats({
    topics: list,
    questionCounts: new Map(list.map((t) => [t._id, 20])),
    reviewTopicIds: reviews,
    results,
    subjectNames: NAMES,
  });
}
const exam = (date, extra = {}) => ({ _id: "e1", name: "O&G", date, minutesPerDay: 45, subjectIds: ["s1"], ...extra });

test("days are Lagos days and count correctly", () => {
  assert.equal(sp.lagosDay(new Date("2026-12-20T23:30:00Z")), "2026-12-21");
  assert.equal(sp.daysBetween("2026-12-20", "2027-01-03"), 14);
  assert.equal(sp.addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(sp.validDay("2026-02-30"), false);
  assert.equal(sp.validDay("2026-12-20"), true);
  assert.equal(sp.dayRange("2026-12-20").start.toISOString(), "2026-12-19T23:00:00.000Z");
});

test("the plan works towards the nearest exam after today", () => {
  const exams = [{ name: "A", date: "2027-02-01" }, { name: "B", date: "2027-01-05" }, { name: "Old", date: "2026-12-01" }, { name: "Today", date: "2026-12-20" }];
  assert.equal(sp.activeExam(exams, "2026-12-20").name, "B");
  assert.equal(sp.activeExam([{ name: "Old", date: "2026-12-01" }], "2026-12-20"), null);
});

test("topics with too few questions are left out, and only topic tests count as practice", () => {
  const list = topics(3);
  const stats = sp.topicStats({
    topics: list,
    questionCounts: new Map([[list[0]._id, 20], [list[1]._id, 2], [list[2]._id, 20]]),
    reviewTopicIds: [],
    results: [
      { topicId: list[0]._id, score: 4, total: 10, mode: "topic", createdAt: "2026-12-10" },
      { topicId: list[0]._id, score: 9, total: 10, mode: "topic", createdAt: "2026-12-15" },
      { topicId: list[2]._id, score: 1, total: 10, mode: "mistakes", createdAt: "2026-12-15" },
    ],
    subjectNames: new Map([["s1", "Obstetrics"]]),
  });
  assert.equal(stats.length, 2);
  assert.deepEqual([stats[0].attempts, stats[0].lastPct, stats[0].bestPct], [2, 90, 90]);
  assert.equal(stats[1].attempts, 0);
});

test("every topic is planned before the last three days, within the minutes chosen", () => {
  const list = topics(22);
  const stats = statsFor(list);
  const e = exam("2027-01-03", { minutesPerDay: 120 }); // 14 days: 11 study days for 22 topics → 2 a day
  const seen = new Set();
  let day = "2026-12-20";
  let practised = [];
  while (sp.daysBetween(day, e.date) > sp.REVISION_DAYS) {
    const tasks = sp.planForDay({ exam: e, today: day, stats: statsFor(list, practised) });
    const fresh = tasks.filter((t) => t.type === "mcq" && t.detail.includes("new topic") && !seen.has(t.topicId));
    assert.ok(fresh.length >= 2, `${day} has ${fresh.length} new topics`);
    for (const t of fresh.slice(0, 2)) {
      seen.add(t.topicId);
      practised = [...practised, { topicId: t.topicId, score: 8, total: 10, mode: "topic", createdAt: `${day}T10:00:00Z` }];
    }
    assert.ok(tasks.reduce((n, t) => n + t.minutes, 0) <= 123);
    day = sp.addDays(day, 1);
  }
  assert.equal(seen.size, 22);
});

test("a short budget still gets one task, and weak topics come weakest first", () => {
  const list = topics(4);
  const results = [
    { topicId: list[0]._id, score: 6, total: 10, mode: "topic", createdAt: "2026-12-18" },
    { topicId: list[1]._id, score: 3, total: 10, mode: "topic", createdAt: "2026-12-18" },
    { topicId: list[2]._id, score: 9, total: 10, mode: "topic", createdAt: "2026-12-18" },
    { topicId: list[3]._id, score: 8, total: 10, mode: "topic", createdAt: "2026-12-18" },
  ];
  const short = sp.planForDay({ exam: exam("2027-01-20", { minutesPerDay: 15 }), today: "2026-12-20", stats: statsFor(list, results) });
  assert.equal(short.length, 1);
  assert.equal(short[0].topicId, list[1]._id);
  const long = sp.planForDay({ exam: exam("2027-01-20", { minutesPerDay: 60 }), today: "2026-12-20", stats: statsFor(list, results), hasMistakes: true });
  assert.deepEqual(long.slice(0, 2).map((t) => t.topicId), [list[1]._id, list[0]._id]);
  assert.ok(long.some((t) => t.type === "mistakes"));
});

test("new topics get their quick review first, and topics the student added come first", () => {
  const list = topics(6);
  const stats = statsFor(list, [], { reviews: [list[0]._id] });
  const tasks = sp.planForDay({ exam: exam("2027-01-20"), today: "2026-12-20", stats, pinned: [list[5]._id] });
  assert.equal(tasks[0].topicId, list[5]._id);
  assert.match(tasks[0].detail, /you added this/);
  const review = tasks.findIndex((t) => t.type === "review");
  assert.equal(tasks[review].topicId, list[0]._id);
  assert.equal(tasks[review + 1].key, `mcq:${list[0]._id}`);
});

test("the last three days are a timed mixed test plus weak topics, and the exam day is empty", () => {
  const list = topics(5);
  const results = list.map((t, i) => ({ topicId: t._id, score: i, total: 10, mode: "topic", createdAt: "2026-12-18" }));
  const tasks = sp.planForDay({ exam: exam("2026-12-22"), today: "2026-12-20", stats: statsFor(list, results), subjectNames: new Map([["s1", "Obstetrics"]]) });
  assert.equal(tasks[0].type, "mock");
  assert.equal(tasks[0].link, "/test/subject/s1?mode=random&limit=20");
  assert.equal(tasks[1].topicId, list[0]._id);
  assert.deepEqual(sp.planForDay({ exam: exam("2026-12-20"), today: "2026-12-20", stats: statsFor(list) }), []);
});

const essayList = (n, read = 0) => Array.from({ length: n }, (_, i) => ({ id: oid(900 + i), topic: `Essay topic ${i + 1}`, title: "O&G · Part II 2024 · Question 1", read: i < read }));
const essaysOf = (tasks) => tasks.filter((t) => t.type === "essay");

test("essays: one a day, topics can't push it out, and it sits among the other tasks", () => {
  const stats = statsFor(topics(60), [], { reviews: topics(60).map((t) => t._id) });
  const essays = essayList(5, 2);
  for (const today of ["2026-12-20", "2026-12-21"]) {
    const tasks = sp.planForDay({ exam: exam("2027-01-09", { minutesPerDay: 60 }), today, stats, essays });
    assert.deepEqual(essaysOf(tasks).map((t) => t.link), [`/essays/q/${oid(902)}`]); // the first one not read yet
    const at = tasks.findIndex((t) => t.type === "essay");
    assert.ok(at > 0 && at < tasks.length - 1);
    assert.notEqual(tasks[at - 1].type, "review"); // a quick review stays next to its MCQs
    assert.ok(tasks.reduce((n, t) => n + t.minutes, 0) <= 63 && tasks.length <= 6);
  }
  const count = (minutesPerDay, today) => essaysOf(sp.planForDay({ exam: exam("2027-01-09", { minutesPerDay }), today, stats, essays })).length;
  assert.deepEqual([count(15, "2026-12-20"), count(15, "2026-12-21"), count(30, "2026-12-21"), count(90, "2026-12-21")], [1, 0, 1, 2]);
  assert.equal(sp.planForDay({ exam: exam("2027-01-09", { minutesPerDay: 15 }), today: "2026-12-20", stats, essays }).length, 1);
});

test("essays: none picked means none, last days keep them, and read ones come round again", () => {
  const stats = statsFor(topics(10));
  const count = (essays, today = "2026-12-20", extra = {}) => essaysOf(sp.planForDay({ exam: exam("2027-01-09", { minutesPerDay: 60, ...extra }), today, stats, essays })).length;
  assert.equal(count([]), 0);
  assert.equal(count(essayList(5), "2027-01-08"), 1);
  assert.equal(count(essayList(5, 5)), 1);
  assert.equal(count(essayList(5, 5), "2026-12-20", { minutesPerDay: 120 }), 2);
});

test("essays: papers are shuffled together, in the same order every day", () => {
  const list = essayList(40);
  const a = sp.shuffleEssays(list, "e1").map((q) => q.id);
  assert.deepEqual(a, sp.shuffleEssays([...list].reverse(), "e1").map((q) => q.id));
  assert.notDeepEqual(a, list.map((q) => q.id));
  assert.notDeepEqual(a, sp.shuffleEssays(list, "e2").map((q) => q.id));
  assert.ok(a.slice(0, 10).some((id) => list.findIndex((q) => q.id === id) >= 20)); // really mixed
});

test("essays: papers are matched to subjects however they are named", () => {
  for (const [a, b] of [["OBGYN", "O&G"], ["PQ - OBGYN", "Obstetrics & Gynaecology"], ["Picture Test OBGYN", "Obstetrics and Gynecology"], ["PAEDS", "Paediatrics"], ["PQ -  PAEDS", "Pediatrics"], ["Anatomy", "Gross Anatomy"], ["PHYSIO", "Physiology"], ["Gynaecology", "O & G"]]) assert.ok(sp.sameSubject(a, b), `${a} = ${b}`);
  for (const [a, b] of [["PQ - OBGYN", "Paediatrics"], ["PQ - PAEDS", "PQ - Surgery"], ["Picture Test OBGYN", "Pharmacology test"], ["Orthopaedics", "Paediatrics"], ["Pathology", "Physiology"]]) assert.ok(!sp.sameSubject(a, b), `${a} is not ${b}`);
});

test("routes: pick essay papers, add one by hand, it ticks itself when read", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const read = [];
  const groups = ["500|O&G|End of posting", "500|O&G|MB"].map((key) => ({ key }));
  const { app } = setup({ essays: essayList(4), read, groups });
  const body = { name: "O&G", date: "2027-01-10", subjectIds: [oid(1)], minutesPerDay: 60 };
  await call(app, "POST", "/api/study-plan/exams", "u1", { ...body, essays: [] });
  assert.deepEqual((await call(app, "GET", "/api/study-plan/subjects", "u1")).body.essays, groups);
  const page = (await call(app, "GET", "/api/study-plan", "u1")).body;
  assert.deepEqual(page.exam.essays, []);
  assert.equal(essaysOf(page.tasks).length, 0);
  assert.equal(page.canAddEssay, false);
  assert.equal((await call(app, "POST", "/api/study-plan/today/essay", "u1")).status, 404);

  await call(app, "PUT", `/api/study-plan/exams/${page.exam.id}`, "u1", { ...body, essays: ["500|O&G|MB", "500|O&G|MB", "400|Not mine|x"] });
  const now = (await call(app, "GET", "/api/study-plan", "u1")).body; // today is rebuilt with an essay in it
  assert.deepEqual(now.exam.essays, ["500|O&G|MB"]);
  assert.deepEqual(essaysOf(now.tasks).map((t) => t.key), [`essay:${oid(900)}`]);
  const added = await call(app, "POST", "/api/study-plan/today/essay", "u1");
  assert.equal(essaysOf(added.body.tasks).length, 2);
  read.push(oid(901));
  const after = (await call(app, "GET", "/api/study-plan", "u1")).body;
  assert.equal(after.tasks.find((t) => t.key === `essay:${oid(901)}`).doneByTest, true);
  // Changing the time rebuilds today but keeps the one they added.
  await call(app, "PUT", `/api/study-plan/exams/${page.exam.id}`, "u1", { ...body, minutesPerDay: 45 });
  const rebuilt = (await call(app, "GET", "/api/study-plan", "u1")).body;
  assert.deepEqual(rebuilt.exam.essays, ["500|O&G|MB"]);
  assert.ok(rebuilt.tasks.some((t) => t.key === `essay:${oid(901)}`));
});

test("tests tick their tasks", () => {
  const tasks = [
    { key: "mcq:t1", type: "mcq", topicId: "t1", auto: true },
    { key: "mock:s1", type: "mock", subjectId: "s1", auto: true },
    { key: "mistakes", type: "mistakes", auto: true },
    { key: "review:t1", type: "review", topicId: "t1", auto: false },
  ];
  const done = sp.autoDone(tasks, [{ topicId: "t1", subjectId: "s1", mode: "topic" }, { subjectId: "s1", mode: "random" }]);
  assert.deepEqual([...done].sort(), ["mcq:t1", "mock:s1"]);
  assert.deepEqual([...sp.autoDone(tasks, [{ mode: "mistakes", subjectId: "s1" }])], ["mistakes"]);
});

test("the week strip spreads the remaining new topics", () => {
  const stats = statsFor(topics(10));
  const days = sp.forecast({ exam: exam("2026-12-28"), today: "2026-12-20", stats, days: 8 }); // 8 days left: 5 study days, 2 a day
  assert.deepEqual(days.map((d) => d.kind), ["study", "study", "study", "study", "revision", "revision", "revision", "exam"]);
  assert.deepEqual(days[0].topics, ["Topic 3", "Topic 4"]);
  assert.deepEqual(days[3].topics, ["Topic 9", "Topic 10"]);
});

test("the reminder speaks about the plan", () => {
  assert.deepEqual(planMessage({ examName: "O&G", daysLeft: 14, total: 3, left: 3, next: "Placenta praevia" }), {
    title: "Today's plan: 3 tasks", body: "14 days to O&G. Next: Placenta praevia.", url: "/study-plan", tag: "bambo-daily",
  });
  assert.match(planMessage({ examName: "O&G", daysLeft: 1, total: 3, left: 1, next: "" }).title, /1 of 3 tasks left/);
});

// ---------- routes ----------

const clock = { t: Date.parse("2026-12-20T09:00:00Z") };
const get = (doc, path) => path.split(".").reduce((v, k) => (v == null ? v : Array.isArray(v) ? v.map((x) => x?.[k]) : v[k]), doc);
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    const have = get(doc, key);
    if (Array.isArray(have)) {
      const list = have.map((x) => String(x ?? null));
      if (want && typeof want === "object" && "$in" in want) return want.$in.map(String).some((w) => list.includes(w));
      return list.includes(String(want));
    }
    if (want && typeof want === "object" && !Array.isArray(want)) {
      if ("$gte" in want && !(have >= want.$gte)) return false;
      if ("$lt" in want && !(have < want.$lt)) return false;
      if ("$in" in want && !want.$in.map(String).includes(String(have))) return false;
      if ("$ne" in want && String(have ?? null) === String(want.$ne ?? null)) return false;
      return true;
    }
    if (want === null) return have == null;
    return String(have) === String(want);
  });
}
function collection(docs = [], unique = null) {
  let next = 5000;
  const chain = (value) => {
    const p = Promise.resolve(value);
    for (const m of ["select", "lean", "sort", "limit"]) p[m] = () => chain(value);
    return p;
  };
  const apply = (doc, change) => {
    Object.assign(doc, clone(change.$set || {}));
    for (const [k, v] of Object.entries(change.$addToSet || {})) { doc[k] = doc[k] || []; if (!doc[k].includes(v)) doc[k].push(v); }
    for (const [k, v] of Object.entries(change.$pull || {})) doc[k] = (doc[k] || []).filter((x) => x !== v);
    for (const [k, v] of Object.entries(change.$push || {})) { doc[k] = doc[k] || []; doc[k].push(...clone(v.$each || [v])); }
  };
  return {
    docs,
    findById: (id) => chain(clone(docs.find((d) => String(d._id) === String(id)) || null)),
    findOne: (f) => chain(clone(docs.find((d) => matches(d, f)) || null)),
    find: (f) => chain(clone(docs.filter((d) => matches(d, f)))),
    async create(doc) {
      const saved = { _id: oid(next++), completedAt: null, carriedAt: null, done: [], autoDone: [], ...clone(doc) };
      if (unique && docs.some((d) => unique.every((k) => String(d[k]) === String(saved[k])))) throw Object.assign(new Error("dup"), { code: 11000 });
      docs.push(saved);
      return clone(saved);
    },
    async findOneAndUpdate(f, change) { const d = docs.find((x) => matches(x, f)); if (!d) return null; apply(d, change); return clone(d); },
    async updateOne(f, change) { const d = docs.find((x) => matches(x, f)); if (d) apply(d, change); return { modifiedCount: d ? 1 : 0 }; },
    async countDocuments(f) { return docs.filter((d) => matches(d, f)).length; },
    async deleteOne(f) { const i = docs.findIndex((d) => matches(d, f)); if (i >= 0) docs.splice(i, 1); },
  };
}

function setup(opts = {}) {
  const list = [...topics(6, oid(1), "Obs"), ...topics(2, oid(2), "Gyn", 50)];
  const subjects = [
    { id: oid(1), name: "Obstetrics", level: 500, topics: 6 },
    { id: oid(2), name: "Gynaecology", level: 500, topics: 2 },
  ];
  const results = []; // { userId, topicId, subjectId, mode, score, total, createdAt }
  const Plans = collection([], ["userId"]);
  const Days = collection([], ["userId", "day"]);
  const Users = collection([{ _id: "u1", courseId: oid(70), level: 500, email: "ada@example.com", fullName: "Ada Obi" }, { _id: "u2", courseId: oid(70), level: 500, email: "tunde@example.com", fullName: "Tunde" }, { _id: "u3", courseId: oid(70), level: 400, email: "low@example.com", fullName: "Kemi" }]);
  const loads = [];
  const mails = [];
  const notified = [];
  const Events = collection([]);
  const classSubjectIds = { [oid(1)]: [500], [oid(2)]: [500], [oid(3)]: [400] };
  const router = createStudyPlanRouter({
    Events,
    adminAuth: (req, res, next) => (req.get("x-admin") === "yes" ? next() : res.status(401).json({ message: "admin only" })),
    classSubjects: async (courseId, levels) => (courseId === oid(70) ? Object.entries(classSubjectIds).filter(([, l]) => levels.includes(l[0])).map(([id]) => id) : []),
    courseExists: async (id) => id === oid(70),
    notify: async (event) => { notified.push(event.title); return { students: 1 }; },
    runLater: (fn) => fn(),
    Plans, Days, Users,
    authenticate: (req, res, next) => { req.userId = req.get("x-user"); next(); },
    load: async (user, ex) => {
      loads.push(ex.name);
      const mine = results.filter((r) => r.userId === String(user._id));
      const subs = (ex.subjectIds || []).map(String);
      const t = list.filter((x) => subs.includes(x.subjectId));
      return {
        stats: statsFor(t, mine),
        subjectNames: NAMES,
        hasMistakes: mine.some((r) => r.score < r.total),
        essays: (ex.essays && !ex.essays.length ? [] : opts.essays || []).map((q) => ({ ...q, read: (opts.read || []).includes(q.id) })),
      };
    },
    resultsBetween: async (userId, start, end) => results.filter((r) => r.userId === String(userId) && new Date(r.createdAt) >= start && new Date(r.createdAt) < end),
    essaysRead: async (userId, ids) => ids.filter((id) => (opts.read || []).includes(id)),
    subjectsFor: async () => subjects,
    essayGroupsFor: async () => opts.groups || [],
    sendEmail: async (mail) => { mails.push(mail); },
    env: { PUSH_CRON_SECRET: "a-very-long-cron-secret" },
    now: () => new Date(clock.t),
  });
  const app = express();
  app.use(express.json());
  app.use("/api/study-plan", router);
  return { app, Plans, Days, Users, Events, results, list, loads, router, mails, notified };
}

async function call(app, method, path, user, body) {
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { "content-type": "application/json", ...(user === "admin" ? { "x-admin": "yes" } : user ? { "x-user": user } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

test("routes: no plan yet, then an exam, today's tasks and a tick", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, Days } = setup();
  const empty = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(empty.status, 200);
  assert.equal(empty.body.exam, null);
  assert.deepEqual(empty.body.tasks, []);

  const bad = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2026-12-01", subjectIds: [oid(1)] });
  assert.equal(bad.status, 400);
  const notMine = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(9)] });
  assert.equal(notMine.status, 400);

  const made = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1)], minutesPerDay: 30 });
  assert.equal(made.status, 201);
  assert.equal(made.body.exam.daysLeft, 14);

  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(page.body.exam.name, "O&G");
  assert.ok(page.body.tasks.length >= 1);
  assert.equal(page.body.week.length, 7);
  assert.equal(page.body.week[1].kind, "today");
  assert.equal(page.body.coverage.total, 6);
  assert.equal(Days.docs.length, 1);

  const brief = await call(app, "GET", "/api/study-plan?brief=1", "u1");
  assert.equal(brief.body.week, undefined);
  assert.deepEqual(brief.body.tasks.map((t) => t.key), page.body.tasks.map((t) => t.key));

  // Someone else's plan is untouched.
  assert.equal((await call(app, "GET", "/api/study-plan", "u2")).body.exam, null);

  const key = page.body.tasks[0].key;
  const ticked = await call(app, "PUT", `/api/study-plan/today/${encodeURIComponent(key)}`, "u1", { done: true });
  assert.equal(ticked.status, 200);
  assert.equal(ticked.body.progress.done, 1);
  const unticked = await call(app, "PUT", `/api/study-plan/today/${encodeURIComponent(key)}`, "u1", { done: false });
  assert.equal(unticked.body.progress.done, 0);
  assert.equal((await call(app, "PUT", "/api/study-plan/today/nope", "u1", { done: true })).status, 404);
});

test("routes: a finished test ticks its task, and the day is complete when all are done", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, Days, results } = setup();
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1)], minutesPerDay: 15 });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(page.body.tasks.length, 1);
  const task = page.body.tasks[0];
  results.push({ userId: "u1", topicId: task.topicId, subjectId: oid(1), mode: "topic", score: 8, total: 10, createdAt: "2026-12-20T10:00:00Z" });
  clock.t = Date.parse("2026-12-20T10:30:00Z");
  const after = await call(app, "GET", "/api/study-plan?brief=1", "u1");
  assert.equal(after.body.tasks[0].done, true);
  assert.equal(after.body.tasks[0].doneByTest, true);
  assert.ok(Days.docs[0].completedAt);
  const month = await call(app, "GET", "/api/study-plan/month?month=2026-12", "u1");
  assert.equal(month.body.days.find((d) => d.day === "2026-12-20").status, "done");
  assert.equal(month.body.days.length, 31);
});

test("routes: the plan stays the same all day, and changes when the exam does", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, loads } = setup();
  const made = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1)], minutesPerDay: 30 });
  const first = await call(app, "GET", "/api/study-plan?brief=1", "u1");
  const again = await call(app, "GET", "/api/study-plan?brief=1", "u1");
  assert.deepEqual(again.body.tasks.map((t) => t.key), first.body.tasks.map((t) => t.key));
  assert.equal(loads.length, 1);
  await call(app, "PUT", `/api/study-plan/exams/${made.body.exam.id}`, "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1), oid(2)], minutesPerDay: 90 });
  const changed = await call(app, "GET", "/api/study-plan?brief=1", "u1");
  assert.ok(changed.body.tasks.length > first.body.tasks.length);
  assert.equal(loads.length, 2);
});

test("routes: missed a day, move its tasks to today once", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app } = setup();
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-10", subjectIds: [oid(1), oid(2)], minutesPerDay: 15 });
  const sunday = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(sunday.body.catchUp, null);
  clock.t = Date.parse("2026-12-21T09:00:00Z");
  const monday = await call(app, "GET", "/api/study-plan", "u1");
  assert.deepEqual(monday.body.catchUp, { day: "2026-12-20", weekday: "Sun", count: sunday.body.tasks.length });
  assert.equal(monday.body.week[0].done, 0);
  const moved = await call(app, "POST", "/api/study-plan/catch-up", "u1");
  assert.equal(moved.status, 200);
  assert.equal(moved.body.moved, sunday.body.tasks.filter((t) => !monday.body.tasks.some((x) => x.key === t.key)).length);
  assert.ok(moved.body.tasks.some((t) => t.carried === "2026-12-20") || moved.body.moved === 0);
  assert.equal((await call(app, "POST", "/api/study-plan/catch-up", "u1")).status, 409);
  const later = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(later.body.catchUp, null);
  const month = await call(app, "GET", "/api/study-plan/month?month=2026-12", "u1");
  assert.equal(month.body.days.find((d) => d.day === "2026-12-20").status, "missed");
});

test("routes: add a topic to the plan, then remove it", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, list } = setup();
  assert.equal((await call(app, "POST", "/api/study-plan/pinned", "u1", { topicId: list[4]._id })).status, 404);
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1)], minutesPerDay: 15 });
  assert.equal((await call(app, "POST", "/api/study-plan/pinned", "u1", { topicId: list[4]._id })).status, 200);
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(page.body.tasks[0].topicId, list[4]._id);
  assert.deepEqual(page.body.pinned.map((p) => p.topicId), [list[4]._id]);
  await call(app, "DELETE", `/api/study-plan/pinned/${list[4]._id}`, "u1");
  const after = await call(app, "GET", "/api/study-plan", "u1");
  assert.deepEqual(after.body.pinned, []);
});

test("routes: on exam day the plan moves to the next exam; deleting an exam clears today's plan", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, Days } = setup();
  const a = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "Obs", date: "2026-12-20", subjectIds: [oid(1)] });
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "Gyn", date: "2027-01-15", subjectIds: [oid(2)] });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(page.body.examToday.name, "Obs");
  assert.equal(page.body.exam.name, "Gyn");
  assert.equal(page.body.exams.length, 2);
  assert.equal(page.body.exams[0].id, a.body.exam.id);
  await call(app, "DELETE", `/api/study-plan/exams/${page.body.exam.id}`, "u1");
  assert.equal(Days.docs.length, 0);
  assert.equal((await call(app, "DELETE", `/api/study-plan/exams/${page.body.exam.id}`, "u1")).status, 404);
});

test("routes: the 7pm reminder reads today's plan", async () => {
  clock.t = Date.parse("2026-12-20T18:00:00Z");
  const { app, router } = setup();
  assert.equal(await router.reminderFor("u1", new Date(clock.t)), null);
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-03", subjectIds: [oid(1)], minutesPerDay: 30 });
  const r = await router.reminderFor("u1", new Date(clock.t));
  assert.equal(r.examName, "O&G");
  assert.equal(r.daysLeft, 14);
  assert.equal(r.left, r.total);
  assert.ok(r.next);
});

test("routes: never answer 403", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app } = setup();
  const statuses = [
    (await call(app, "PUT", "/api/study-plan/exams/bad", "u1", {})).status,
    (await call(app, "PUT", `/api/study-plan/exams/${oid(77)}`, "u1", {})).status,
    (await call(app, "POST", "/api/study-plan/catch-up", "u1")).status,
    (await call(app, "GET", "/api/study-plan/month?month=nope", "u1")).status,
  ];
  assert.ok(statuses.every((s) => s !== 403), statuses.join(","));
});

test("new topics follow the course order, one subject at a time in turn", () => {
  const list = [...topics(3, "s2", "Gyn", 0), ...topics(3, "s1", "Obs", 10)];
  const order = sp.courseOrder(statsFor(list), ["s1", "s2"]).map((t) => t.name);
  assert.deepEqual(order, ["Obs 1", "Gyn 1", "Obs 2", "Gyn 2", "Obs 3", "Gyn 3"]);
  const weak = list.map((t, i) => ({ topicId: t._id, score: i, total: 10, mode: "topic", createdAt: "2026-12-18" }));
  const tasks = sp.planForDay({ exam: exam("2027-01-20", { minutesPerDay: 60, subjectIds: ["s1", "s2"] }), today: "2026-12-20", stats: statsFor(list, weak), hasMistakes: true });
  assert.equal(tasks[2].type, "mistakes"); // two weak topics, then the missed questions
});


// ---------- reminder emails ----------

test("plan emails: countdown and evening wording, safe names, a turn-off link", () => {
  const tomorrow = renderPlanEmail({ firstName: "Ada", examName: "O&G <final>", daysLeft: 1, countdown: true, left: [], total: 0, userId: "u1" });
  assert.equal(tomorrow.subject, "O&G <final> is tomorrow. Good luck!");
  assert.ok(tomorrow.html.includes("O&amp;G &lt;final&gt;"));
  assert.ok(!tomorrow.html.includes("<final>"));
  assert.match(tomorrow.offUrl, /\/email-preferences\?type=plan&token=/);
  const evening = renderPlanEmail({ firstName: "Ada", examName: "O&G", daysLeft: 12, countdown: false, left: [{ title: "Placenta praevia", detail: "10 MCQs", link: "/test/topic/t1" }], total: 3, userId: "u1" });
  assert.equal(evening.subject, "Today's plan: 1 task left · 12 days to O&G");
  assert.ok(evening.html.includes("/test/topic/t1"));
  assert.match(evening.text, /Placenta praevia/);
});

async function withEmailEnv(fn) {
  const saved = { BREVO_API_KEY: process.env.BREVO_API_KEY, EMAIL_FROM_EMAIL: process.env.EMAIL_FROM_EMAIL };
  process.env.BREVO_API_KEY = "test"; process.env.EMAIL_FROM_EMAIL = "hello@example.com";
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("plan emails: one countdown email 7 days before, never twice", async () => {
  await withEmailEnv(async () => {
    clock.t = Date.parse("2026-12-20T18:00:00Z");
    const { app, router, mails } = setup();
    await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2026-12-27", subjectIds: [oid(1)], minutesPerDay: 30 });
    await call(app, "POST", "/api/study-plan/exams", "u2", { name: "Gyn", date: "2027-01-05", subjectIds: [oid(2)], minutesPerDay: 30 });
    const first = await router.runEmails({ limit: 10 });
    assert.equal(first.sent, 1);
    assert.equal(mails[0].to, "ada@example.com");
    assert.equal(mails[0].subject, "O&G is in 7 days");
    assert.match(mails[0].html, /Hi Ada/);
    const again = await router.runEmails({ limit: 10 });
    assert.equal(again.sent, 0);
    clock.t = Date.parse("2026-12-21T18:00:00Z"); // 6 days: nothing for countdown-only students
    assert.equal((await router.runEmails({ limit: 10 })).sent, 0);
  });
});

test("plan emails: 'every evening' sends while today's plan isn't finished; 'off' sends nothing", async () => {
  await withEmailEnv(async () => {
    clock.t = Date.parse("2026-12-20T18:00:00Z");
    const { app, router, mails, results } = setup();
    await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2027-01-10", subjectIds: [oid(1)], minutesPerDay: 15 });
    await call(app, "POST", "/api/study-plan/exams", "u2", { name: "Gyn", date: "2027-01-10", subjectIds: [oid(2)], minutesPerDay: 15 });
    assert.equal((await call(app, "PUT", "/api/study-plan/settings", "u1", { emails: "daily" })).status, 200);
    assert.equal((await call(app, "PUT", "/api/study-plan/settings", "u2", { emails: "off" })).status, 200);
    assert.equal((await call(app, "PUT", "/api/study-plan/settings", "u1", { emails: "hourly" })).status, 400);
    const r = await router.runEmails({ limit: 10 });
    assert.equal(r.sent, 1);
    assert.match(mails[0].subject, /^Today's plan: 1 task left · 21 days to O&G$/);
    // Next day they finish the plan before 7pm: no email.
    clock.t = Date.parse("2026-12-21T09:00:00Z");
    const page = await call(app, "GET", "/api/study-plan?brief=1", "u1");
    for (const t of page.body.tasks) results.push({ userId: "u1", topicId: t.topicId, subjectId: oid(1), mode: "topic", score: 9, total: 10, createdAt: "2026-12-21T10:00:00Z" });
    clock.t = Date.parse("2026-12-21T18:00:00Z");
    assert.equal((await router.runEmails({ limit: 10 })).sent, 0);
  });
});

test("plan emails: the daily cap and missing email settings", async () => {
  clock.t = Date.parse("2026-12-20T18:00:00Z");
  const { app, router } = setup();
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2026-12-27", subjectIds: [oid(1)] });
  await call(app, "POST", "/api/study-plan/exams", "u2", { name: "Gyn", date: "2026-12-27", subjectIds: [oid(2)] });
  const saved = process.env.BREVO_API_KEY; delete process.env.BREVO_API_KEY;
  assert.match((await router.runEmails()).note, /not configured/);
  if (saved !== undefined) process.env.BREVO_API_KEY = saved;
  await withEmailEnv(async () => {
    const r = await router.runEmails({ limit: 1 });
    assert.equal(r.sent, 1);
    assert.equal(r.capped, true);
  });
});

test("routes: the email link turns study plan emails off without logging in; the scheduler needs its secret", async () => {
  clock.t = Date.parse("2026-12-20T18:00:00Z");
  const { app, Plans } = setup();
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G", date: "2026-12-27", subjectIds: [oid(1)] });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.deepEqual(page.body.reminders, { emails: "countdown", email: "ada@example.com" });
  assert.equal((await call(app, "POST", "/api/study-plan/email-off", null, { token: "nope" })).status, 400);
  const off = await call(app, "POST", "/api/study-plan/email-off", null, { token: emailOffToken("u1") });
  assert.deepEqual(off.body, { ok: true, planEmails: false });
  assert.equal(Plans.docs[0].emails, "off");
  const on = await call(app, "POST", "/api/study-plan/email-off", null, { token: emailOffToken("u1"), on: true });
  assert.equal(on.body.planEmails, true);
  assert.equal((await call(app, "POST", "/api/study-plan/run-reminders", null)).status, 401);
});


// ---------- class events (admin) ----------

test("class events: admin sets an exam for a department and levels; only that class sees it", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, notified, Events } = setup();
  const body = { title: "O&G end of posting", kind: "exam", date: "2027-01-08", courseId: oid(70), levels: [500], subjectIds: [oid(1), oid(2)], note: "Part B in the skills lab", notify: true };
  assert.equal((await call(app, "POST", "/api/study-plan/admin/events", "u1", body)).status, 401);
  assert.equal((await call(app, "POST", "/api/study-plan/admin/events", "admin", { ...body, levels: [] })).status, 400);
  assert.equal((await call(app, "POST", "/api/study-plan/admin/events", "admin", { ...body, subjectIds: [oid(3)] })).status, 400);
  assert.equal((await call(app, "POST", "/api/study-plan/admin/events", "admin", { ...body, date: "2026-12-01" })).status, 400);
  assert.equal((await call(app, "POST", "/api/study-plan/admin/events", "admin", { ...body, endDate: "2027-01-01" })).status, 400);
  const made = await call(app, "POST", "/api/study-plan/admin/events", "admin", body);
  assert.equal(made.status, 201);
  assert.equal(made.body.notifying, true);
  assert.deepEqual(notified, ["O&G end of posting"]);
  assert.equal(Events.docs.length, 1);

  const ada = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(ada.body.events.length, 1);
  assert.deepEqual([ada.body.events[0].title, ada.body.events[0].daysLeft, ada.body.events[0].added], ["O&G end of posting", 19, false]);
  assert.equal((await call(app, "GET", "/api/study-plan?brief=1", "u1")).body.nextEvent.title, "O&G end of posting");
  assert.deepEqual((await call(app, "GET", "/api/study-plan", "u3")).body.events, []); // 400L
  const month = await call(app, "GET", "/api/study-plan/month?month=2027-01", "u1");
  assert.equal(month.body.events[0].date, "2027-01-08");
});

test("class events: a student adds the event to their plan once; date changes follow it", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app, Plans } = setup();
  const made = await call(app, "POST", "/api/study-plan/admin/events", "admin", { title: "O&G end of posting", kind: "exam", date: "2027-01-08", courseId: oid(70), levels: [500], subjectIds: [oid(1)] });
  const id = made.body.event.id;
  assert.equal((await call(app, "POST", "/api/study-plan/exams", "u3", { name: "O&G", date: "2027-01-08", subjectIds: [oid(1)], eventId: id })).status, 404);
  const add = await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G end of posting", date: "2027-01-08", subjectIds: [oid(1)], minutesPerDay: 60, eventId: id });
  assert.equal(add.status, 201);
  assert.equal(add.body.exam.eventId, id);
  assert.equal((await call(app, "POST", "/api/study-plan/exams", "u1", { name: "Again", date: "2027-01-08", subjectIds: [oid(1)], eventId: id })).status, 409);
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.equal(page.body.events[0].added, true);
  assert.equal((await call(app, "GET", "/api/study-plan?brief=1", "u1")).body.nextEvent, null);

  const list = await call(app, "GET", "/api/study-plan/admin/events", "admin");
  assert.equal(list.body.events[0].inPlans, 1);
  const moved = await call(app, "PUT", `/api/study-plan/admin/events/${id}`, "admin", { title: "O&G end of posting", kind: "exam", date: "2027-01-15", courseId: oid(70), levels: [500], subjectIds: [oid(1)] });
  assert.equal(moved.body.updatedPlans, 1);
  const exam = Plans.docs.find((p) => p.userId === "u1").exams[0];
  assert.deepEqual([exam.date, exam.minutesPerDay], ["2027-01-15", 60]);
  assert.equal((await call(app, "GET", "/api/study-plan", "u1")).body.exam.daysLeft, 26);

  assert.equal((await call(app, "DELETE", `/api/study-plan/admin/events/${id}`, "admin")).status, 200);
  assert.deepEqual((await call(app, "GET", "/api/study-plan/admin/events", "admin")).body.events, []);
  assert.equal((await call(app, "GET", "/api/study-plan", "u1")).body.exam.name, "O&G end of posting"); // the student keeps it
  assert.equal((await call(app, "DELETE", `/api/study-plan/admin/events/${id}`, "admin")).status, 404);
});

test("class events: an exam week shows on every day it runs, and past events leave the list", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app } = setup();
  await call(app, "POST", "/api/study-plan/admin/events", "admin", { title: "2nd MB", kind: "exam", date: "2026-12-21", endDate: "2026-12-24", courseId: oid(70), levels: [500] });
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "Mine", date: "2027-01-20", subjectIds: [oid(1)] });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  assert.deepEqual(page.body.week.map((w) => w.eventName), [null, null, "2nd MB", "2nd MB", "2nd MB", "2nd MB", null]);
  clock.t = Date.parse("2026-12-23T09:00:00Z");
  assert.equal((await call(app, "GET", "/api/study-plan", "u1")).body.events.length, 1); // still running
  clock.t = Date.parse("2026-12-26T09:00:00Z");
  assert.equal((await call(app, "GET", "/api/study-plan", "u1")).body.events.length, 0);
  assert.equal((await call(app, "GET", "/api/study-plan/admin/events?when=past", "admin")).body.events.length, 1);
});


test("calendar: the planner links to a signed .ics file that phones open in their calendar", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app } = setup();
  await call(app, "POST", "/api/study-plan/exams", "u1", { name: "O&G, Part II; final", date: "2027-01-08", subjectIds: [oid(1)] });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  const url = page.body.exam.calendarUrl;
  assert.match(url, /^\/api\/study-plan\/calendar\/[\w-]+\.[\w-]+\.[\w-]+\.ics$/);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(base + url); // no login
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/calendar/);
    const text = await res.text();
    assert.match(text, /DTSTART;VALUE=DATE:20270108\r\nDTEND;VALUE=DATE:20270109/);
    assert.match(text, /SUMMARY:O&G\\, Part II\\; final/);
    assert.match(text, /BEGIN:VALARM/);
    const bad = await fetch(base + "/api/study-plan/calendar/not-a-token.ics");
    assert.equal(bad.status, 404);
  } finally { server.close(); }
});

test("calendar: class events link to a calendar file too, covering every day of an exam week", async () => {
  clock.t = Date.parse("2026-12-20T09:00:00Z");
  const { app } = setup();
  await call(app, "POST", "/api/study-plan/admin/events", "admin", { title: "2nd MB", kind: "exam", date: "2027-01-11", endDate: "2027-01-15", courseId: oid(70), levels: [500] });
  const page = await call(app, "GET", "/api/study-plan", "u1");
  const server = app.listen(0);
  try {
    const text = await (await fetch(`http://127.0.0.1:${server.address().port}${page.body.events[0].calendarUrl}`)).text();
    assert.match(text, /DTSTART;VALUE=DATE:20270111\r\nDTEND;VALUE=DATE:20270116/);
    assert.match(text, /UID:bambo-event-/);
  } finally { server.close(); }
});

test("essays: sittings of one exam are one choice in the form", () => {
  const kinds = {
    "Mid posting": ["Mid-posting exam (March)", "Mid posting exam (Apr) Batch B"],
    "End of posting": ["End of Posting Examination, Paper II (January)", "End of posting exam (Aug) Batch A", "End of Course Assessment (March)"],
    MB: ["3rd MB;BS Professional Degree Examination (September)", "MB exam", "MB resit exam", "3rd Professional (MBBS) Resit Examination, Paper 2 (July)"],
    "In-course": ["In-course exam, Paper 2 (July)"],
    "Final test": ["Final test, Paper 1 (May) Batch C"],
  };
  for (const [kind, names] of Object.entries(kinds)) for (const name of [kind, ...names]) assert.equal(sp.examKind(name), kind, name);
  assert.deepEqual(sp.essayKeys(["500|Paediatrics|MB exam", "500|Paediatrics|MB resit exam", "500|Paediatrics|MB"]), ["500|Paediatrics|MB"]);
});
