const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createPqInsightRouter } = require('../routes/pqInsightRoutes');
const { createTestRouter } = require('../routes/testRoutes');
const { verifyUserToken, verifyAdminToken } = require('../middleware/authMiddleware');

process.env.JWT_SECRET = 'pq-insights-secret';
const oid = (n) => String(n).padStart(24, '0');
const clone = (v) => JSON.parse(JSON.stringify(v));

// A tiny in-memory stand-in for the Mongo queries these routes use.
function get(doc, path) { return path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc); }
function match(doc, filter = {}) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = get(doc, k);
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$in' in cond) return cond.$in.map(String).includes(String(v));
      if ('$exists' in cond) return (v !== undefined) === cond.$exists;
      if ('$lt' in cond) return v < cond.$lt;
    }
    return String(v ?? null) === String(cond ?? null);
  });
}
function chain(value) {
  const p = Promise.resolve(value);
  for (const m of ['select', 'sort', 'limit', 'lean', 'populate']) p[m] = () => chain(value);
  return p;
}
function model(rows) {
  return {
    rows,
    find: (f) => chain(clone(rows.filter((r) => match(r, f)))),
    findOne: (f) => chain(clone(rows.find((r) => match(r, f)) || null)),
    findById: (id) => chain(clone(rows.find((r) => String(r._id) === String(id)) || null)),
    distinct: async (field) => [...new Set(rows.map((r) => String(r[field])))],
    deleteMany: async (f) => { for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i], f)) rows.splice(i, 1); },
    insertMany: async (docs) => { for (const d of docs) rows.push({ _id: oid(9000 + rows.length), ...clone(d) }); },
  };
}

const course = oid(1), otherCourse = oid(2);
const OBGYN = oid(10), PQ = oid(11), OTHER_PQ = oid(12);
const IOL = oid(20), PPH = oid(21), ANAT = oid(22);

function world() {
  const users = [{ _id: oid(100), courseId: course, level: 500 }, { _id: oid(101), courseId: course, level: 400 }, { _id: oid(102), courseId: otherCourse, level: 500 }];
  const subjects = [
    { _id: OBGYN, name: 'OBGYN', courseId: course, level: 500, duration: 600 },
    { _id: PQ, name: 'PQ - OBGYN', courseId: course, level: 500, duration: 600 },
    { _id: OTHER_PQ, name: 'Elsewhere', courseId: otherCourse, level: 500, duration: 600 },
  ];
  const topics = [
    { _id: IOL, subjectId: OBGYN, name: 'Induction of labour' },
    { _id: PPH, subjectId: OBGYN, name: 'Postpartum haemorrhage' },
    { _id: ANAT, subjectId: OBGYN, name: 'Pelvic anatomy' },
  ];
  const questions = [
    ...Array.from({ length: 5 }, (_, i) => ({ _id: oid(300 + i), subjectId: PQ, topicId: oid(399), questionText: `IOL ${i}?`, options: ['A', 'B', 'C'], correctAnswer: 'A', explanation: 'A.' })),
    { _id: oid(310), subjectId: PQ, topicId: oid(399), questionText: 'PPH?', options: ['A', 'B'], correctAnswer: 'B', explanation: 'B.' },
    { _id: oid(320), subjectId: OTHER_PQ, topicId: oid(398), questionText: 'Other?', options: ['A', 'B'], correctAnswer: 'A', explanation: 'A.' },
  ];
  const papers = [
    { _id: oid(400), courseId: course, level: 500, subject: 'O&G', exam: 'End of posting', year: 2025, status: 'published' },
    { _id: oid(401), courseId: course, level: 500, subject: 'O&G', exam: 'MB examination', year: 2025, status: 'published' },
    { _id: oid(402), courseId: course, level: 500, subject: 'O&G', exam: 'Mid-posting', year: 2023, status: 'published' },
    { _id: oid(403), courseId: course, level: 500, subject: 'O&G', exam: 'Draft paper', year: 2024, status: 'draft' },
    { _id: oid(404), courseId: otherCourse, level: 500, subject: 'O&G', exam: 'Elsewhere', year: 2025, status: 'published' },
  ];
  const essays = [
    { _id: oid(500), paper: oid(400), order: 1, label: '1', answerSource: 'uploaded' },
    { _id: oid(501), paper: oid(401), order: 2, label: '2', answerSource: 'uploaded' },
    { _id: oid(502), paper: oid(401), order: 3, label: '3', answerSource: 'uploaded' },
    { _id: oid(503), paper: oid(402), order: 1, label: '1', answerSource: 'uploaded' },
    { _id: oid(504), paper: oid(402), order: 2, label: '2', answerSource: 'written', reviewed: false },
    { _id: oid(505), paper: oid(403), order: 1, label: '1', answerSource: 'uploaded' },
    { _id: oid(506), paper: oid(404), order: 1, label: '1', answerSource: 'uploaded' },
  ];
  const results = [];
  const M = {
    User: model(users), Subject: model(subjects), Topic: model(topics), Question: model(questions),
    EssayPaper: model(papers), EssayQuestion: model(essays), QuickReview: model([{ _id: oid(600), topicId: IOL, isPublished: true }]),
    TestResult: model(results), PqTag: model([]),
  };
  return M;
}

