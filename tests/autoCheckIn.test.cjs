const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'isolated-checkin-secret';
process.env.FRONTEND_URL = 'https://bambo.example';
process.env.BREVO_API_KEY = 'k'; process.env.EMAIL_FROM_EMAIL = 'from@x.com';
const { kindFor, renderAutoCheckIn, isCheckInWindow, planCheckIns, runCheckIns, checkInResults, answerToken } = require('../utils/autoCheckIn');
const { createCheckInRouter } = require('../routes/checkInRoutes');

const DAY = 86400000;
let NOW = new Date('2027-01-12T10:00:00Z'); // a Tuesday
const oid = n => String(n).padStart(24, '0');
const ago = d => new Date(NOW.getTime() - d * DAY);

// Just enough of a database for these tests: the query operators the code uses, over plain arrays.
const val = v => (v instanceof Date ? v.getTime() : v == null ? null : typeof v === 'object' ? String(v) : v);
const test1 = (x, c) => c && typeof c === 'object' && !(c instanceof Date)
  ? Object.entries(c).every(([op, v]) => ({
    $ne: () => val(x) !== val(v), $in: () => v.map(val).includes(val(x)),
    $lte: () => x != null && val(x) <= val(v), $gte: () => x != null && val(x) >= val(v), $gt: () => x != null && val(x) > val(v),
  }[op]()))
  : val(x) === val(c);
const match = (d, f = {}) => Object.entries(f).every(([k, c]) => k === '$or' ? c.some(x => match(d, x)) : k === '$and' ? c.every(x => match(d, x)) : test1(d[k], c));
const chain = v => { const p = Promise.resolve(v); ['select', 'sort', 'limit', 'lean', 'populate'].forEach(k => (p[k] = () => p)); return p; };
let next = 9000;
const model = rows => ({
  rows,
  find: f => chain(rows.filter(r => match(r, f)).map(r => ({ ...r }))),
  findOne: f => chain(rows.find(r => match(r, f)) || null),
  distinct: async (k, f) => [...new Set(rows.filter(r => match(r, f)).map(r => r[k]))],
  create: async d => { const row = { _id: oid(next++), ...d }; rows.push(row); return row; },
  deleteOne: async f => { const i = rows.findIndex(r => match(r, f)); if (i >= 0) rows.splice(i, 1); },
  updateOne: async (f, c, o = {}) => {
    const r = rows.find(x => match(x, f));
    if (r) { Object.assign(r, c.$set); return { matchedCount: 1, modifiedCount: 1 }; }
    if (o.upsert) rows.push({ lastRunDay: '', ...f, ...c.$set });
    return { matchedCount: 0, modifiedCount: 0 };
  },
  aggregate: async ([{ $match }, { $group }]) => {
    const n = new Map(); const k = $group._id.slice(1);
    for (const r of rows.filter(x => match(x, $match))) n.set(r[k], (n.get(r[k]) || 0) + 1);
    return [...n].map(([_id, c]) => ({ _id, n: c }));
  },
});
const student = (n, o = {}) => ({ _id: oid(n), fullName: `Student${n} Last`, email: `s${n}@x.com`, courseId: 'MED', level: 100, weeklyDigest: true, createdAt: ago(100), lastSeenAt: ago(0), lastCheckInAt: null, lastDigestAt: null, ...o });

function world({ users, results = [], emails = [], on = true, failFor = '' }) {
  const sent = [];
  const questions = [[oid(501), 20], [oid(502), 20], [oid(503), 2]].flatMap(([t, c]) => Array.from({ length: c }, () => ({ topicId: t, subjectId: 'S1' })));
  return {
    sent,
    User: model(users), TestResult: model(results), CheckInEmail: model(emails),
    CheckInSetting: model([{ key: 'auto', on, lastRunDay: '' }]),
    Subject: model([{ _id: 'S1', courseId: 'MED', level: 100 }]),
    Topic: model([{ _id: oid(501), subjectId: 'S1', name: 'Cells' }, { _id: oid(502), subjectId: 'S1', name: 'Tissues' }, { _id: oid(503), subjectId: 'S1', name: 'Too small' }]),
    Question: model(questions),
    sendEmail: async m => { if (m.to === failFor) throw new Error('bounced'); sent.push(m); },
    sleep: async () => {}, now: () => NOW,
  };
}
const result = (u, t, score, d, mode = 'topic') => ({ userId: oid(u), topicId: t, score, total: 10, mode, createdAt: ago(d) });

