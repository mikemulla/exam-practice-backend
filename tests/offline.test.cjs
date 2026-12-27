const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createOfflineRouter } = require('../routes/offlineRoutes');
const { perfectKey, explainPerfect } = require('../routes/leaderboardRoutes');
const { adFreeUntil } = require('../utils/adFree');

const oid = (n) => String(n).padStart(24, '0');
const uid = oid(1), course = oid(2), subj = oid(3);
const chain = (v) => { const p = Promise.resolve(v); for (const k of ['select', 'sort', 'limit', 'lean']) p[k] = () => chain(v); return p; };
const eq = (d, f) => Object.entries(f).every(([k, v]) => (v && typeof v === 'object' && !(v instanceof Date) ? ('$gte' in v ? d[k] >= v.$gte : '$in' in v ? v.$in.includes(d[k]) : true) : String(d[k]) === String(v)));
const model = (rows) => ({
  rows,
  find: (f = {}) => chain(rows.filter((d) => eq(d, f))),
  findOne: (f) => chain(rows.find((d) => eq(d, f)) || null),
  findById: (id) => chain(rows.find((d) => String(d._id) === String(id)) || null),
  countDocuments: async (f) => rows.filter((d) => eq(d, f)).length,
  updateOne: async (f, u) => { const d = rows.find((x) => eq(x, f)); if (d) Object.assign(d, u.$set); else rows.push({ ...f, ...u.$set, createdAt: new Date() }); },
  deleteOne: async (f) => { const i = rows.findIndex((d) => eq(d, f)); if (i >= 0) rows.splice(i, 1); },
  create: async (d) => { const x = { _id: oid(900 + rows.length), ...d }; rows.push(x); return x; },
});

async function setup(t, { paid = false } = {}) {
  const topics = [10, 11, 12, 13].map((n) => ({ _id: oid(n), name: `Topic ${n}`, subjectId: subj }));
  topics.push({ _id: oid(19), name: 'Other course', subjectId: oid(4) });
  const questions = topics.flatMap((tp, i) => [0, 1, 2, 3, 4].map((k) => ({
    _id: oid(100 + i * 10 + k), topicId: tp._id, questionText: `Q${k}?`, options: ['A', 'B', 'C'], correctAnswer: 'B', explanation: 'Because B.',
    ...(k === 0 ? { imageName: 'pic' } : {}), ...(k === 1 ? { imageSize: 1000, imageContentType: 'image/png' } : {}),
  })));
  const papers = [30, 31, 32, 33].map((n) => ({ _id: oid(n), courseId: course, status: 'published', subject: 'Paediatrics', exam: 'MB', year: 2000 + n, level: 500 }));
  const m = {
    User: model([{ _id: uid, courseId: course, level: 500 }]),
    Subject: model([{ _id: subj, name: 'PAEDS', courseId: course, level: 400, duration: 600 }, { _id: oid(4), name: 'LAW', courseId: oid(5), level: 100 }]),
    Topic: model(topics), Question: model(questions),
    QuestionImage: model([{ _id: oid(77), name: 'pic', size: 2000 }]),
    QuickReview: model([{ topicId: oid(10), isPublished: true, summary: 'Short', sections: [] }]),
    TestResult: model([]), OfflineSave: model([]),
    EssayPaper: model(papers),
    EssayQuestion: model(papers.flatMap((p, i) => [{ _id: oid(300 + i * 2), paper: p._id, order: 1, label: '1', text: 'Discuss', answer: { sections: [] }, bo: { simple: { text: 'x' }, exam: { points: [] } } }, { _id: oid(301 + i * 2), paper: p._id, order: 2, label: '2', text: 'Hidden', hidden: true, answer: {} }])),
    EssayProgress: model([{ user: uid, paper: oid(30), question: oid(300), read: true, points: 'mine', opened: ['simple'] }]),
  };
  const seen = [];
  const app = express(); app.use(express.json());
  app.use('/', createOfflineRouter({ ...m, adFreeUntil: async () => (paid ? new Date(Date.now() + 1e9) : null), authenticate: (req, _res, next) => { req.userId = uid; next(); }, afterResult: async (x) => { seen.push(x); } }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, path, body) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { http: res.status, ...(await res.json()) }; };
  return { m, call, seen };
}

