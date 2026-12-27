const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTestRouter } = require('../routes/testRoutes');
const { perfectKey, explainPerfect } = require('../routes/leaderboardRoutes');
const TestSessionModel = require('../models/TestSession');
const TestResultModel = require('../models/TestResult');
const sp = require('../utils/studyPlan');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'isolated-short-secret';
const oid = n => String(n).padStart(24, '0');
const uid = oid(1), course = oid(2), subjectId = oid(3), topicId = oid(4);
const chain = v => { const p = Promise.resolve(v); for (const k of ['select', 'sort', 'limit', 'lean']) p[k] = () => chain(v); return p; };

async function start(t, { count = 23, history = [], body, before = null }) {
  const questions = Array.from({ length: count }, (_, i) => ({ _id: oid(500 + i), questionText: `Q${i}?`, options: ['A', 'B', 'C'], correctAnswer: 'C', explanation: '' }));
  const app = express(); app.use(express.json());
  app.use('/', createTestRouter({
    User: { findById: async () => ({ _id: uid, courseId: course, level: 500 }) },
    Subject: { findById: async () => ({ _id: subjectId, courseId: course, level: 500, duration: 600 }) },
    Topic: { findById: async () => ({ _id: topicId, subjectId }) },
    Question: { find: () => chain(questions) },
    TestSession: { create: async d => ({ _id: oid(9), ...d }) },
    TestResult: { find: () => chain(history), findOne: (f) => chain(before && f._id === before._id && f.userId === uid ? before : null) },
    unlockBadges: async () => [],
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: uid, role: 'user' }, process.env.JWT_SECRET) }, body: JSON.stringify({ topicId, ...body }) });
  return { status: res.status, ...(await res.json()) };
}
const answered = (from, to, right, createdAt) => ({ createdAt, subjectId, topicId, answers: Array.from({ length: to - from }, (_, i) => ({ questionId: oid(500 + from + i), selectedAnswer: right ? 'C' : 'A', correctAnswer: 'C' })) });
const ids = r => r.questions.map(q => q._id).sort();
const range = (a, b) => Array.from({ length: b - a }, (_, i) => oid(500 + a + i));

test('a plan task asks for 10 and gets 10; the normal topic test still has every question', async t => {
  const short = await start(t, { body: { limit: 10 } });
  assert.equal(short.status, 201); assert.equal(short.mode, 'short'); assert.equal(short.questions.length, 10); assert.equal(short.topicId, topicId);
  const full = await start(t, { body: {} });
  assert.equal(full.mode, 'topic'); assert.equal(full.questions.length, 23);
});

test('a topic with 10 or fewer questions is the full topic test', async t => {
  const r = await start(t, { count: 10, body: { limit: 10 } });
  assert.equal(r.mode, 'topic'); assert.equal(r.questions.length, 10);
});

test('the next 10 are new ones, then missed ones, then the oldest right ones', async t => {
  const second = await start(t, { body: { limit: 10 }, history: [answered(0, 10, true, '2026-12-20')] });
  assert.ok(ids(second).every(id => range(10, 23).includes(id)));
  const last = await start(t, { body: { limit: 10 }, history: [answered(12, 20, true, '2026-12-22'), answered(8, 12, false, '2026-12-21'), answered(0, 8, true, '2026-12-20')] });
  const got = ids(last);
  assert.ok([...range(20, 23), ...range(8, 12)].every(id => got.includes(id)));
  assert.ok(got.every(id => !range(12, 20).includes(id)));
});

test('10 out of 10 on a short test never counts as a perfect topic, and the reason says why', () => {
  const r = { mode: 'short', topicId, subjectId, sessionId: oid(9), study: 'blind', score: 10, total: 10, createdAt: '2026-12-26' };
  assert.equal(perfectKey(r), null);
  assert.match(explainPerfect(r, new Map(), null).reason, /full topic test/);
  assert.ok(perfectKey({ ...r, mode: 'topic' }));
});

test('the saved test and result accept the new type, and finishing it ticks the plan task', () => {
  for (const M of [TestSessionModel, TestResultModel]) assert.ok(M.schema.path('mode').enumValues.includes('short'));
  const task = { key: `mcq:${topicId}`, type: 'mcq', auto: true, topicId };
  assert.ok(sp.autoDone([task], [{ topicId, subjectId, mode: 'short' }]).has(task.key));
  assert.equal(sp.mcqLink(topicId), `/test/topic/${topicId}?limit=10`);
});

test('"Try in Blind mode" gives the very same questions, and part of a topic still never counts', async t => {
  const before = { _id: oid(77), ...answered(5, 15, true, '2026-12-27') };
  const body = { limit: 10, study: 'blind', sameAs: before._id };
  const same = await start(t, { body, before, history: [before] });
  assert.equal(same.mode, 'short'); assert.equal(same.study, 'blind');
  assert.deepEqual(ids(same), range(5, 15));
  // Someone else's result, or questions that are gone: an ordinary short test.
  const other = await start(t, { body });
  assert.equal(other.questions.length, 10); assert.equal(other.mode, 'short');
  const gone = await start(t, { count: 4, body, before });
  assert.equal(gone.questions.length, 4); assert.equal(gone.mode, 'topic');
  const random = await start(t, { body: { topicId: undefined, subjectId, mode: 'random', limit: 10, sameAs: before._id }, before });
  assert.equal(random.mode, 'random'); assert.deepEqual(ids(random), range(5, 15));
});
