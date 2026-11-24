const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createLeaderboardRouter } = require('../routes/leaderboardRoutes');
const { bumpResultsVersion } = require('../utils/resultsVersion');
const meOf = body => ({ rank: body.me.rank, perfects: body.me.perfects });

process.env.JWT_SECRET = 'isolated-leaderboard-secret';
const oid = n => String(n).padStart(24, '0');
const course = oid(7000);
const otherCourse = oid(7001);
const S1 = oid(8001), S2 = oid(8002);
const T1 = oid(9001), T2 = oid(9002), T3 = oid(9003);

// users: 1..5 in course/400, 6 in another course, 7 in course/500
const users = [
  ...[1, 2, 3, 4, 5].map(n => ({ _id: oid(n), courseId: course, level: 400, fullName: `Secret Name ${n}`, email: `s${n}@x.com` })),
  { _id: oid(6), courseId: otherCourse, level: 400, fullName: 'Other course' },
  { _id: oid(7), courseId: course, level: 500, fullName: 'Other level' },
];

let resultSeq = 0;
function perfect(user, { mode = 'topic', topicId = T1, subjectId = S1, total = 10, score, at = '2026-11-10T10:00:00Z', session = true } = {}) {
  return { _id: oid(10000 + resultSeq++), userId: oid(user), mode, topicId: mode === 'topic' ? topicId : null, subjectId, total, score: score ?? total, sessionId: session ? oid(20000 + resultSeq) : null, createdAt: new Date(at) };
}