async function serve(t, M) {
  const sessions = [];
  const app = express();
  app.use(express.json());
  app.use('/api/pq-insights', createPqInsightRouter({ ...M, verifyUserToken, verifyAdminToken }));
  app.use('/api/tests', createTestRouter({
    User: { findById: async (id) => M.User.rows.find((u) => u._id === String(id)) || null },
    Subject: { findById: async (id) => M.Subject.rows.find((s) => s._id === String(id)) || null },
    Topic: { findById: async (id) => M.Topic.rows.find((s) => s._id === String(id)) || null },
    Question: { find: (q) => ({ select: () => ({ lean: async () => clone(M.Question.rows.filter((x) => match(x, q))) }) }) },
    TestSession: {
      async create(doc) { const s = { _id: oid(7000 + sessions.length), submittedAt: null, ...clone(doc) }; sessions.push(s); return clone(s); },
      async findOne(f) { const s = sessions.find((d) => match(d, f)); return s ? clone(s) : null; },
    },
    TestResult: { create: async (d) => d, findOne: () => chain(null), find: () => chain([]) },
    PqTag: M.PqTag,
    unlockBadges: async () => [],
  }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const admin = jwt.sign({ role: 'admin', adminId: 'primary-admin' }, process.env.JWT_SECRET);
  const as = (userId) => jwt.sign({ userId, role: 'user' }, process.env.JWT_SECRET);
  return { call, admin, as, sessions };
}

const tags = () => [
  ...[300, 301, 302, 303, 304].map((n) => ({ kind: 'mcq', itemId: oid(n), topicIds: [IOL] })),
  { kind: 'mcq', itemId: oid(310), topicIds: [PPH] },
  { kind: 'essay', itemId: oid(500), topicIds: [IOL] },
  { kind: 'essay', itemId: oid(501), topicIds: [IOL] },
  { kind: 'essay', itemId: oid(502), topicIds: [IOL, PPH] },
  { kind: 'essay', itemId: oid(503), topicIds: [IOL] },
  { kind: 'essay', itemId: oid(504), topicIds: [IOL] }, // answer not checked yet: hidden from students
  { kind: 'essay', itemId: oid(505), topicIds: [IOL] }, // draft paper: hidden from students
];

test('admin import checks topics and courses, and replaces an item\'s old tags', async (t) => {
  const M = world();
  const { call, admin, as } = await serve(t, M);
  const bad = await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: [{ kind: 'mcq', itemId: oid(300), topicIds: [oid(999)] }] }, admin);
  assert.equal(bad.status, 400);
  const tooMany = await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: [{ kind: 'mcq', itemId: oid(300), topicIds: [IOL, PPH, ANAT] }] }, admin);
  assert.equal(tooMany.status, 400, 'an MCQ gets at most 2 topics');
  assert.equal(M.PqTag.rows.length, 0);
  assert.equal((await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: tags() }, as(oid(100)))).status, 403, 'students cannot import');

  const r = await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: [...tags(), { kind: 'mcq', itemId: oid(320), topicIds: [IOL] }, { kind: 'essay', itemId: oid(506), topicIds: [IOL] }] }, admin);
  assert.equal(r.status, 200);
  assert.equal(r.body.items, 12);
  assert.equal(r.body.tags, 13);
  assert.deepEqual(r.body.skipped.map((s) => s.reason).sort(), ['essay paper is in another course', 'question is in another course']);

  const notes = await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: [{ kind: 'essay', itemId: oid(503), topicIds: [IOL, PPH, ANAT] }] }, admin);
  assert.equal(notes.status, 200, 'a short-notes essay question can get a topic per part');
  assert.equal(M.PqTag.rows.filter((x) => x.itemId === oid(503)).length, 3);
  const again = await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: [{ kind: 'essay', itemId: oid(502), topicIds: [PPH] }, { kind: 'mcq', itemId: oid(304), topicIds: [] }] }, admin);
  assert.equal(again.body.untagged, 1);
  assert.equal(M.PqTag.rows.filter((x) => x.itemId === oid(502)).length, 1, 'old tags replaced');
  assert.equal(M.PqTag.rows.filter((x) => x.itemId === oid(304)).length, 0);
  const sum = await call('GET', `/api/pq-insights/admin/summary?subjectId=${OBGYN}`, null, admin);
  assert.equal(sum.body.mcqs, 5);
  assert.equal(sum.body.essays, 6);
});