test('who is due which email', () => {
  const k = (o, extra = {}) => kindFor({ user: student(1, o), hasTests: true, now: NOW, ...extra });
  assert.equal(k({ createdAt: ago(3) }, { hasTests: false }), 'start');
  assert.equal(k({ createdAt: ago(1) }, { hasTests: false }), null, 'too soon');
  assert.equal(k({ createdAt: ago(60), lastSeenAt: ago(1) }, { hasTests: false }), 'start', 'active for weeks but never tested');
  assert.equal(k({ createdAt: ago(40), lastSeenAt: null }, { hasTests: false }), 'stopped');
  assert.equal(k({ lastSeenAt: ago(6.9) }), null);
  assert.equal(k({ lastSeenAt: ago(7) }), 'week');
  assert.equal(k({ lastSeenAt: ago(21) }), 'stopped');
  assert.equal(k({ lastSeenAt: ago(95) }), null, 'gone too long: leave them alone');
  assert.equal(k({ lastSeenAt: ago(8), weeklyDigest: false }), null, 'emails off');
  assert.equal(k({ lastSeenAt: ago(8), lastCheckInAt: ago(3) }), null, 'an admin wrote this week');
  assert.equal(k({ lastSeenAt: ago(8), lastDigestAt: ago(1) }), null, 'just had the Sunday email');
  assert.equal(k({ lastSeenAt: ago(20) }, { history: [{ kind: 'week', sentAt: ago(12) }] }), null, 'one of each while away');
  assert.equal(k({ lastSeenAt: ago(8) }, { history: [{ kind: 'week', sentAt: ago(30) }] }), 'week', 'came back, then went quiet again');
  assert.equal(k({ lastSeenAt: ago(60) }, { history: [{ kind: 'stopped', sentAt: ago(39) }] }), null);
});

test('a student who never returns gets at most three emails, never two in a week', async () => {
  const start = NOW;
  const w = world({ users: [student(1, { createdAt: ago(0), lastSeenAt: ago(0) })] });
  const days = [];
  for (let d = 0; d < 200; d += 1) {
    NOW = new Date(start.getTime() + d * DAY);
    const r = await runCheckIns(w, { now: NOW });
    if (r.sent) days.push(d);
  }
  NOW = start;
  assert.equal(days.length, 3);
  assert.ok(days.every((d, i) => !i || d - days[i - 1] >= 7), String(days));
  assert.deepEqual(w.CheckInEmail.rows.map(r => r.kind), ['start', 'week', 'stopped']);
});

test('emails point to the right topic; classes with nothing to practise are skipped', async () => {
  const w = world({
    users: [student(1, { lastSeenAt: ago(9) }), student(2, { createdAt: ago(5) }), student(3, { lastSeenAt: ago(9), level: 400 }), student(4, { lastSeenAt: ago(9) })],
    results: [result(1, oid(501), 9, 10), result(1, oid(502), 4, 11), result(1, oid(501), 0, 12, 'review'), result(3, oid(501), 1, 9), result(4, oid(501), 9, 9), result(4, oid(501), 9, 10)],
  });
  const { list } = await planCheckIns(w, { now: NOW });
  assert.deepEqual(list.map(d => [d.user._id, d.kind, d.topic.name, d.topic.avg]), [[oid(2), 'start', 'Cells', undefined], [oid(1), 'week', 'Tissues', 40], [oid(4), 'week', 'Cells', undefined]]);
  assert.equal(w.sent.length, 0, 'planning sends nothing');
  const small = await planCheckIns(w, { now: NOW, cap: 1 });
  assert.equal(small.list.length, 1); assert.equal(small.waiting, 2);
});

test('runs once a day, only when on; a failed email is not recorded', async () => {
  const off = world({ users: [student(1, { lastSeenAt: ago(9) })], on: false });
  assert.equal((await runCheckIns(off, { now: NOW })).ran, false);
  assert.equal(off.sent.length, 0);
  const w = world({ users: [student(1, { lastSeenAt: ago(9) }), student(2, { lastSeenAt: ago(30) })], failFor: 's2@x.com' });
  const [a, b] = await Promise.all([runCheckIns(w, { now: NOW }), runCheckIns(w, { now: NOW })]);
  assert.deepEqual([a.ran, b.ran].sort(), [false, true]);
  assert.equal(w.sent.length, 1);
  assert.equal(w.CheckInEmail.rows.length, 1);
  assert.equal(w.User.rows[1].lastCheckInAt, null);
  assert.match(w.sent[0].headers['List-Unsubscribe'], /email-preferences\?token=/);
});

