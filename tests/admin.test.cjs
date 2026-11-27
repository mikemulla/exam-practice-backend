const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createAdminRouter } = require('../routes/adminRoutes');
const { createActivityHook, statusOf, deviceFrom, areaFrom, dayKey, lagosMidnight } = require('../utils/activity');
const { verifyUserToken, setUserActivityHook } = require('../middleware/authMiddleware');

process.env.JWT_SECRET = 'isolated-admin-secret';
const oid = n => String(n).padStart(24, '0');
const NOW = new Date('2026-11-27T10:00:00Z'); // 11:00 in Lagos
const min = m => new Date(NOW.getTime() - m * 60 * 1000);
const days = d => new Date(NOW.getTime() - d * 86400000);
const course = oid(1), S = oid(10), T1 = oid(20), T2 = oid(21), Q1 = oid(100), Q2 = oid(101);

// Small in-memory query engine, enough for the admin routes.
function get(d, k) { return k.split('.').reduce((o, p) => (o == null ? undefined : o[p]), d); }
function match(d, f) {
  return Object.entries(f || {}).every(([k, v]) => {
    if (k === '$or') return v.some(x => match(d, x));
    if (k === 'answers.0') return Array.isArray(d.answers) && d.answers.length > 0;
    const val = get(d, k);
    if (v instanceof RegExp) return v.test(String(val || ''));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('$in' in v) return v.$in.map(String).includes(String(val));
      if ('$gte' in v) return val != null && val >= v.$gte;
      if ('$exists' in v) return (val !== undefined) === v.$exists;
      if ('$ne' in v) return String(val) !== String(v.$ne);
      if ('$ne' in v) return String(val) !== String(v.$ne);
    }
    if (v === null) return val == null;
    return String(val) === String(v);
  });
}
function query(rows, { populate = {} } = {}) {
  let out = rows.map(r => ({ ...r })); let n = Infinity;
  const p = {
    select: () => p, lean: () => p,
    sort: spec => { const [[k, dir]] = Object.entries(spec); out.sort((a, b) => (a[k] > b[k] ? dir : a[k] < b[k] ? -dir : 0)); return p; },
    limit: x => { n = x; return p; },
    populate: field => { const lookup = populate[field]; if (lookup) out = out.map(r => ({ ...r, [field]: lookup(r[field]) })); return p; },
    then: (res, rej) => Promise.resolve(out.slice(0, n)).then(res, rej),
  };
  return p;
}
function model(rows, opts = {}) {
  return {
    rows,
    find: f => query(rows.filter(r => match(r, f)), opts),
    findOne: f => { const q = query(rows.filter(r => match(r, f)), opts); const then = q.then; q.then = (res, rej) => then.call(q, a => res(a[0] || null), rej); return q; },
    findById: id => { const q = query(rows.filter(r => String(r._id) === String(id)), opts); const then = q.then; q.then = (res, rej) => then.call(q, a => res(a[0] || null), rej); return q; },
    countDocuments: async f => rows.filter(r => match(r, f)).length,
    distinct: async (k, f) => [...new Set(rows.filter(r => match(r, f)).map(r => String(get(r, k))))],
    updateOne: async (f, c) => { const r = rows.find(x => match(x, f)); if (r) Object.assign(r, c.$set || {}); return { matchedCount: r ? 1 : 0 }; },
  };
}

