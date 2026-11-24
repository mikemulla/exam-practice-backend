const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTestRouter } = require('../routes/testRoutes');
const { computeMistakeBank } = require('../utils/mistakeBank');

process.env.JWT_SECRET = 'isolated-resume-secret';
const uid = '111111111111111111111111', other = '999999999999999999999999';
const course = 'aaaaaaaaaaaaaaaaaaaaaaaa', S = 'bbbbbbbbbbbbbbbbbbbbbbbb', T = 'cccccccccccccccccccccccc';
const oid = n => String(n).padStart(24, '0');
const clone = v => structuredClone(v);
const chain = v => { const p = Promise.resolve(v); ['select', 'sort', 'limit', 'lean', 'populate'].forEach(k => (p[k] = () => p)); return p; };

function cmp(d, f) {
  return Object.entries(f).every(([k, v]) => {
    if (k === 'answers.0') return (d.answers || []).length > 0;
    if (k === 'progress.answers.0') return (d.progress?.answers || []).length > 0;
    if (v && typeof v === 'object' && '$gte' in v) return new Date(d[k]) >= v.$gte;
    if (v && typeof v === 'object' && '$in' in v) return v.$in.map(String).includes(String(d[k]));
    return String(d[k] ?? null) === String(v ?? null);
  });
}

async function fixture(t) {
  let clock = new Date('2026-11-24T10:00:00Z');
  const questions = Array.from({ length: 5 }, (_, i) => ({ _id: oid(500 + i), subjectId: S, topicId: T, questionText: `Q${i}?`, options: ['A' + i, 'B' + i, 'C' + i, 'D' + i], correctAnswer: 'C' + i, explanation: 'x' }));
  const sessions = []; const results = [];
  const TestSession = {
    async create(d) { const s = { _id: oid(1000 + sessions.length), submittedAt: null, resultId: null, progress: { answers: [], flagged: [], index: 0 }, ...clone(d) }; sessions.push(s); return clone(s); },
    async findOne(f, _p, opts) { const list = sessions.filter(s => cmp(s, f)); if (opts?.sort) list.sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt)); return list[0] ? clone(list[0]) : null; },
    async findOneAndUpdate(f, c) { const s = sessions.find(x => cmp(x, f)); if (!s) return null; Object.assign(s, clone(c.$set)); return clone(s); },
    async updateOne(f, c) { const s = sessions.find(x => cmp(x, f)); if (s) Object.assign(s, clone(c.$set)); },
  };
  const TestResult = {
    create: async d => { const r = { _id: oid(2000 + results.length), createdAt: new Date(clock), ...clone(d) }; results.push(r); return r; },
    find: f => chain(clone(results.filter(r => cmp(r, f)))),
    findOne: f => chain(clone([...results].reverse().find(r => cmp(r, f)) || null)),
  };
  const subjects = [{ _id: S, name: 'Micro', courseId: course, level: 400, duration: 600 }];
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async id => [uid, other].includes(id) ? { _id: id, courseId: course, level: 400 } : null },
    Subject: { findById: async id => subjects.find(s => s._id === String(id)) || null, find: f => chain(subjects.filter(s => cmp(s, f))) },
    Topic: { findById: async id => String(id) === T ? { _id: T, subjectId: S, name: 'Bacteria' } : null, find: () => chain([{ _id: T, name: 'Bacteria' }]) },
    Question: { find: q => ({ select: () => ({ lean: async () => clone(questions.filter(x => (q._id ? q._id.$in.includes(x._id) : true))) }) }) },
    TestSession, TestResult, unlockBadges: async () => [], now: () => new Date(clock),
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tests`;
  const call = async (method, path, body, user = uid) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const key = id => questions.find(q => q._id === id).correctAnswer;
  return { call, sessions, results, key, advance: s => { clock = new Date(clock.getTime() + s * 1000); } };
}

test('progress saves and the test reopens with the same options, answers and flags', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  const [q0, q1] = s.body.questions;
  assert.equal((await f.call('PUT', `/${s.body.sessionId}/progress`, { answers: [{ questionId: q0._id, selectedAnswer: q0.options[2] }], flagged: [q1._id], index: 1 })).status, 200);
  f.advance(120);
  const r = await f.call('GET', `/${s.body.sessionId}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.questions.map(q => q.options), s.body.questions.map(q => q.options), 'same option order');
  assert.ok(r.body.questions.every(q => !('correctAnswer' in q)));
  assert.deepEqual(r.body.progress, { answers: [{ questionId: q0._id, selectedAnswer: q0.options[2] }], flagged: [q1._id], index: 1 });
  assert.equal(r.body.remaining, 600 - 120);
});

test('progress is validated and only the owner can read or save it', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  const q0 = s.body.questions[0];
  assert.equal((await f.call('PUT', `/${s.body.sessionId}/progress`, { answers: [{ questionId: q0._id, selectedAnswer: 'not an option' }] })).status, 400);
  assert.equal((await f.call('PUT', `/${s.body.sessionId}/progress`, { answers: [] }, other)).status, 404);
  assert.equal((await f.call('GET', `/${s.body.sessionId}`, null, other)).status, 404);
});

