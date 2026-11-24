const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTestRouter } = require('../routes/testRoutes');
const { perfectKey } = require('../routes/leaderboardRoutes');

process.env.JWT_SECRET = 'isolated-retry-secret';
const uid = '111111111111111111111111';
const other = '999999999999999999999999';
const course = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const subjectId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const topicId = 'cccccccccccccccccccccccc';
const oid = n => String(n).padStart(24, '0');
const clone = v => structuredClone(v);

function chain(value) {
  const p = Promise.resolve(value);
  p.select = () => chain(value); p.sort = () => chain(value); p.lean = () => chain(value);
  return p;
}

async function fixture(t) {
  const questions = Array.from({ length: 6 }, (_, i) => ({ _id: oid(500 + i), subjectId, topicId, questionText: `Q${i}?`, options: ['A' + i, 'B' + i, 'C' + i], correctAnswer: 'C' + i, explanation: `C${i}.` }));
  const sessions = new Map(); const results = []; const badgeCalls = [];
  const matches = (doc, f) => Object.entries(f).every(([k, v]) => String(doc[k] ?? null) === String(v ?? null));
  const TestSession = {
    async create(doc) { const _id = oid(1000 + sessions.size); const s = { _id, submittedAt: null, resultId: null, ...clone(doc) }; sessions.set(_id, s); return clone(s); },
    async findOne(f) { const s = [...sessions.values()].find(d => matches(d, f)); return s ? clone(s) : null; },
    async findOneAndUpdate(f, c) { const s = [...sessions.values()].find(d => matches(d, f)); if (!s) return null; Object.assign(s, clone(c.$set)); return clone(s); },
    async updateOne(f, c) { const s = [...sessions.values()].find(d => matches(d, f)); if (s) Object.assign(s, clone(c.$set)); },
  };
  const TestResult = {
    create: async doc => { const r = { _id: oid(2000 + results.length), createdAt: new Date(Date.now() + results.length), ...clone(doc) }; results.push(r); return r; },
    findOne: f => {
      const found = [...results].reverse().find(r => Object.entries(f).every(([k, v]) => String(r[k] ?? null) === String(v ?? null)));
      return chain(found ? clone(found) : null);
    },
  };
  const Question = { find: q => ({ select: () => ({ lean: async () => clone(q._id ? questions.filter(x => q._id.$in.includes(x._id)) : questions) }) }) };
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async id => [uid, other].includes(id) ? { _id: id, courseId: course, level: 400 } : null },
    Subject: { findById: async id => String(id) === subjectId ? { _id: subjectId, courseId: course, level: 400, duration: 600 } : null },
    Topic: { findById: async id => String(id) === topicId ? { _id: topicId, subjectId } : null },
    Question, TestSession, TestResult,
    unlockBadges: async args => { badgeCalls.push(args); return []; },
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tests`;
  const post = async (path, body, user = uid) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  // Take a topic test, getting the first `right` questions (in served order) correct.
  async function takeTopic(right) {
    const s = await post('/start', { topicId });
    const answers = s.body.questions.map((q, i) => ({ questionId: q._id, selectedAnswer: i < right ? questions.find(x => x._id === q._id).correctAnswer : q.options.find(o => !o.startsWith('C')) }));
    const sub = await post(`/${s.body.sessionId}/submit`, { answers });
    return { start: s, sub, answers };
  }
  return { post, takeTopic, results, badgeCalls, questions };
}

test('retry serves only the questions I got wrong, without answers', async t => {
  const f = await fixture(t);
  const first = await f.takeTopic(4);
  assert.equal(first.sub.body.score, 4);
  const wrongIds = first.answers.slice(4).map(a => a.questionId).sort();
  const r = await f.post('/start', { retryOf: first.sub.body.resultId });
  assert.equal(r.status, 201);
  assert.equal(r.body.mode, 'retry');
  assert.equal(r.body.topicId, topicId);
  assert.deepEqual(r.body.questions.map(q => q._id).sort(), wrongIds);
  assert.ok(r.body.questions.every(q => !('correctAnswer' in q) && !('explanation' in q)));
});

test('cannot retry another student\'s result', async t => {
  const f = await fixture(t);
  const first = await f.takeTopic(2);
  const r = await f.post('/start', { retryOf: first.sub.body.resultId }, other);
  assert.equal(r.status, 404);
});

test('retry of a perfect test is refused, and bad ids are rejected', async t => {
  const f = await fixture(t);
  const first = await f.takeTopic(6);
  assert.equal((await f.post('/start', { retryOf: first.sub.body.resultId })).status, 400);
  assert.equal((await f.post('/start', { retryOf: 'nope' })).status, 400);
});

test('retry results are saved as retry mode and never count for leaderboard or perfect badge', async t => {
  const f = await fixture(t);
  const first = await f.takeTopic(3);
  const r = await f.post('/start', { retryOf: first.sub.body.resultId });
  const answers = r.body.questions.map(q => ({ questionId: q._id, selectedAnswer: f.questions.find(x => x._id === q._id).correctAnswer }));
  const sub = await f.post(`/${r.body.sessionId}/submit`, { answers });
  assert.equal(sub.body.score, 3);
  const saved = f.results.at(-1);
  assert.equal(saved.mode, 'retry');
  assert.equal(f.badgeCalls.at(-1).mode, 'retry');
  assert.equal(perfectKey({ ...saved, sessionId: saved.sessionId }), null);
  assert.equal(sub.body.previous, null);
});

test('submit reports my previous score on the same test', async t => {
  const f = await fixture(t);
  const first = await f.takeTopic(2);
  assert.equal(first.sub.body.previous, null);
  const second = await f.takeTopic(5);
  assert.equal(second.sub.body.previous.score, 2);
  assert.equal(second.sub.body.previous.total, 6);
});

test('perfect-score badge rule ignores retry tests', () => {
  const { BADGES } = require('../utils/badges');
  const perfect = BADGES.find(b => b.key === 'perfect_score');
  assert.equal(perfect.check({ score: 5, total: 5, mode: 'topic' }), true);
  assert.equal(perfect.check({ score: 5, total: 5, mode: 'retry' }), false);
});

test('older results without saved answers cannot be retried', async t => {
  const f = await fixture(t);
  f.results.push({ _id: oid(7777), userId: uid, subjectId, topicId, score: 1, total: 5, mode: 'topic' });
  const r = await f.post('/start', { retryOf: oid(7777) });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /older test/);
});
