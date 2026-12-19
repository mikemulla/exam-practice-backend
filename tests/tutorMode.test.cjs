const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTestRouter } = require('../routes/testRoutes');
const { perfectKey, explainPerfect } = require('../routes/leaderboardRoutes');

process.env.JWT_SECRET = 'isolated-tutor-mode-secret';
const uid = '111111111111111111111111', other = '999999999999999999999999';
const course = 'aaaaaaaaaaaaaaaaaaaaaaaa', S = 'bbbbbbbbbbbbbbbbbbbbbbbb', T = 'cccccccccccccccccccccccc';
const oid = (n) => String(n).padStart(24, '0');
const clone = (v) => structuredClone(v);
const chain = (v) => { const p = Promise.resolve(v); ['select', 'sort', 'limit', 'lean', 'populate'].forEach((k) => (p[k] = () => p)); return p; };

function cmp(d, f) {
  return Object.entries(f).every(([k, v]) => {
    if (k === 'progress.answers.0') return (d.progress?.answers || []).length > 0;
    if (v && typeof v === 'object' && '$gte' in v) return new Date(d[k]) >= v.$gte;
    if (v && typeof v === 'object' && '$ne' in v) {
      const have = d[k];
      return Array.isArray(have) ? !have.map(String).includes(String(v.$ne)) : String(have ?? null) !== String(v.$ne);
    }
    return String(d[k] ?? null) === String(v ?? null);
  });
}
function setPath(obj, path, value) {
  const keys = path.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; }
  o[keys.at(-1)] = value;
}

