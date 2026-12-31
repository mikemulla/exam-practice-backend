const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'isolated-year-secret';
process.env.FRONTEND_URL = 'https://bambo.example';
const { isYearCardWindow, cardYear, yearRange, buildYearData, renderYearCard, runYearCards } = require('../utils/yearCard');
const { verifyUnsubscribeToken } = require('../utils/weeklyDigest');
const oid = n => String(n).padStart(24, '0');
const T = (n, name) => ({ _id: oid(n), name });
const NOW = new Date('2027-01-01T07:05:00Z'); // 8:05am in Lagos

test('goes out on 1 and 2 January, 8am to 9pm in Lagos, for the year that ended', () => {
  const on = d => isYearCardWindow(new Date(d));
  assert.equal(on('2027-01-01T06:59:00Z'), false);
  assert.equal(on('2027-01-01T07:00:00Z'), true);
  assert.equal(on('2027-01-02T19:59:00Z'), true);
  assert.equal(on('2027-01-02T20:00:00Z'), false);
  assert.equal(on('2027-01-03T10:00:00Z'), false);
  assert.equal(on('2026-12-31T15:00:00Z'), false);
  assert.equal(cardYear(NOW), 2026);
  assert.equal(yearRange(2026).$gte.toISOString(), '2025-12-31T23:00:00.000Z');
  assert.equal(yearRange(2026).$lt.toISOString(), '2026-12-31T23:00:00.000Z');
});

const results = [
  { score: 8, total: 10, mode: 'topic', topicId: T(1, 'Malaria'), createdAt: '2026-11-02T10:00:00Z' },
  { score: 10, total: 30, mode: 'topic', topicId: T(2, 'Shock & <b>'), createdAt: '2026-11-02T23:30:00Z' }, // 3 Nov in Lagos
  { score: 5, total: 5, mode: 'review', topicId: T(3, 'Practice only'), createdAt: '2026-11-03T10:00:00Z' },
  { score: 7, total: 10, mode: 'random', topicId: null, createdAt: '2026-12-31T22:59:00Z' },
];
test('totals, days in Lagos time, most practised and best topic', () => {
  const d = buildYearData({ user: { fullName: 'Ada Obi', createdAt: '2026-10-05T10:00:00Z' }, results, year: 2026 });
  assert.deepEqual(d, { year: 2026, firstName: 'Ada', tests: 4, questions: 55, average: 55, days: 3, topics: 3, most: { name: 'Shock & <b>', questions: 30 }, best: { name: 'Malaria', avg: 80 }, since: 'October' });
  assert.equal(buildYearData({ user: { fullName: 'A', createdAt: '2025-10-05T10:00:00Z' }, results, year: 2026 }).since, null);
});
test('email: subject, safe text, a working unsubscribe link, and no low average', () => {
  const d = buildYearData({ user: { fullName: '<i>Ada</i> Obi', createdAt: '2026-10-05T10:00:00Z' }, results, year: 2026 });
  const m = renderYearCard(d, { userId: oid(9) });
  assert.equal(m.subject, '<i>Ada</i>, your 2026 study pass: 55 questions answered');
  assert.ok(!m.html.includes('<i>Ada') && m.html.includes('Shock &amp; &lt;b&gt;'));
  assert.ok(m.html.includes('https://bambo.example/email/study-pass-bo.png') && m.html.includes('55%') && m.html.includes('Oct – Dec 2026'));
  assert.equal(verifyUnsubscribeToken(decodeURIComponent(m.unsubscribeUrl.split('token=')[1])), oid(9));
  const low = renderYearCard({ ...d, average: 34, best: null }, { userId: oid(9) });
  assert.ok(!low.html.includes('34%') && !low.html.includes('Average') && low.html.includes('>Topics<'));
  const one = renderYearCard({ ...d, firstName: 'ADA', tests: 1, questions: 1, days: 1, topics: 1, average: 0, most: null, best: null, since: 'December' }, { userId: oid(9) });
  assert.equal(one.subject, 'Ada, your 2026 study pass: 1 question answered');
  assert.ok(one.text.includes('1 day practised') && one.html.includes('>Dec 2026<') && one.text.includes("we're glad you're here") && !one.html.includes('Topic highlights'));
  const anon = renderYearCard({ ...d, firstName: 'there', since: null }, { userId: oid(9) });
  assert.ok(anon.subject.startsWith('Your 2026') && !anon.html.includes('there!') && anon.html.includes('Jan – Dec 2026'));
  assert.ok(Buffer.byteLength(m.html) < 100000);
});

