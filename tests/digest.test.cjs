const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'isolated-digest-secret';
process.env.FRONTEND_URL = 'https://bambo.example';
const { buildDigestData, renderDigestEmail, unsubscribeToken, isDigestWindow } = require('../utils/weeklyDigest');
const { createDigestRouter } = require('../routes/digestRoutes');

const DAY = 86400000;
const NOW = new Date('2026-11-29T16:30:00Z'); // a Sunday
const oid = n => String(n).padStart(24, '0');
const ago = d => new Date(NOW.getTime() - d * DAY);
const chain = v => { const p = Promise.resolve(v); ['select', 'sort', 'limit', 'lean', 'populate'].forEach(k => (p[k] = () => p)); return p; };

test('digest numbers: this week vs last week, days, weakest topic, review due', () => {
  const recent = [
    { createdAt: ago(1), score: 8, total: 10, mode: 'topic', topicId: { _id: oid(1), name: 'Malaria' } },
    { createdAt: ago(2), score: 4, total: 10, mode: 'topic', topicId: { _id: oid(2), name: 'Sickle cell' } },
    { createdAt: ago(2.2), score: 10, total: 10, mode: 'review', topicId: { _id: oid(3), name: 'Ignored practice' } },
    { createdAt: ago(9), score: 5, total: 10, mode: 'topic', topicId: { _id: oid(1), name: 'Malaria' } },
  ];
  const history = [{ subjectId: 'S', createdAt: ago(3), answers: [{ questionId: 'q1', selectedAnswer: 'a', correctAnswer: 'b' }] }];
  const d = buildDigestData({ user: { fullName: 'Adaeze Okafor' }, recent, history, now: NOW });
  assert.equal(d.firstName, 'Adaeze');
  assert.equal(d.tests, 3);
  assert.equal(d.questions, 30);
  assert.equal(d.average, 73);
  assert.equal(d.change, 23);
  assert.equal(d.days, 2);
  assert.equal(d.weakest.name, 'Sickle cell');
  assert.equal(d.reviewDue, 1);
  assert.equal(d.mistakes, 1);
});

test('email: safe HTML, subject, links and an unsubscribe link that works', () => {
  const data = { firstName: '<script>x</script>', tests: 2, questions: 40, average: 70, change: -5, days: 2, weakest: { topicId: oid(5), name: 'Shock & <b>', avg: 40 }, reviewDue: 3, mistakes: 4 };
  const mail = renderDigestEmail(data, { userId: oid(9) });
  assert.equal(mail.subject, 'Your week on Bambo: 2 tests, 70% average');
  assert.ok(!mail.html.includes('<script>x'));
  assert.ok(mail.html.includes('Shock &amp; &lt;b&gt;'));
  assert.ok(mail.html.includes('https://bambo.example/mistakes'));
  assert.ok(mail.html.includes(`https://bambo.example/test/topic/${oid(5)}`));
  const token = decodeURIComponent(mail.unsubscribeUrl.split('token=')[1]);
  assert.equal(jwt.verify(token, process.env.JWT_SECRET).userId, oid(9));
  const quiet = renderDigestEmail({ ...data, tests: 0, average: null, change: null, reviewDue: 0, weakest: null }, { userId: oid(9) });
  assert.equal(quiet.subject, 'Ready for a quick practice this week?');
});

test('holiday look: 20 to 31 December, New Year to 7 January, then back to normal', () => {
  const data = { firstName: 'Ada', tests: 2, questions: 40, average: 70, change: -5, days: 2, weakest: null, reviewDue: 0, mistakes: 0 };
  const on = (d, over = {}) => renderDigestEmail({ ...data, ...over }, { userId: oid(9), now: new Date(d) });
  const xmas = on('2026-12-27T15:30:00Z');
  assert.equal(xmas.subject, 'Happy holidays, Ada! Your week on Bambo: 2 tests, 70% average');
  assert.ok(xmas.html.includes('https://bambo.example/email/happy-holidays.png'));
  assert.ok(xmas.text.includes('Turn off weekly emails'));
  const quiet = on('2026-12-27T15:30:00Z', { tests: 0, average: null, change: null });
  assert.equal(quiet.subject, "Happy holidays, Ada! Here's your weekly update");
  assert.ok(!quiet.html.includes("didn't practise"));
  const ny = on('2027-01-03T15:30:00Z');
  assert.ok(ny.subject.startsWith('Happy New Year, Ada!') && ny.html.includes('Welcome to 2027') && ny.html.includes('happy-new-year.png'));
  assert.ok(on('2026-12-31T23:30:00Z').subject.startsWith('Happy New Year'), 'already January in Lagos');
  for (const d of ['2026-12-19T15:30:00Z', '2027-01-10T15:30:00Z']) assert.equal(on(d).subject, 'Your week on Bambo: 2 tests, 70% average');
  assert.ok(!on('2026-12-27T15:30:00Z', { firstName: 'there' }).subject.includes('there'));
  assert.ok(!on('2026-12-27T15:30:00Z', { firstName: '<b>x' }).html.includes('<b>x'));
});