async function fixture(t) {
  const courses = { [course]: { _id: course, name: 'Medicine' } };
  const users = [
    { _id: oid(1), fullName: 'Online Olu', email: 'olu@x.com', level: 200, courseId: course, createdAt: days(40), lastSeenAt: min(2), lastArea: 'test', lastDevice: 'phone', lastInstalled: true, weeklyDigest: true },
    { _id: oid(2), fullName: 'Today Tola', email: 'tola@x.com', level: 200, courseId: course, createdAt: days(40), lastSeenAt: min(90), lastArea: 'review', weeklyDigest: true },
    { _id: oid(3), fullName: 'Week Wale', email: 'wale@x.com', level: 300, courseId: course, createdAt: days(40), lastSeenAt: days(3) },
    { _id: oid(4), fullName: 'Idle Ife', email: 'ife@x.com', level: 300, courseId: course, createdAt: days(80), lastSeenAt: days(45), weeklyDigest: false },
    { _id: oid(5), fullName: 'Never Ngozi', email: 'ngozi@x.com', level: 200, courseId: course, createdAt: days(20), lastSeenAt: null },
  ];
  const answers = (n, right) => Array.from({ length: n }, (_, i) => ({ questionId: i % 2 ? Q2 : Q1, correctAnswer: 'a', selectedAnswer: i < right ? 'a' : 'b' }));
  const results = [
    { _id: oid(500), userId: oid(1), subjectId: S, topicId: T1, score: 6, total: 6, createdAt: min(30), mode: 'topic', answers: answers(6, 6) },
    { _id: oid(501), userId: oid(1), subjectId: S, topicId: T2, score: 3, total: 6, createdAt: days(2), mode: 'topic', answers: answers(6, 3) },
    { _id: oid(502), userId: oid(2), subjectId: S, topicId: T1, score: 5, total: 10, createdAt: days(5), mode: 'topic' },
    { _id: oid(503), userId: oid(3), subjectId: S, topicId: T1, score: 2, total: 4, createdAt: days(40), mode: 'topic' },
  ];
  const activity = [{ userId: oid(1), day: dayKey(NOW) }, { userId: oid(2), day: dayKey(NOW) }, { userId: oid(3), day: dayKey(days(3)) }];
  const logins = [{ userId: oid(1), at: days(1), device: 'phone' }, { userId: oid(1), at: days(10), device: 'computer' }, { userId: oid(2), at: days(60), device: 'phone' }];
  const forgotten = [];
  const User = model(users, { populate: { courseId: id => courses[id] || null } });
  const app = express(); app.use(express.json());
  app.use('/api/admin', createAdminRouter({
    User,
    TestResult: model(results, { populate: { topicId: id => ({ _id: id, name: id === T1 ? 'Glycolysis' : 'Vitamins' }) } }),
    Subject: model([{ _id: S, name: 'Biochemistry', level: 200, courseId: course, duration: 900 }], { populate: { courseId: id => ({ _id: id, name: 'Medicine' }) } }),
    Topic: { ...model([{ _id: T1, name: 'Glycolysis', subjectId: S }, { _id: T2, name: 'Vitamins', subjectId: S }]), distinct: async () => [T1, T2] },
    Question: model([{ _id: Q1, questionText: 'Q1?', topicId: T1, subjectId: S }, { _id: Q2, questionText: 'Q2?', topicId: T2, subjectId: S }], { populate: { topicId: id => ({ name: id === T1 ? 'Glycolysis' : 'Vitamins' }), subjectId: () => ({ name: 'Biochemistry' }) } }),
    QuestionReport: model([{ status: 'open' }, { status: 'open' }, { status: 'fixed' }]),
    SubjectRequest: model([{ status: 'pending' }]),
    QuickReview: { ...model([{ _id: oid(700), subjectId: S, topicId: T1, isPublished: true }]), distinct: async () => [T1] },
    UserActivityDay: model(activity),
    UserLogin: model(logins),
    forgetSession: id => forgotten.push(id),
    now: () => NOW,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const call = async (method, path, who = { adminId: 'a', role: 'admin' }) => {
    const res = await fetch(base + path, { method, headers: who ? { Authorization: 'Bearer ' + jwt.sign(who, process.env.JWT_SECRET) } : {} });
    return { status: res.status, body: await res.json() };
  };
  return { call, users, forgotten };
}

test('admin routes need an admin login', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('GET', '/analytics', null)).status, 401);
  assert.equal((await f.call('GET', '/analytics', { userId: oid(1), role: 'user' })).status, 403);
});

test('analytics counts students, activity, tests and things needing attention', async t => {
  const f = await fixture(t);
  const { status, body } = await f.call('GET', '/analytics?range=30');
  assert.equal(status, 200);
  const k = body.kpis;
  assert.equal(k.students, 5);
  assert.equal(k.onlineNow, 1);
  assert.equal(k.activeToday, 2);
  assert.equal(k.tests, 3); // the 40-day-old test is outside the range
  assert.equal(k.perfectScores, 1);
  assert.equal(k.averageScore, Math.round(((1 + 0.5 + 0.5) / 3) * 100));
  assert.equal(k.neverCameBack, 1);
  assert.equal(body.online[0].fullName, 'Online Olu');
  assert.equal(body.online[0].doing, 'Taking a test');
  assert.deepEqual(body.attention, { openReports: 2, pendingRequests: 1, topicsWithoutReview: 1, weeklyEmailSubscribers: 4 });
  assert.equal(body.daily.length, 30);
  assert.equal(body.daily.at(-1).active, 2);
  assert.equal(body.subjects[0].name, 'Biochemistry');
  assert.equal(body.subjects[0].tests, 3);
  assert.equal(body.heat.length, 7);
  assert.equal(body.scoreBuckets.reduce((a, b) => a + b, 0), 3);
});