function world(n, { fail = () => null } = {}) {
  const users = Array.from({ length: n }, (_, i) => ({ _id: oid(i + 1), fullName: `S${i + 1} X`, email: `s${i + 1}@x.ng`, yearCardYear: null, lastDigestAt: null }));
  const chain = v => { const p = Promise.resolve(v); ['select', 'sort', 'lean', 'populate'].forEach(k => (p[k] = () => p)); p.limit = c => chain(v.slice(0, c)); return p; };
  const sent = [], runs = [];
  return { users, sent, runs, deps: {
    User: {
      countDocuments: async q => users.filter(u => u.yearCardYear === q.yearCardYear && u.lastDigestAt >= q.lastDigestAt.$gte).length,
      find: q => chain(users.filter(u => q._id.$in.includes(u._id) && u.weeklyDigest !== false && u.yearCardYear !== q.yearCardYear.$ne).map(u => ({ ...u }))),
      updateOne: async (q, u) => { const x = users.find(y => y._id === q._id); if (q.yearCardYear && x.yearCardYear === q.yearCardYear.$ne) return { modifiedCount: 0 }; Object.assign(x, u.$set); return { modifiedCount: 1 }; },
    },
    TestResult: { aggregate: async () => users.filter(u => !u.idle).map(u => ({ _id: u._id, days: u.days || 0 })).sort((a, b) => b.days - a.days), find: () => chain(results) },
    DigestRun: { create: async r => runs.push(r) },
    sendEmail: async m => { const e = fail(m, sent.length); if (e) throw e; sent.push(m.to); }, sleep: async () => {},
  } };
}
test('each student once, never those with emails off or no tests', async () => {
  const w = world(5); w.users[1].weeklyDigest = false; w.users[2].idle = true;
  await runYearCards(w.deps, { now: NOW }); await runYearCards(w.deps, { now: NOW });
  assert.deepEqual(w.sent, ['s1@x.ng', 's4@x.ng', 's5@x.ng']);
  assert.equal(+w.users[0].lastDigestAt, +NOW);
  assert.equal(w.runs.length, 1);
});
test('daily limit holds after a restart, the rest go the next day', async () => {
  const w = world(7);
  await runYearCards(w.deps, { now: NOW, cap: 4 }); await runYearCards(w.deps, { now: new Date(+NOW + 3600e3), cap: 4 });
  assert.equal(w.sent.length, 4);
  await runYearCards(w.deps, { now: new Date(+NOW + 86400e3), cap: 4 });
  assert.equal(new Set(w.sent).size, 7); assert.equal(w.sent.length, 7);
});
test('a refusal is tried again, a timeout is not, and it stops after 5 refusals in a row', async () => {
  let bad = true; const w = world(2, { fail: m => (bad && m.to === 's1@x.ng' ? new Error('refused') : null) });
  await runYearCards(w.deps, { now: NOW }); bad = false; await runYearCards(w.deps, { now: NOW });
  assert.deepEqual(w.sent, ['s2@x.ng', 's1@x.ng']);
  const t = world(1, { fail: () => Object.assign(new Error('t'), { name: 'TimeoutError' }) });
  await runYearCards(t.deps, { now: NOW }); assert.equal(t.users[0].yearCardYear, 2026);
  const q = world(20, { fail: () => new Error('limit') }); const s = await runYearCards(q.deps, { now: NOW });
  assert.equal(s.failed, 5); assert.ok(q.users.every(u => u.yearCardYear === null));
});
test('the most consistent students go first when the daily limit is reached', async () => {
  const w = world(4); [3, 40, 1, 12].forEach((d, i) => { w.users[i].days = d; });
  await runYearCards(w.deps, { now: NOW, cap: 2 });
  assert.deepEqual(w.sent, ['s2@x.ng', 's4@x.ng']);
});
test('recap in the app: 26 December to 31 January, only with tests, same numbers as the email', async () => {
  const { recapYear, loadRecap } = require('../utils/yearCard');
  const y = d => recapYear(new Date(d));
  assert.equal(y('2026-12-25T22:59:00Z'), null); assert.equal(y('2026-12-31T12:00:00Z'), 2026);
  assert.equal(y('2026-12-31T23:30:00Z'), 2026); assert.equal(y('2027-01-31T22:59:00Z'), 2026); assert.equal(y('2027-01-31T23:00:00Z'), null);
  const chain = v => { const p = Promise.resolve(v); ['select', 'populate', 'lean', 'sort', 'limit'].forEach(k => (p[k] = () => p)); return p; };
  const deps = r => ({ User: { findById: () => chain({ fullName: 'ADA Obi', createdAt: '2026-10-05T10:00:00Z', inviteCode: 'ABC' }) }, TestResult: { find: () => chain(r) } });
  const r = await loadRecap(deps(results), oid(1), NOW);
  assert.equal(r.firstName, 'Ada'); assert.equal(r.questions, 55); assert.equal(r.period, 'Oct – Dec 2026'); assert.equal(r.code, 'ABC'); assert.equal(r.average, 55); assert.equal(r.bestTopic.score, 80); assert.equal(r.rematch, null); assert.equal(r.titles.other, 'The Fresh Start');
  assert.deepEqual(await loadRecap(deps([]), oid(1), NOW), { show: false });
  assert.deepEqual(await loadRecap(deps(results), oid(1), new Date('2027-03-01')), { show: false });
});
test('rematch: the oldest question still wrong that fits a phone, never one fixed later or with a picture', () => {
  const { pickRematch } = require('../utils/yearCard');
  const q = (n, sel, over = {}) => ({ questionId: oid(n), questionText: `Which option is right, number ${n}?`, options: ['Aa', ' Bb  b', 'Cc'], correctAnswer: ' Bb  b', selectedAnswer: sel, explanation: 'Bb b is right. ' + 'x'.repeat(300), ...over });
  const rs = [
    { subjectId: 's', createdAt: '2026-10-01', answers: [q(1, 'Aa'), q(2, 'Aa', { hasImage: true }), q(3, null), q(4, 'Aa', { options: ['Aa', ' Bb  b', 'z'.repeat(60)] })] },
    { subjectId: 's', createdAt: '2026-10-31T23:30:00Z', answers: [q(5, 'Cc')] }, // 1 November in Lagos
    { subjectId: 's', createdAt: '2026-12-01', answers: [q(1, ' Bb  b'), q(6, 'Aa')] },
  ];
  assert.deepEqual(pickRematch(rs), { month: 'November', question: 'Which option is right, number 5?', options: ['Aa', 'Bb b', 'Cc'], previous: 2, correct: 1, explanation: 'Bb b is right.' });
  assert.equal(pickRematch([]), null);
});