test('saving a topic: everything needed offline, 3 free, swap to make room, no limit when paid', async (t) => {
  const { call } = await setup(t);
  const size = await call('GET', `/topics/${oid(10)}/size`);
  assert.deepEqual([size.questions, size.pictures, size.review], [5, 2, true]); assert.ok(size.bytes > 4000);
  const pack = await call('POST', `/topics/${oid(10)}`);
  assert.equal(pack.http, 200); assert.equal(pack.questions.length, 5); assert.equal(pack.review.subjectId.name, 'PAEDS');
  assert.equal(pack.questions[0].correctAnswer, 'B'); assert.equal(pack.questions[0].imageKey, oid(77)); assert.equal(pack.questions[1].hasImage, true);
  await call('POST', `/topics/${oid(11)}`); await call('POST', `/topics/${oid(12)}`);
  const full = await call('POST', `/topics/${oid(13)}`);
  assert.equal(full.http, 409); assert.equal(full.reason, 'limit'); assert.equal(full.saves.length, 3);
  assert.equal((await call('POST', `/topics/${oid(10)}`)).http, 200, 'saving one again is allowed');
  assert.equal((await call('POST', `/essays/${oid(30)}`)).http, 200, 'essay papers have their own 3');
  await call('DELETE', `/topics/${oid(11)}`);
  assert.equal((await call('POST', `/topics/${oid(13)}`)).http, 200);
  assert.equal((await call('POST', `/topics/${oid(19)}`)).http, 404, "another course's topic, and never 403");
  assert.equal((await call('POST', '/topics/nope')).http, 404);
  const paid = await setup(t, { paid: true });
  for (const n of [10, 11, 12, 13]) assert.equal((await paid.call('POST', `/topics/${oid(n)}`)).http, 200);
  assert.equal((await paid.call('GET', '/')).unlimited, true);
});

test("saving an essay paper: only visible questions, the student's points, and only Bo's explanations they opened", async (t) => {
  const { call } = await setup(t);
  const p = await call('POST', `/essays/${oid(30)}`);
  assert.equal(p.questions.length, 1); assert.equal(p.questions[0].progress.points, 'mine');
  assert.deepEqual(Object.keys(p.questions[0].progress.bo), ['simple']);
  for (const n of [31, 32]) await call('POST', `/essays/${oid(n)}`);
  assert.equal((await call('POST', `/essays/${oid(33)}`)).http, 409);
});

test('an offline test is marked here, saved once, dated when it was taken and kept off the leaderboard', async (t) => {
  const { call, m, seen } = await setup(t);
  const takenAt = new Date(Date.now() - 3 * 86400000).toISOString();
  const answers = [0, 1, 2, 3, 4].map((k) => ({ questionId: oid(100 + k), selectedAnswer: 'B' }));
  const body = { clientId: 'local-abcdef123456', topicId: oid(10), study: 'blind', answers, timeTaken: 200, takenAt, score: 0 };
  const a = await call('POST', '/results', body);
  assert.deepEqual([a.http, a.score, a.total], [201, 5, 5]);
  const again = await call('POST', '/results', body);
  assert.equal(again.resultId, a.resultId); assert.equal(m.TestResult.rows.length, 1); assert.equal(seen.length, 1);
  const r = m.TestResult.rows[0];
  assert.equal(r.mode, 'topic'); assert.equal(r.offline, true); assert.equal(r.createdAt.toISOString(), takenAt);
  assert.equal(perfectKey({ ...r, sessionId: null, legacyVerified: true }), null);
  assert.match(explainPerfect(r, new Map(), null).reason, /without internet/);
  // Part of the topic, an edited option, a question from elsewhere, a date in the future.
  const b = await call('POST', '/results', { ...body, clientId: 'local-second12345', takenAt: '2999-01-01', answers: [{ questionId: oid(100), selectedAnswer: 'A' }, { questionId: oid(101), selectedAnswer: 'old text' }, { questionId: oid(140), selectedAnswer: 'B' }, { questionId: oid(102), selectedAnswer: null }] });
  assert.deepEqual([b.score, b.total], [0, 2]); assert.equal(m.TestResult.rows[1].mode, 'short'); assert.ok(m.TestResult.rows[1].createdAt <= new Date());
  assert.equal((await call('POST', '/results', { ...body, clientId: 'x' })).http, 400);
  assert.equal((await call('POST', '/results', { ...body, clientId: 'local-third1234567', answers: [{ questionId: oid(140), selectedAnswer: 'B' }] })).http, 400);
});

test('ad-free time: test payments only count while the key is a test key', async () => {
  const asked = [];
  const Payment = { findOne: (f) => { asked.push(f); return chain({ grantedUntil: '2030-01-01' }); } };
  assert.ok(await adFreeUntil({ Payment, userId: uid, at: new Date('2027-01-01') }));
  assert.deepEqual(asked[0].mode, { $ne: 'test' });
  assert.equal(await adFreeUntil({ Payment, userId: uid, testMode: true, at: new Date('2031-01-01') }), null);
  assert.equal(asked[1].mode, undefined);
});