test('analytics can be narrowed to one level', async t => {
  const f = await fixture(t);
  const { body } = await f.call('GET', `/analytics?range=7&level=300&courseId=${course}`);
  assert.equal(body.kpis.students, 2);
  assert.equal(body.kpis.onlineNow, 0);
  assert.equal(body.daily.length, 7);
});

test('students list shows status, counts per status and filters by status', async t => {
  const f = await fixture(t);
  const all = (await f.call('GET', '/students')).body;
  assert.deepEqual(all.counts, { all: 5, online: 1, today: 2, week: 3, inactive: 1, never: 1 });
  assert.deepEqual(all.students.map(s => s.status), ['online', 'today', 'week', 'inactive', 'never']);
  const olu = all.students[0];
  assert.equal(olu.doing, 'Taking a test');
  assert.equal(olu.tests, 2);
  assert.equal(olu.perfectScores, 1);
  assert.equal(olu.loginsLast30Days, 2);
  assert.equal(olu.installed, true);
  assert.equal(olu.course.name, 'Medicine');
  const never = (await f.call('GET', '/students?status=never')).body;
  assert.deepEqual(never.students.map(s => s.fullName), ['Never Ngozi']);
  const search = (await f.call('GET', '/students?q=tola')).body;
  assert.deepEqual(search.students.map(s => s.fullName), ['Today Tola']);
});

test('student detail and log out of all devices', async t => {
  const f = await fixture(t);
  const d = (await f.call('GET', `/students/${oid(1)}`)).body;
  assert.equal(d.status, 'online');
  assert.equal(d.activeDays.length, 35);
  assert.ok(d.activeDays.at(-1).active);
  assert.equal(d.recentLogins.length, 2);
  assert.equal(d.recentTests[0].topic, 'Glycolysis');
  const out = await f.call('POST', `/students/${oid(1)}/logout-all`);
  assert.equal(out.status, 200);
  assert.ok(f.users[0].sessionsRevokedAt instanceof Date);
  assert.deepEqual(f.forgotten, [oid(1)]);
  assert.equal((await f.call('GET', `/students/${oid(77)}`)).status, 404);
});

test('question stats give the right rate per question', async t => {
  const f = await fixture(t);
  const { body } = await f.call('GET', `/question-stats?subjectId=${S}&topicId=${T1}`);
  assert.deepEqual(Object.keys(body.stats), [Q1]);
  assert.equal(body.stats[Q1].attempts, 6);
  assert.equal(body.stats[Q1].correctRate, Math.round((5 / 6) * 100));
});