async function fixture(t, results, { now = '2026-11-24T12:00:00Z' } = {}) {
  let finds = 0;
  const TestResult = {
    find(query) {
      finds++;
      const ids = query.userId.$in.map(String);
      const rows = results.filter(r => ids.includes(String(r.userId))
        && (query.sessionId === null ? (r.sessionId == null && r.answers?.length > 0) : r.sessionId != null)
        && r.total >= query.total.$gte
        && r.score === r.total
        && (!query.createdAt || r.createdAt >= query.createdAt.$gte));
      return { select: () => ({ lean: async () => structuredClone(rows) }) };
    },
  };
  TestResult.findOne = f => {
    const mine = results.filter(r => String(r.userId) === String(f.userId) && r.score === r.total).sort((a, b) => b.createdAt - a.createdAt);
    const doc = mine[0] ? structuredClone(mine[0]) : null;
    const q = Promise.resolve(doc); q.sort = () => q; q.select = () => q; q.lean = () => q; return q;
  };
  const User = {
    findById: async id => users.find(u => u._id === String(id)) || null,
    find: filter => ({ select: () => ({ lean: async () => users.filter(u => String(u.courseId) === String(filter.courseId) && u.level === filter.level).map(u => ({ _id: u._id })) }) }),
  };
  const Course = { findById: async () => ({ name: 'Medicine' }) };
  const app = express();
  app.use('/api/leaderboard', createLeaderboardRouter({ User, Course, TestResult, now: () => new Date(now) }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/leaderboard`;
  async function get(user, query = '') {
    const headers = user ? { Authorization: 'Bearer ' + jwt.sign({ userId: oid(user), role: 'user' }, process.env.JWT_SECRET) } : {};
    const res = await fetch(`${base}/me${query}`, { headers });
    return { status: res.status, body: await res.json() };
  }
  return { get, finds: () => finds };
}

test('requires login', async t => {
  const f = await fixture(t, []);
  assert.equal((await f.get(null)).status, 401);
});

test('ranks by distinct perfects and retakes of the same topic count once', async t => {
  const f = await fixture(t, [
    perfect(1, { topicId: T1 }), perfect(1, { topicId: T1, at: '2026-11-11T10:00:00Z' }), perfect(1, { topicId: T1, at: '2026-11-12T10:00:00Z' }),
    perfect(2, { topicId: T1 }), perfect(2, { topicId: T2 }),
  ]);
  const r = await f.get(1);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.rows, [{ rank: 1, perfects: 2, isMe: false }, { rank: 2, perfects: 1, isMe: true }]);
  assert.deepEqual(meOf(r.body), { rank: 2, perfects: 1 });
  assert.equal(r.body.classSize, 5);
  assert.equal(r.body.course, 'Medicine');
});

test('never exposes names, emails or ids of other students', async t => {
  const f = await fixture(t, [perfect(1), perfect(2, { topicId: T2 }), perfect(3, { topicId: T3 })]);
  const text = JSON.stringify((await f.get(1)).body);
  assert.doesNotMatch(text, /Secret Name|@x\.com/);
  for (const u of users) assert.ok(!text.includes(u._id), `leaked id ${u._id}`);
  assert.ok((await f.get(1)).body.rows.every(row => Object.keys(row).sort().join() === 'isMe,perfects,rank'));
});

test('only counts own course and level', async t => {
  const f = await fixture(t, [perfect(6, { topicId: T1 }), perfect(6, { topicId: T2 }), perfect(7, { topicId: T1 }), perfect(1)]);
  const r = await f.get(1);
  assert.equal(r.body.rankedCount, 1);
  assert.deepEqual(meOf(r.body), { rank: 1, perfects: 1 });
});

test('ignores old client-scored results, short tests and non-perfect scores', async t => {
  const f = await fixture(t, [
    perfect(1, { session: false }),
    perfect(1, { topicId: T2, total: 4 }),
    perfect(1, { topicId: T3, total: 10, score: 9 }),
  ]);
  const r = await f.get(1);
  assert.deepEqual(meOf(r.body), { rank: null, perfects: 0 });
  assert.equal(r.body.rows.length, 0);
});

test('random tests need 20+ questions and count once per subject per day', async t => {
  const f = await fixture(t, [
    perfect(1, { mode: 'random', total: 10 }),
    perfect(1, { mode: 'random', total: 20, at: '2026-11-10T08:00:00Z' }),
    perfect(1, { mode: 'random', total: 20, at: '2026-11-10T09:00:00Z' }),
    perfect(1, { mode: 'random', total: 20, subjectId: S2, at: '2026-11-10T09:30:00Z' }),
    perfect(1, { mode: 'random', total: 20, at: '2026-11-11T09:00:00Z' }),
  ]);
  assert.equal((await f.get(1)).body.me.perfects, 3);
});

test('full subject perfect counts once per subject', async t => {
  const f = await fixture(t, [perfect(1, { mode: 'subject' }), perfect(1, { mode: 'subject', at: '2026-11-12T10:00:00Z' }), perfect(1, { mode: 'subject', subjectId: S2 })]);
  assert.equal((await f.get(1)).body.me.perfects, 2);
});

test('ties go to whoever reached the count first', async t => {
  const f = await fixture(t, [
    perfect(1, { topicId: T1, at: '2026-11-05T10:00:00Z' }), perfect(1, { topicId: T2, at: '2026-11-20T10:00:00Z' }),
    perfect(2, { topicId: T1, at: '2026-11-06T10:00:00Z' }), perfect(2, { topicId: T2, at: '2026-11-07T10:00:00Z' }),
  ]);
  const r = await f.get(1);
  assert.deepEqual(meOf(r.body), { rank: 2, perfects: 2 });
});

test('this month only counts perfects since the 1st', async t => {
  const f = await fixture(t, [perfect(1, { topicId: T1, at: '2026-10-20T10:00:00Z' }), perfect(1, { topicId: T2, at: '2026-11-02T10:00:00Z' })]);
  assert.equal((await f.get(1, '?period=month')).body.me.perfects, 1);
  assert.equal((await f.get(1, '?period=all')).body.me.perfects, 2);
});

test('shows top 50 plus my own row when I am further down', async t => {
  const added = [];
  for (let n = 100; n < 155; n++) added.push({ _id: oid(n), courseId: course, level: 400, fullName: 'x' });
  users.push(...added);
  t.after(() => users.splice(users.length - added.length, added.length));
  const many = [];
  added.forEach((u, i) => { for (let k = 0; k < 60 - i; k++) many.push(perfect(100 + i, { topicId: oid(30000 + k) })); });
  const f = await fixture(t, many);
  const r = await f.get(154);
  assert.equal(r.body.rows.length, 51);
  assert.deepEqual(r.body.rows[50], { rank: 55, perfects: 6, isMe: true });
  assert.ok(r.body.rows.slice(0, 50).every(row => !row.isMe));
});

test('caches results for a minute per class', async t => {
  const f = await fixture(t, [perfect(1)]);
  await f.get(1); await f.get(2); await f.get(1, '?period=all');
  assert.equal(f.finds(), 2); // one query for new sessions, one for older checked results
});

test('older results count only if the server re-marked them from saved answers', async t => {
  const f = await fixture(t, [
    { ...perfect(1, { topicId: T1, session: false }), answers: [{ selectedAnswer: 'a', correctAnswer: 'a' }] },
    perfect(1, { topicId: T2, session: false }),
  ]);
  assert.deepEqual(meOf((await f.get(1)).body), { rank: 1, perfects: 1 });
});

test('a new saved result refreshes the cached leaderboard at once', async t => {
  const list = [perfect(1)];
  const f = await fixture(t, list);
  await f.get(1);
  list.push(perfect(1, { topicId: T2 }));
  assert.equal(meOf((await f.get(1)).body).perfects, 1, 'still cached');
  bumpResultsVersion();
  assert.equal(meOf((await f.get(1)).body).perfects, 2, 'refreshed after a new result');
});

test('explains whether my latest perfect score counted', async t => {
  const cases = [
    [[perfect(1, { at: '2026-11-20T10:00:00Z' })], true, null],
    [[perfect(1, { mode: 'random', total: 10, at: '2026-11-20T10:00:00Z' })], false, /at least 20/],
    [[perfect(1, { total: 3, at: '2026-11-20T10:00:00Z' })], false, /at least 5/],
    [[perfect(1, { session: false, at: '2026-11-20T10:00:00Z' })], false, /before the update/],
    [[perfect(1, { at: '2026-11-10T10:00:00Z' }), perfect(1, { at: '2026-11-20T10:00:00Z' })], false, /counts once/],
    [[{ ...perfect(1, { at: '2026-11-20T10:00:00Z' }), mode: 'retry' }], false, /missed questions/],
  ];
  for (const [list, counted, reason] of cases) {
    bumpResultsVersion();
    const f = await fixture(t, list);
    const lp = (await f.get(1)).body.me.lastPerfect;
    assert.equal(lp.counted, counted, JSON.stringify(list.at(-1)));
    if (reason) assert.match(lp.reason, reason);
  }
});
