const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createReportRouter, computeInsights } = require('../routes/reportRoutes');

process.env.JWT_SECRET = 'isolated-report-secret';
const oid = n => String(n).padStart(24, '0');
const course = oid(1), otherCourse = oid(2), S = oid(10), S2 = oid(11), T = oid(20);
const Q1 = oid(100), Q2 = oid(101), QX = oid(102);

async function fixture(t) {
  const reports = [];
  const questions = [
    { _id: Q1, subjectId: S, topicId: T, questionText: 'Q1?', options: ['a', 'b', 'c'], correctAnswer: 'a', explanation: 'e' },
    { _id: Q2, subjectId: S, topicId: T, questionText: 'Q2?', options: ['a', 'b'], correctAnswer: 'b', explanation: 'e' },
    { _id: QX, subjectId: S2, topicId: T, questionText: 'other course', options: ['a', 'b'], correctAnswer: 'a', explanation: 'e' },
  ];
  const match = (d, f) => Object.entries(f).every(([k, v]) => {
    if (v && typeof v === 'object' && '$gte' in v) return d[k] >= v.$gte;
    if (v && typeof v === 'object' && '$in' in v) return v.$in.map(String).includes(String(d[k]));
    return String(d[k]) === String(v);
  });
  const lean = v => { const p = Promise.resolve(v); p.lean = () => p; p.sort = () => p; p.limit = () => p; p.select = () => p; p.populate = () => p; return p; };
  const QuestionReport = {
    findOne: async f => reports.find(r => match(r, f)) || null,
    updateOne: async (f, c) => { const r = reports.find(x => match(x, f)); if (r) Object.assign(r, c.$set); },
    countDocuments: async f => reports.filter(r => match(r, f)).length,
    create: async d => { const r = { _id: oid(5000 + reports.length), status: 'open', createdAt: new Date(), ...d }; reports.push(r); return r; },
    find: f => lean(reports.filter(r => match(r, f))),
    updateMany: async (f, c) => {
      const { status, ...rest } = f; let n = 0;
      for (const r of reports) if (match(r, rest) && (typeof status === 'string' ? r.status === status : status.$in.includes(r.status))) { Object.assign(r, c.$set); n++; }
      return { modifiedCount: n };
    },
  };
  const app = express(); app.use(express.json());
  app.use('/api/reports', createReportRouter({
    User: { findById: async id => ({ [oid(1)]: { _id: oid(1), courseId: course, level: 400 }, [oid(2)]: { _id: oid(2), courseId: course, level: 400 } })[id] || null },
    Subject: { findById: async id => ({ [S]: { _id: S, courseId: course, level: 400 }, [S2]: { _id: S2, courseId: otherCourse, level: 400 } })[String(id)] || null },
    Question: { findById: async id => questions.find(q => q._id === id) || null, find: f => lean(questions.filter(q => f._id.$in.includes(q._id))) },
    QuestionReport,
    TestResult: { find: () => lean([]) },
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/reports`;
  const call = async (method, path, body, who = { userId: oid(1), role: 'user' }) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: 'Bearer ' + jwt.sign(who, process.env.JWT_SECRET) } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { call, reports };
}
const admin = { adminId: oid(999), role: 'admin' };

test('a student can report a question once; a second report updates it', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('POST', '/', { questionId: Q1, reason: 'wrong_answer', message: 'B is right' })).status, 201);
  const again = await f.call('POST', '/', { questionId: Q1, reason: 'typo', message: 'typo too' });
  assert.equal(again.status, 200);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].reason, 'typo');
});

test('reports are validated and limited to the student\'s own course', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('POST', '/', { questionId: Q1, reason: 'nonsense' })).status, 400);
  assert.equal((await f.call('POST', '/', { questionId: Q1, reason: 'other', message: '' })).status, 400);
  assert.equal((await f.call('POST', '/', { questionId: QX, reason: 'typo' })).status, 404);
  assert.equal((await f.call('POST', '/', { questionId: Q1, reason: 'typo' }, null)).status, 401);
});

test('daily report limit', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 20; i++) f.reports.push({ _id: oid(7000 + i), userId: oid(1), questionId: oid(300 + i), status: 'resolved', createdAt: new Date() });
  assert.equal((await f.call('POST', '/', { questionId: Q1, reason: 'typo' })).status, 429);
});

test('students cannot use admin routes; admin sees grouped reports without names', async t => {
  const f = await fixture(t);
  await f.call('POST', '/', { questionId: Q1, reason: 'wrong_answer', message: 'Should be B' });
  await f.call('POST', '/', { questionId: Q1, reason: 'unclear' }, { userId: oid(2), role: 'user' });
  await f.call('POST', '/', { questionId: Q2, reason: 'typo' });
  assert.equal((await f.call('GET', '/admin')).status, 403);
  const r = await f.call('GET', '/admin', null, admin);
  assert.equal(r.status, 200);
  assert.equal(r.body.openCount, 3);
  assert.equal(r.body.items[0].questionId, Q1);
  assert.equal(r.body.items[0].count, 2);
  assert.deepEqual(r.body.items[0].reasons, { wrong_answer: 1, unclear: 1 });
  assert.equal(r.body.items[0].question.questionText, 'Q1?');
  assert.ok(!JSON.stringify(r.body).includes(oid(2)), 'no reporter ids');
});

test('admin can resolve all open reports on a question', async t => {
  const f = await fixture(t);
  await f.call('POST', '/', { questionId: Q1, reason: 'typo' });
  await f.call('POST', '/', { questionId: Q1, reason: 'typo' }, { userId: oid(2), role: 'user' });
  const r = await f.call('PATCH', `/admin/question/${Q1}`, { status: 'resolved', note: 'Fixed the key' }, admin);
  assert.equal(r.body.updated, 2);
  assert.ok(f.reports.every(x => x.status === 'resolved' && x.adminNote === 'Fixed the key' && x.closedAt));
  assert.equal((await f.call('PATCH', `/admin/question/${Q1}`, { status: 'resolved' })).status, 403);
});

test('insights: correct rate, strong students missing it, popular wrong answer', () => {
  const ans = (q, sel, key = 'a') => ({ questionId: q, selectedAnswer: sel, correctAnswer: key });
  const results = [];
  // 6 strong students: all answer Q1 "b" (key says "a") -> suspicious key
  for (let i = 0; i < 6; i++) results.push({ score: 9, total: 10, answers: [ans('Q1', 'b'), ans('Q2', 'a')] });
  // 4 weak students
  for (let i = 0; i < 4; i++) results.push({ score: 2, total: 10, answers: [ans('Q1', 'c'), ans('Q2', null)] });
  results.push({ score: 1, total: 1, mode: 'retry', answers: [ans('Q1', 'a')] }); // ignored
  const rows = computeInsights(results);
  const q1 = rows.find(r => r.questionId === 'Q1');
  assert.equal(q1.attempts, 10);
  assert.equal(q1.correctRate, 0);
  assert.equal(q1.topWrongRate, 100);
  assert.equal(q1.commonWrong, 'b');
  assert.equal(q1.commonWrongRate, 60);
  assert.deepEqual(q1.flags, ['top_students_miss', 'popular_wrong_answer', 'very_hard']);
  const q2 = rows.find(r => r.questionId === 'Q2');
  assert.equal(q2.correctRate, 60);
  assert.equal(q2.skippedRate, 40);
  assert.deepEqual(q2.flags, []);
  assert.equal(rows[0].questionId, 'Q1');
});

test('insights ignore questions with too few attempts', () => {
  const rows = computeInsights([{ score: 1, total: 1, answers: [{ questionId: 'Q', selectedAnswer: 'a', correctAnswer: 'a' }] }]);
  assert.equal(rows.length, 0);
});
