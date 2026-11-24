const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTestRouter } = require('../routes/testRoutes');

process.env.JWT_SECRET = 'isolated-test-session-secret';
const uid = '111111111111111111111111';
const other = '999999999999999999999999';
const course = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const subjectId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const topicId = 'cccccccccccccccccccccccc';
const oid = n => String(n).padStart(24, '0');
const clone = v => structuredClone(v);

function makeQuestions(n) {
  return Array.from({ length: n }, (_, i) => ({
    _id: oid(500 + i), subjectId, topicId, questionText: `Q${i}?`,
    options: ['A' + i, 'B' + i, 'C' + i, 'D' + i], correctAnswer: 'C' + i, explanation: `Because C${i}.`,
  }));
}

async function fixture(t, { questionCount = 5, duration = 600 } = {}) {
  let clock = new Date('2026-11-24T10:00:00Z');
  const sessions = new Map(); const results = []; let badgeCalls = 0;
  const questions = makeQuestions(questionCount);
  const matches = (doc, filter) => Object.entries(filter).every(([k, v]) => String(doc[k] ?? null) === String(v ?? null));
  const TestSession = {
    async create(doc) { const _id = oid(sessions.size + 1000); const s = { _id, submittedAt: null, resultId: null, score: null, timeTaken: null, stopped: false, ...clone(doc) }; sessions.set(_id, s); return clone(s); },
    async findOne(filter) { const s = [...sessions.values()].find(d => matches(d, filter)); return s ? clone(s) : null; },
    async findOneAndUpdate(filter, change) { const s = [...sessions.values()].find(d => matches(d, filter)); if (!s) return null; Object.assign(s, clone(change.$set)); return clone(s); },
    async updateOne(filter, change) { const s = [...sessions.values()].find(d => matches(d, filter)); if (s) Object.assign(s, clone(change.$set)); },
  };
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async id => id === uid || id === other ? { _id: id, courseId: course, level: 400 } : null },
    Subject: { findById: async id => id === subjectId ? { _id: subjectId, courseId: course, level: 400, duration } : null },
    Topic: { findById: async id => id === topicId ? { _id: topicId, subjectId } : null },
    Question: { find: () => ({ select: () => ({ lean: async () => clone(questions) }) }) },
    TestSession,
    TestResult: { create: async doc => { const r = { _id: oid(2000 + results.length), ...clone(doc) }; results.push(r); return r; } },
    unlockBadges: async () => { badgeCalls++; return []; },
    now: () => new Date(clock),
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tests`;
  async function post(path, body = {}, user = uid) {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  return { post, questions, results, sessions, badgeCalls: () => badgeCalls, advance: s => { clock = new Date(clock.getTime() + s * 1000); } };
}

const allCorrect = (f, qs) => qs.map(q => ({ questionId: q._id, selectedAnswer: f.questions.find(x => x._id === q._id).correctAnswer }));

test('start never sends answers or explanations to the browser', async t => {
  const f = await fixture(t);
  const r = await f.post('/start', { subjectId });
  assert.equal(r.status, 201);
  assert.equal(r.body.questions.length, 5);
  for (const q of r.body.questions) {
    assert.equal(q.correctAnswer, undefined);
    assert.equal(q.explanation, undefined);
    assert.equal(q.options.length, 4);
  }
  assert.equal(r.body.duration, 600);
});

test('start requires login and the student\'s own course/level', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/start', { subjectId }, null)).status, 401);
  assert.equal((await f.post('/start', { subjectId: oid(42) })).status, 404);
  assert.equal((await f.post('/start', { subjectId: 'not-an-id' })).status, 400);
  assert.equal((await f.post('/start', { topicId })).status, 201);
});

test('random mode only gives the requested number of questions', async t => {
  const f = await fixture(t, { questionCount: 30 });
  const r = await f.post('/start', { subjectId, mode: 'random', limit: 10 });
  assert.equal(r.body.mode, 'random');
  assert.equal(r.body.questions.length, 10);
});

test('the server marks the test; a score sent by the browser is ignored', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const answers = body.questions.map((q, i) => ({ questionId: q._id, selectedAnswer: i < 2 ? f.questions.find(x => x._id === q._id).correctAnswer : q.options.find(o => o !== f.questions.find(x => x._id === q._id).correctAnswer) }));
  f.advance(90);
  const r = await f.post(`/${body.sessionId}/submit`, { answers, score: 5, total: 5, timeTaken: 1 });
  assert.equal(r.status, 201);
  assert.equal(r.body.score, 2);
  assert.equal(r.body.total, 5);
  assert.equal(r.body.timeTaken, 90);
  assert.equal(r.body.review.length, 5);
  assert.ok(r.body.review.every(q => typeof q.correctAnswer === 'string' && q.explanation));
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].score, 2);
  assert.equal(f.results[0].answers.length, 5); // snapshot kept for the mistake tutor
});

test('unanswered questions count as wrong and total is always the full test', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const one = allCorrect(f, body.questions.slice(0, 1));
  const r = await f.post(`/${body.sessionId}/submit`, { answers: one });
  assert.equal(r.body.score, 1);
  assert.equal(r.body.total, 5);
  assert.equal(f.results[0].total, 5);
});

test('a perfect score needs every question in the session answered correctly', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const r = await f.post(`/${body.sessionId}/submit`, { answers: allCorrect(f, body.questions) });
  assert.equal(r.body.score, 5); assert.equal(r.body.total, 5);
  assert.equal(f.badgeCalls(), 1);
});

test('answers for questions outside the session, duplicates or invalid options are rejected', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const sid = body.sessionId; const q = body.questions[0];
  assert.equal((await f.post(`/${sid}/submit`, { answers: [{ questionId: oid(77), selectedAnswer: 'x' }] })).status, 400);
  assert.equal((await f.post(`/${sid}/submit`, { answers: [{ questionId: q._id, selectedAnswer: q.options[0] }, { questionId: q._id, selectedAnswer: q.options[1] }] })).status, 400);
  assert.equal((await f.post(`/${sid}/submit`, { answers: [{ questionId: q._id, selectedAnswer: 'made up' }] })).status, 400);
  assert.equal(f.results.length, 0);
});

test('a session can only be graded once; resubmitting returns the original result', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const first = await f.post(`/${body.sessionId}/submit`, { answers: [] });
  assert.equal(first.body.score, 0);
  const again = await f.post(`/${body.sessionId}/submit`, { answers: allCorrect(f, body.questions) });
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadySubmitted, true);
  assert.equal(again.body.score, 0);
  assert.equal(f.results.length, 1);
});

test('another student cannot submit someone else\'s session', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  assert.equal((await f.post(`/${body.sessionId}/submit`, { answers: [] }, other)).status, 404);
  assert.equal((await f.post('/not-an-id/submit', { answers: [] })).status, 400);
});

test('stopping a test shows corrections but saves no result or badge', async t => {
  const f = await fixture(t);
  const { body } = await f.post('/start', { subjectId });
  const r = await f.post(`/${body.sessionId}/submit`, { answers: allCorrect(f, body.questions), stopped: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.stopped, true);
  assert.equal(r.body.resultId, null);
  assert.equal(r.body.review.length, 5);
  assert.equal(f.results.length, 0);
  assert.equal(f.badgeCalls(), 0);
});

test('time taken is measured by the server and capped at duration + grace', async t => {
  const f = await fixture(t, { duration: 300 });
  const { body } = await f.post('/start', { subjectId });
  f.advance(10000);
  const r = await f.post(`/${body.sessionId}/submit`, { answers: [] });
  assert.equal(r.body.timeTaken, 420);
});