test('active test is offered with answered count and time left; not after submit or discard', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('GET', '/active')).body.active, null);
  const s = await f.call('POST', '/start', { topicId: T });
  const q0 = s.body.questions[0];
  await f.call('PUT', `/${s.body.sessionId}/progress`, { answers: [{ questionId: q0._id, selectedAnswer: q0.options[0] }] });
  f.advance(60);
  const a = (await f.call('GET', '/active')).body.active;
  assert.equal(a.sessionId, s.body.sessionId);
  assert.equal(a.answered, 1);
  assert.equal(a.total, 5);
  assert.equal(a.remaining, 540);
  assert.equal(a.topicName, 'Bacteria');
  await f.call('POST', `/${s.body.sessionId}/discard`);
  assert.equal((await f.call('GET', '/active')).body.active, null);
  assert.equal((await f.call('GET', `/${s.body.sessionId}`)).status, 409);
});

test('a test opened but never answered is not offered, even if newer', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  const q = s.body.questions[0];
  await f.call('PUT', `/${s.body.sessionId}/progress`, { answers: [{ questionId: q._id, selectedAnswer: q.options[0] }] });
  f.advance(5);
  await f.call('POST', '/start', { topicId: T }); // opened and left straight away
  assert.equal((await f.call('GET', '/active')).body.active.sessionId, s.body.sessionId);
});

test('a timed-out test with answers is still offered (to submit), one without answers is not', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  f.advance(700);
  assert.equal((await f.call('GET', '/active')).body.active, null);
  const s2 = await f.call('POST', '/start', { topicId: T });
  const q = s2.body.questions[0];
  await f.call('PUT', `/${s2.body.sessionId}/progress`, { answers: [{ questionId: q._id, selectedAnswer: q.options[1] }] });
  f.advance(700);
  const a = (await f.call('GET', '/active')).body.active;
  assert.equal(a.sessionId, s2.body.sessionId);
  assert.equal(a.remaining, 0);
  assert.ok(s.body.sessionId);
});

test('mistake bank: wrong answers go in, a later right answer takes them out', () => {
  const ans = (q, sel) => ({ questionId: q, selectedAnswer: sel, correctAnswer: 'ok', questionText: q + '?' });
  const bank = computeMistakeBank([
    { subjectId: S, topicId: T, createdAt: '2026-11-01', answers: [ans('A', 'no'), ans('B', 'no'), ans('C', null)] },
    { subjectId: S, topicId: T, createdAt: '2026-11-05', answers: [ans('A', 'ok'), ans('B', 'no')] },
  ]);
  assert.deepEqual(bank.map(q => q.questionId).sort(), ['B', 'C']);
  assert.equal(bank.find(q => q.questionId === 'B').timesWrong, 2);
});

test('mistakes endpoint and a mistakes test that does not count', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  const answers = s.body.questions.map((q, i) => ({ questionId: q._id, selectedAnswer: i < 3 ? f.key(q._id) : q.options.find(o => o !== f.key(q._id)) }));
  await f.call('POST', `/${s.body.sessionId}/submit`, { answers });
  const m = await f.call('GET', '/mistakes');
  assert.equal(m.body.total, 2);
  assert.deepEqual(m.body.subjects, [{ subjectId: S, name: 'Micro', count: 2 }]);
  assert.equal(m.body.items[0].topicName, 'Bacteria');

  const ms = await f.call('POST', '/start', { subjectId: S, mode: 'mistakes' });
  assert.equal(ms.status, 201);
  assert.equal(ms.body.mode, 'mistakes');
  assert.equal(ms.body.questions.length, 2);
  const fix = ms.body.questions.map(q => ({ questionId: q._id, selectedAnswer: f.key(q._id) }));
  const sub = await f.call('POST', `/${ms.body.sessionId}/submit`, { answers: fix });
  assert.equal(sub.body.score, 2);
  assert.equal(f.results.at(-1).mode, 'mistakes');
  assert.equal((await f.call('GET', '/mistakes')).body.total, 0, 'fixed mistakes leave the bank');
  assert.equal((await f.call('POST', '/start', { subjectId: S, mode: 'mistakes' })).status, 400);
});

test('review endpoint counts what is due today and a review test only serves due questions', async t => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T });
  const wrongTwo = s.body.questions.map((q, i) => ({ questionId: q._id, selectedAnswer: i < 2 ? q.options.find(o => o !== f.key(q._id)) : f.key(q._id) }));
  await f.call('POST', `/${s.body.sessionId}/submit`, { answers: wrongTwo });
  let r = await f.call('GET', '/review?tz=0');
  assert.equal(r.body.dueToday, 0, 'due tomorrow, not today');
  assert.equal(r.body.inSchedule, 2);
  assert.equal(r.body.week[1].count, 2);
  assert.equal((await f.call('POST', '/start', { subjectId: S, mode: 'review', tz: 0 })).status, 400);
  f.advance(26 * 3600);
  r = await f.call('GET', '/review?tz=0');
  assert.equal(r.body.dueToday, 2);
  assert.deepEqual(r.body.subjects, [{ subjectId: S, name: 'Micro', count: 2 }]);
  const rv = await f.call('POST', '/start', { subjectId: S, mode: 'review', tz: 0 });
  assert.equal(rv.status, 201);
  assert.equal(rv.body.mode, 'review');
  assert.equal(rv.body.questions.length, 2);
  const right = rv.body.questions.map(q => ({ questionId: q._id, selectedAnswer: f.key(q._id) }));
  await f.call('POST', `/${rv.body.sessionId}/submit`, { answers: right });
  assert.equal(f.results.at(-1).mode, 'review');
  r = await f.call('GET', '/review?tz=0');
  assert.equal(r.body.dueToday, 0, 'answered right, next due in 3 days');
  assert.equal(r.body.inSchedule, 2);
});