async function fixture(t) {
  let clock = new Date('2026-12-19T10:00:00Z');
  const questions = Array.from({ length: 4 }, (_, i) => ({ _id: oid(500 + i), subjectId: S, topicId: T, questionText: `Q${i}?`, options: ['A' + i, 'B' + i, 'C' + i, 'D' + i], correctAnswer: 'C' + i, explanation: `Because C${i}.` }));
  const sessions = []; const results = [];
  const TestSession = {
    async create(d) { const s = { _id: oid(1000 + sessions.length), submittedAt: null, resultId: null, checked: [], study: 'blind', progress: { answers: [], flagged: [], index: 0 }, ...clone(d) }; sessions.push(s); return clone(s); },
    async findOne(f) { const s = sessions.find((x) => cmp(x, f)); return s ? clone(s) : null; },
    async findOneAndUpdate(f, c) { const s = sessions.find((x) => cmp(x, f)); if (!s) return null; Object.assign(s, clone(c.$set)); return clone(s); },
    async updateOne(f, c) {
      const s = sessions.find((x) => cmp(x, f));
      if (!s) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(c.$set || {})) setPath(s, k, clone(v));
      for (const [k, v] of Object.entries(c.$push || {})) s[k] = [...(s[k] || []), v];
      return { modifiedCount: 1 };
    },
  };
  const TestResult = {
    create: async (d) => { const r = { _id: oid(2000 + results.length), createdAt: new Date(clock), ...clone(d) }; results.push(r); return r; },
    find: (f) => chain(clone(results.filter((r) => cmp(r, f)))),
    findOne: (f) => chain(clone([...results].reverse().find((r) => cmp(r, f)) || null)),
  };
  const subjects = [{ _id: S, name: 'Physiology', courseId: course, level: 200, duration: 600 }];
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async (id) => ([uid, other].includes(String(id)) ? { _id: id, courseId: course, level: 200 } : null) },
    Subject: { findById: async (id) => subjects.find((s) => s._id === String(id)) || null, find: (f) => chain(subjects.filter((s) => cmp(s, f))) },
    Topic: { findById: async (id) => (String(id) === T ? { _id: T, subjectId: S, name: 'Nerve and muscle' } : null), find: () => chain([]) },
    Question: { find: () => ({ select: () => ({ lean: async () => clone(questions) }) }) },
    TestSession, TestResult, unlockBadges: async () => [], now: () => new Date(clock),
  }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tests`;
  const call = async (method, path, body, user = uid) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const right = (q) => q.options.find((o) => o.startsWith('C'));
  const wrong = (q) => q.options.find((o) => o.startsWith('A'));
  return { call, sessions, results, right, wrong, advance: (s) => { clock = new Date(clock.getTime() + s * 1000); } };
}

test('Tutor mode: no timer, answers stay hidden until each is checked', async (t) => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T, study: 'tutor' });
  assert.equal(s.status, 201);
  assert.equal(s.body.study, 'tutor');
  assert.equal(s.body.duration, 86400, 'no timer: the session lasts its whole lifetime');
  assert.ok(s.body.questions.every((q) => !('correctAnswer' in q) && !('explanation' in q)));
  const blind = await f.call('POST', '/start', { topicId: T });
  assert.equal(blind.body.study, 'blind');
  assert.equal(blind.body.duration, 600);
  assert.equal((await f.call('POST', '/start', { topicId: T, study: 'nonsense' })).body.study, 'blind');
});

test('Tutor mode: checking reveals one answer and locks it', async (t) => {
  const f = await fixture(t);
  const s = await f.call('POST', '/start', { topicId: T, study: 'tutor' });
  const id = s.body.sessionId;
  const [q0, q1, q2] = s.body.questions;

  const c0 = await f.call('POST', `/${id}/check`, { questionId: q0._id, selectedAnswer: f.wrong(q0) });
  assert.equal(c0.status, 200);
  assert.equal(c0.body.isCorrect, false);
  assert.equal(c0.body.correctAnswer, f.right(q0));
  assert.match(c0.body.explanation, /Because C/);

  // A second check with another answer can't change it.
  const again = await f.call('POST', `/${id}/check`, { questionId: q0._id, selectedAnswer: f.right(q0) });
  assert.equal(again.body.selectedAnswer, f.wrong(q0));
  assert.equal(again.body.isCorrect, false);

  const c1 = await f.call('POST', `/${id}/check`, { questionId: q1._id, selectedAnswer: f.right(q1) });
  assert.equal(c1.body.isCorrect, true);

  // Saving progress can't change a checked answer either, but unchecked ones save as usual.
  await f.call('PUT', `/${id}/progress`, { answers: [{ questionId: q0._id, selectedAnswer: f.right(q0) }, { questionId: q1._id, selectedAnswer: f.right(q1) }, { questionId: q2._id, selectedAnswer: f.right(q2) }], index: 2 });
  const r = await f.call('GET', `/${id}`);
  assert.equal(r.body.study, 'tutor');
  const saved = Object.fromEntries(r.body.progress.answers.map((a) => [a.questionId, a.selectedAnswer]));
  assert.equal(saved[q0._id], f.wrong(q0), 'locked answer kept');
  assert.equal(saved[q2._id], f.right(q2), 'unchecked answer saved');
  assert.deepEqual(r.body.revealed.map((x) => x.questionId).sort(), [q0._id, q1._id].sort(), 'reopened test shows what was checked');
  assert.ok(r.body.questions.every((q) => !('correctAnswer' in q)), 'unchecked questions stay hidden');

  // Submitting can't change a checked answer; a slow Tutor test isn't cut short by a timer.
  f.advance(2 * 3600);
  const sub = await f.call('POST', `/${id}/submit`, { answers: [{ questionId: q0._id, selectedAnswer: f.right(q0) }, { questionId: q1._id, selectedAnswer: f.right(q1) }, { questionId: q2._id, selectedAnswer: f.right(q2) }] });
  assert.equal(sub.status, 201);
  assert.equal(sub.body.study, 'tutor');
  assert.equal(sub.body.score, 2, 'q0 stays wrong, q1 and q2 right');
  assert.equal(sub.body.timeTaken, 7200);
  assert.equal(f.results.at(-1).study, 'tutor');
});

test('Tutor mode: checking is refused for Blind tests, bad answers and other students', async (t) => {
  const f = await fixture(t);
  const blind = await f.call('POST', '/start', { topicId: T });
  const q = blind.body.questions[0];
  assert.equal((await f.call('POST', `/${blind.body.sessionId}/check`, { questionId: q._id, selectedAnswer: f.right(q) })).status, 400);
  const tutor = await f.call('POST', '/start', { topicId: T, study: 'tutor' });
  const tq = tutor.body.questions[0];
  assert.equal((await f.call('POST', `/${tutor.body.sessionId}/check`, { questionId: tq._id, selectedAnswer: 'not an option' })).status, 400);
  assert.equal((await f.call('POST', `/${tutor.body.sessionId}/check`, { questionId: tq._id, selectedAnswer: f.right(tq) }, other)).status, 404);
  assert.equal((await f.call('POST', `/${tutor.body.sessionId}/check`, { questionId: oid(42), selectedAnswer: 'x' })).status, 400);
  await f.call('POST', `/${tutor.body.sessionId}/submit`, { answers: [] });
  assert.equal((await f.call('POST', `/${tutor.body.sessionId}/check`, { questionId: tq._id, selectedAnswer: f.right(tq) })).status, 409);
});

test('Tutor mode results never count on the leaderboard', () => {
  const at = new Date('2026-12-19T10:00:00Z');
  const perfect = { userId: uid, subjectId: S, topicId: T, mode: 'topic', score: 10, total: 10, sessionId: oid(1), createdAt: at };
  assert.ok(perfectKey(perfect), 'a Blind perfect score counts');
  assert.equal(perfectKey({ ...perfect, study: 'tutor' }), null);
  const why = explainPerfect({ ...perfect, study: 'tutor' }, new Map(), null);
  assert.equal(why.counted, false);
  assert.match(why.reason, /Tutor mode/);
});