test('status rules', () => {
  assert.equal(statusOf({ lastSeenAt: min(4) }, NOW), 'online');
  assert.equal(statusOf({ lastSeenAt: min(50) }, NOW), 'today');
  assert.equal(statusOf({ lastSeenAt: lagosMidnight(NOW) }, NOW), 'today');
  assert.equal(statusOf({ lastSeenAt: days(6) }, NOW), 'week');
  assert.equal(statusOf({ lastSeenAt: days(20) }, NOW), 'month');
  assert.equal(statusOf({ lastSeenAt: days(31) }, NOW), 'inactive');
  assert.equal(statusOf({}, NOW, { hasTests: false }), 'never');
  assert.equal(lagosMidnight(NOW).toISOString(), '2026-11-26T23:00:00.000Z');
  assert.equal(deviceFrom('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), 'phone');
  assert.equal(deviceFrom('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'computer');
  assert.equal(areaFrom('/api/results/abc/tutor'), 'tutor');
  assert.equal(areaFrom('/api/tests/start'), 'test');
});

test('activity hook records last seen (throttled) and blocks revoked logins', async t => {
  let clock = NOW.getTime();
  const users = [{ _id: oid(1), courseId: course, level: 200, sessionsRevokedAt: null }];
  const User = model(users);
  const days = [];
  const UserActivityDay = { updateOne: async (f) => { days.push(f.day); return {}; } };
  const hook = createActivityHook({ User, UserActivityDay, now: () => new Date(clock) });
  setUserActivityHook(hook);
  t.after(() => setUserActivityHook(null));
  const app = express();
  app.get('/api/tests/x', verifyUserToken, (req, res) => res.json({ ok: true }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/api/tests/x`;
  const token = jwt.sign({ userId: oid(1), role: 'user', iat: Math.floor(clock / 1000) - 60 }, process.env.JWT_SECRET);
  const hit = () => fetch(url, { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'Mozilla/5.0 (iPhone)' } });
  assert.equal((await hit()).status, 200);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(users[0].lastSeenAt.getTime(), clock);
  assert.equal(users[0].lastArea, 'test');
  assert.equal(users[0].lastDevice, 'phone');
  assert.deepEqual(days, [dayKey(NOW)]);
  clock += 20 * 1000; // within a minute: no second write
  assert.equal((await hit()).status, 200);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(users[0].lastSeenAt.getTime(), NOW.getTime());
  // Admin signs the student out everywhere: the old login stops working.
  users[0].sessionsRevokedAt = new Date(clock);
  hook.forget(oid(1));
  const res = await hit();
  assert.equal(res.status, 401);
  assert.match((await res.json()).message, /signed out/);
});

test('content summary and topic list for Courses & subjects', async t => {
  const f = await fixture(t);
  const { body } = await f.call('GET', `/content?courseId=${course}`);
  assert.equal(body.subjects.length, 1);
  assert.equal(body.subjects[0].name, 'Biochemistry');
  const topics = (await f.call('GET', `/subjects/${S}/topics`)).body.topics;
  assert.equal(topics.length, 2);
  assert.equal(topics[0].name, 'Glycolysis');
  assert.equal(topics[0].review, 'published');
  assert.equal(topics[0].questions, 1);
  assert.equal(topics[1].review, 'missing');
  assert.equal(topics[0].tests, 3);
});

test('check-in emails: templates, personal preview, and safe sending', async t => {
  const sent = [];
  const users = [
    { _id: oid(1), fullName: 'Ada Obi', email: 'ada@x.com', weeklyDigest: true, lastSeenAt: days(12) },
    { _id: oid(2), fullName: 'Ben Ola', email: 'ben@x.com', weeklyDigest: false, lastSeenAt: days(2) },
    { _id: oid(3), fullName: 'Chi Eze', email: 'chi@x.com', weeklyDigest: true, lastCheckInAt: min(60) },
  ];
  const results = [
    { userId: oid(1), topicId: T1, score: 2, total: 10, createdAt: days(12) },
    { userId: oid(1), topicId: T2, score: 9, total: 10, createdAt: days(13) },
  ];
  const app = express(); app.use(express.json());
  app.use('/api/admin', createAdminRouter({
    User: model(users), TestResult: model(results, { populate: { topicId: id => ({ _id: id, name: id === T1 ? 'Glycolysis' : 'Vitamins' }) } }),
    sendEmail: async m => { sent.push(m); }, sleep: async () => {}, now: () => NOW,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const auth = { Authorization: 'Bearer ' + jwt.sign({ role: 'admin' }, process.env.JWT_SECRET), 'Content-Type': 'application/json' };
  const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: auth, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  const tpl = await (await fetch(base + '/check-in/templates', { headers: auth })).json();
  assert.ok(tpl.templates.comeback.bodies.length >= 3);
  const draft = { subject: 'We miss you, {firstName}', message: "Hi {firstName}, it's been {daysAway} days. Try {weakTopic}." };
  const prev = await post('/check-in/preview', { userId: oid(1), ...draft });
  assert.equal(prev.body.subject, 'We miss you, Ada');
  assert.equal(prev.body.message, "Hi Ada, it's been 12 days. Try Glycolysis.");
  const out = await post('/check-in/send', { userIds: [oid(1), oid(2), oid(3)], ...draft });
  assert.deepEqual(out.body, { sent: 1, skippedEmailsOff: 1, skippedRecent: 1, failed: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'ada@x.com');
  assert.match(sent[0].html, /Turn off Bambo emails/);
  assert.ok(users[0].lastCheckInAt);
  assert.equal((await post('/check-in/send', { userIds: [oid(1)], ...draft })).body.skippedRecent, 1); // no double-send within a day
  assert.equal((await post('/check-in/send', { userIds: [], ...draft })).status, 400);
});