test('students see topics by essay papers, counting each paper once and only what they can open', async (t) => {
  const M = world();
  const { call, admin, as } = await serve(t, M);
  await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: tags() }, admin);
  M.TestResult.rows.push(
    { _id: oid(800), userId: oid(100), subjectId: PQ, createdAt: '2026-12-01', answers: [{ questionId: oid(300), selectedAnswer: 'B', correctAnswer: 'A' }, { questionId: oid(301), selectedAnswer: 'A', correctAnswer: 'A' }] },
    { _id: oid(801), userId: oid(100), subjectId: PQ, createdAt: '2026-12-02', answers: [{ questionId: oid(300), selectedAnswer: 'A', correctAnswer: 'A' }, { questionId: oid(302), selectedAnswer: 'C', correctAnswer: 'A' }] },
  );
  const list = await call('GET', '/api/pq-insights', null, as(oid(100)));
  assert.equal(list.status, 200);
  assert.equal(list.body.subject.name, 'OBGYN');
  assert.deepEqual(list.body.subjects.map((s) => s.name), ['OBGYN']);
  assert.deepEqual(list.body.years, [2023, 2025], 'draft papers and unchecked answers are left out');
  const [iol, pph] = list.body.topics;
  assert.equal(iol.name, 'Induction of labour');
  assert.equal(iol.papers, 3, 'two questions in one paper still count it once');
  assert.equal(iol.essayQuestions, 4);
  assert.equal(iol.mcqs, 5);
  assert.equal(iol.score, 67, 'latest answer per question: 300 right, 301 right, 302 wrong');
  assert.equal(iol.tried, 3);
  assert.equal(pph.name, 'Postpartum haemorrhage');
  assert.equal(pph.score, null);
  assert.equal(list.body.topics.length, 2, 'topics with nothing tagged are not listed');

  const lower = await call('GET', '/api/pq-insights', null, as(oid(101)));
  assert.deepEqual(lower.body.topics, [], 'a 400L student cannot open 500L insights');
  const outsider = await call('GET', `/api/pq-insights/topics/${IOL}`, null, as(oid(102)));
  assert.equal(outsider.status, 404);
});

test('a topic shows essay papers by year, the papers, and links to practise', async (t) => {
  const M = world();
  const { call, admin, as } = await serve(t, M);
  await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: tags() }, admin);
  const r = await call('GET', `/api/pq-insights/topics/${IOL}`, null, as(oid(100)));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.years, [{ year: 2023, papers: 1 }, { year: 2025, papers: 2 }]);
  assert.deepEqual(r.body.paperList.map((p) => `${p.year} ${p.exam} ${p.questions.length}`), ['2025 End of posting 1', '2025 MB examination 2', '2023 Mid-posting 1']);
  assert.equal(r.body.quickReview, true);
  assert.equal(r.body.latestEssayQuestionId, oid(500));
  assert.equal(r.body.mcqs, 5);
});

test('Start MCQs serves only the topic\'s past-question MCQs, and remembers the topic', async (t) => {
  const M = world();
  const { call, admin, as, sessions } = await serve(t, M);
  await call('POST', '/api/pq-insights/admin/tags', { subjectId: OBGYN, tags: tags() }, admin);
  const s = await call('POST', '/api/tests/start', { mode: 'insight', insightTopicId: IOL }, as(oid(100)));
  assert.equal(s.status, 201);
  assert.equal(s.body.mode, 'insight');
  assert.equal(s.body.subjectId, PQ);
  assert.deepEqual(s.body.insight, { topicId: IOL, name: 'Induction of labour' });
  assert.deepEqual(s.body.questions.map((q) => q._id).sort(), [300, 301, 302, 303, 304].map(oid));
  assert.ok(s.body.questions.every((q) => !('correctAnswer' in q)));
  assert.deepEqual(sessions[0].insight, { topicId: IOL, name: 'Induction of labour' });
  const resumed = await call('GET', `/api/tests/${s.body.sessionId}`, null, as(oid(100)));
  assert.deepEqual(resumed.body.insight, { topicId: IOL, name: 'Induction of labour' });

  const none = await call('POST', '/api/tests/start', { mode: 'insight', insightTopicId: ANAT }, as(oid(100)));
  assert.equal(none.status, 404);
  const lower = await call('POST', '/api/tests/start', { mode: 'insight', insightTopicId: IOL }, as(oid(101)));
  assert.equal(lower.status, 403, 'level access is still checked (as for any test)');
});