test('email content is safe and the answer buttons are signed', () => {
  const m = renderAutoCheckIn({ kind: 'week', user: student(1, { fullName: '<b>x</b>' }), topic: { id: oid(5), name: 'A & <i>', avg: 40 }, emailId: oid(7) });
  assert.ok(!m.html.includes('<b>x') && m.html.includes('A &amp; &lt;i&gt;') && m.html.includes(`https://bambo.example/test/topic/${oid(5)}`));
  const s = renderAutoCheckIn({ kind: 'stopped', user: student(1), emailId: oid(7) });
  assert.equal((s.html.match(/type=checkin&amp;a=/g) || []).length, 3);
  assert.match(s.html, /Turn off Bambo emails/);
});

test('window: 9am to 8pm Lagos, never Sunday', () => {
  assert.equal(isCheckInWindow(new Date('2027-01-12T08:00:00Z')), true);
  assert.equal(isCheckInWindow(new Date('2027-01-12T07:59:00Z')), false);
  assert.equal(isCheckInWindow(new Date('2027-01-12T19:00:00Z')), false);
  assert.equal(isCheckInWindow(new Date('2027-01-10T10:00:00Z')), false);
});

test('results: a test within 7 days counts, and recent emails wait', async () => {
  const e = (u, kind, d, answer = null) => ({ _id: oid(700 + u), userId: oid(u), kind, sentAt: ago(d), answer });
  const w = world({ users: [], emails: [e(1, 'week', 10), e(2, 'week', 10), e(3, 'week', 2), e(4, 'stopped', 20, 'exams')], results: [result(1, oid(501), 5, 6), result(2, oid(501), 5, 1), result(2, oid(501), 5, 11), result(3, oid(501), 5, 1)] });
  const r = await checkInResults(w, { now: NOW });
  assert.deepEqual(r.kinds.week, { sent: 3, counted: 2, cameBack: 1 });
  assert.deepEqual(r.answers, { cost: 0, missing: 0, exams: 1 });
});

test('routes: answers need no login, admin pages do', async t => {
  const w = world({ users: [student(1, { lastSeenAt: ago(9) })], on: false, emails: [{ _id: oid(7), userId: { fullName: 'Ada Obi', level: 200 }, kind: 'stopped', sentAt: ago(1), answer: null }] });
  const app = express(); app.use(express.json()); app.use('/c', createCheckInRouter(w).router);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const call = async (method, path, body, admin) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/c${path}`, { method, headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: 'Bearer ' + jwt.sign({ role: 'admin' }, process.env.JWT_SECRET) } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const token = answerToken(oid(7));
  assert.equal((await call('POST', '/answer', { token, answer: 'cost' })).body.saved, true);
  assert.equal((await call('POST', '/answer', { token, answer: 'missing', note: ' Renal physiology ' })).status, 200);
  assert.equal(w.CheckInEmail.rows[0].note, 'Renal physiology');
  await call('POST', '/answer', { token, answer: 'missing' });
  assert.equal(w.CheckInEmail.rows[0].note, 'Renal physiology', 'opening the link again keeps the note');
  assert.equal((await call('POST', '/answer', { token, answer: 'constructor' })).status, 400);
  assert.equal((await call('POST', '/answer', { token: 'nope', answer: 'cost' })).status, 400, 'never 401/403: that would log students out');
  assert.equal((await call('GET', '/admin/status')).status, 401);
  const s = (await call('GET', '/admin/status', null, true)).body;
  assert.equal(s.on, false); assert.equal(s.answers.missing, 1); assert.equal(s.latest[0].name, 'Ada Obi');
  assert.equal((await call('GET', '/admin/plan', null, true)).body.list[0].kind, 'start');
  assert.equal((await call('PUT', '/admin/switch', { on: true }, true)).body.on, true);
  assert.equal(w.CheckInSetting.rows[0].on, true);
  assert.match((await call('GET', '/admin/preview?kind=stopped', null, true)).body.subject, /What stopped you, Ada/);
  assert.equal((await call('POST', '/admin/send-test', { kind: 'week', to: 'me@x.com' }, true)).status, 200);
  assert.match(w.sent[0].subject, /^\[Test\]/);
});