test('Sunday evening window in Lagos time', () => {
  assert.equal(isDigestWindow(new Date('2026-11-29T15:30:00Z')), true); // 16:30 Lagos
  assert.equal(isDigestWindow(new Date('2026-11-29T14:30:00Z')), false); // 15:30 Lagos
  assert.equal(isDigestWindow(new Date('2026-11-30T16:00:00Z')), false); // Monday
});

async function fixture(t) {
  const users = [
    { _id: oid(1), fullName: 'Ada One', email: 'one@x.com', weeklyDigest: true, lastDigestAt: null },
    { _id: oid(2), fullName: 'Bo Two', email: 'two@x.com', weeklyDigest: false, lastDigestAt: null },
    { _id: oid(3), fullName: 'Cy Three', email: 'three@x.com', weeklyDigest: true, lastDigestAt: ago(2) },
    { _id: oid(4), fullName: 'Di Four', email: 'four@x.com', weeklyDigest: true, lastDigestAt: ago(8) },
    { _id: oid(5), fullName: 'Ed Inactive', email: 'five@x.com', weeklyDigest: true, lastDigestAt: null },
  ];
  const results = [oid(1), oid(2), oid(3), oid(4)].map((u, i) => ({ userId: u, createdAt: ago(i + 1), score: 5, total: 10, mode: 'topic' }));
  const sent = []; const runs = [];
  const User = {
    find: f => chain(users.filter(u => f._id.$in.includes(u._id) && u.weeklyDigest !== false && (!u.lastDigestAt || u.lastDigestAt < f.$or[1].lastDigestAt.$lt))),
    findById: async id => users.find(u => u._id === String(id)) || null,
    findOne: f => chain(users.find(u => u.email === f.email) || null),
    updateOne: async (f, c) => { const u = users.find(x => x._id === String(f._id)); if (u) Object.assign(u, c.$set); },
    countDocuments: async () => users.filter(u => u.weeklyDigest !== false).length,
  };
  const TestResult = {
    distinct: async () => [...new Set(results.map(r => r.userId))],
    find: f => chain(results.filter(r => r.userId === String(f.userId))),
  };
  const DigestRun = { create: async d => { runs.push(d); return { _id: 'r' + runs.length }; }, updateOne: async () => {}, findOne: () => chain(null) };
  const { router } = createDigestRouter({ User, TestResult, DigestRun, sendEmail: async m => sent.push(m), sleep: async () => {}, now: () => NOW });
  const app = express(); app.use(express.json()); app.use('/api/digest', router);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/digest`;
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { call, users, sent };
}
const adminAuth = { Authorization: 'Bearer ' + jwt.sign({ role: 'admin' }, 'isolated-digest-secret') };
const userAuth = id => ({ Authorization: 'Bearer ' + jwt.sign({ userId: id, role: 'user' }, 'isolated-digest-secret') });

test('a run emails active, subscribed students not emailed in the last 6 days', async t => {
  process.env.BREVO_API_KEY = 'k'; process.env.EMAIL_FROM_EMAIL = 'from@x.com';
  const f = await fixture(t);
  const dry = await f.call('POST', '/admin/run', { dryRun: true }, adminAuth);
  assert.equal(dry.body.sent, 2);
  assert.equal(f.sent.length, 0, 'dry run sends nothing');
  const real = await f.call('POST', '/admin/run', { dryRun: false }, adminAuth);
  assert.equal(real.body.sent, 2);
  assert.deepEqual(f.sent.map(m => m.to).sort(), ['four@x.com', 'one@x.com']);
  assert.ok(f.sent[0].headers['List-Unsubscribe'].includes('/email-preferences?token='));
  const again = await f.call('POST', '/admin/run', { dryRun: false }, adminAuth);
  assert.equal(again.body.sent, 0, 'never twice in a week');
});

test('cron trigger needs the secret', async t => {
  process.env.DIGEST_CRON_SECRET = 'a-long-random-secret-123';
  const f = await fixture(t);
  assert.equal((await f.call('POST', '/run')).status, 403);
  assert.equal((await f.call('POST', '/run', {}, { 'x-cron-secret': 'wrong-secret-xxxxxxxx' })).status, 403);
  const ok = await f.call('POST', '/run', {}, { 'x-cron-secret': 'a-long-random-secret-123' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.sent, 2);
});

test('students can switch it off and on, and the email link unsubscribes without logging in', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.call('GET', '/prefs', null, userAuth(oid(1)))).body, { weeklyDigest: true });
  await f.call('PUT', '/prefs', { weeklyDigest: false }, userAuth(oid(1)));
  assert.equal(f.users[0].weeklyDigest, false);
  assert.equal((await f.call('POST', '/unsubscribe', { token: 'garbage' })).status, 400);
  await f.call('POST', '/unsubscribe', { token: unsubscribeToken(oid(4)) });
  assert.equal(f.users[3].weeklyDigest, false);
  await f.call('POST', '/unsubscribe', { token: unsubscribeToken(oid(4)), resubscribe: true });
  assert.equal(f.users[3].weeklyDigest, true);
  assert.equal((await f.call('POST', '/admin/run', { dryRun: true })).status, 401);
});
