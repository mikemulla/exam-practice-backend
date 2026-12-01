const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'isolated-quick-review-secret';
const QuickReview = require('../models/QuickReview');
const Subject = require('../models/Subject');
const User = require('../models/User');
const { explainPerfect } = require('../routes/leaderboardRoutes');
const { getResultsVersion } = require('../utils/resultsVersion');

const oid = n => String(n).padStart(24, '0');
const MED = oid(1), LAW = oid(2);
const users = { [oid(11)]: { _id: oid(11), courseId: MED, level: 200 }, [oid(12)]: { _id: oid(12), courseId: MED, level: 500 }, [oid(13)]: { _id: oid(13), courseId: LAW, level: 500 } };
const subjects = { [oid(21)]: { _id: oid(21), courseId: MED, level: 200, name: 'Anatomy' }, [oid(22)]: { _id: oid(22), courseId: MED, level: 500, name: 'Paediatrics' } };
const reviews = [
  { _id: oid(31), topicId: oid(41), subjectId: oid(21), isPublished: true, title: 'Brachial plexus' },
  { _id: oid(32), topicId: oid(42), subjectId: oid(22), isPublished: true, title: 'Severe malaria' },
];
// Stand-ins for the database calls these two routes make.
const q = value => { const p = Promise.resolve(value); for (const m of ['select', 'lean', 'populate', 'sort']) p[m] = () => p; return p; };
const withSubject = r => r && { ...r, topicId: { _id: r.topicId, name: 'Topic' }, subjectId: { ...subjects[r.subjectId], courseId: { _id: subjects[r.subjectId].courseId, name: 'Course' } } };
User.findById = id => q(users[String(id)] || null);
Subject.findById = id => q(subjects[String(id)] || null);
QuickReview.find = f => q(reviews.filter(r => r.subjectId === String(f.subjectId) && r.isPublished).map(withSubject));
QuickReview.findOne = f => q(withSubject(reviews.find(r => r.topicId === String(f.topicId) && r.isPublished)));

async function api(t) {
  const app = express();
  app.use('/api/quick-reviews', require('../routes/quickReviewRoutes'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  return async (user, path) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/quick-reviews${path}`, { headers: { Authorization: 'Bearer ' + jwt.sign({ userId: oid(user), role: 'user' }, process.env.JWT_SECRET) } });
    return { status: res.status, body: await res.json() };
  };
}

test('a 200L student cannot open 500L quick reviews by id', async t => {
  const get = await api(t);
  assert.equal((await get(11, `/subject/${oid(22)}`)).status, 403);
  assert.equal((await get(11, `/topic/${oid(42)}`)).status, 403);
  const own = await get(11, `/subject/${oid(21)}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.reviews.length, 1);
});

test('a 500L student can still revise 200L quick reviews', async t => {
  const get = await api(t);
  assert.equal((await get(12, `/subject/${oid(21)}`)).status, 200);
  const one = await get(12, `/topic/${oid(41)}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.review.title, 'Brachial plexus');
  assert.equal((await get(12, `/topic/${oid(42)}`)).status, 200);
});

test("students in another course can't open the reviews at all", async t => {
  const get = await api(t);
  assert.equal((await get(13, `/subject/${oid(21)}`)).status, 403);
  assert.equal((await get(13, `/topic/${oid(42)}`)).status, 403);
  assert.equal((await get(13, `/subject/${oid(99)}`)).status, 404);
});

test("a perfect score from another level is explained as not counting", () => {
  const classSubjects = new Set(['s500']);
  const at = new Date('2026-11-20T10:00:00Z');
  const revision = explainPerfect({ subjectId: 's200', topicId: 't1', mode: 'topic', score: 10, total: 10, sessionId: 'x', createdAt: at }, new Map(), null, classSubjects);
  assert.equal(revision.counted, false);
  assert.match(revision.reason, /another level/);
  const own = explainPerfect({ subjectId: 's500', topicId: 't2', mode: 'topic', score: 10, total: 10, sessionId: 'x', createdAt: at }, new Map(), null, classSubjects);
  assert.equal(own.counted, true);
  // Without a subject list (older callers) nothing changes.
  assert.equal(explainPerfect({ subjectId: 's200', topicId: 't1', mode: 'topic', score: 10, total: 10, sessionId: 'x', createdAt: at }, new Map(), null).counted, true);
});

test('moving up a class refreshes cached leaderboards', async t => {
  const saved = { _id: oid(12), courseId: MED, level: 400, save: async function () { return this; } };
  const real = User.findById;
  User.findById = () => { const p = Promise.resolve(saved); p.populate = () => p; p.select = () => p; return p; };
  t.after(() => { User.findById = real; });
  const app = express();
  app.use(express.json());
  app.use('/api/users', require('../routes/userAuthRoutes'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const before = getResultsVersion();
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/users/me/level`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: oid(12), role: 'user' }, process.env.JWT_SECRET) }, body: JSON.stringify({ level: 500 }) });
  assert.equal(res.status, 200);
  assert.equal(saved.level, 500);
  assert.equal(getResultsVersion(), before + 1);
});
