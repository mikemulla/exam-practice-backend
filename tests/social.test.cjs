const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { reserveTutorQuota } = require('../utils/tutorQuota');
const { rewardInvite, ensureInviteCode, cleanCode, shortName } = require('../utils/invites');
const { createAfterResult, gridFor, cleanChallengeCode } = require('../utils/challenges');
const { createChallengeRouter } = require('../routes/challengeRoutes');

process.env.JWT_SECRET = 'isolated-social-test-secret';
const oid = n => String(n).padStart(24, '0');
const clone = v => structuredClone(v);
const get = (doc, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), doc);
// Tiny in-memory stand-in for the Mongo filters these features use.
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    const have = get(doc, key);
    if (want && typeof want === 'object' && !Array.isArray(want) && !(want instanceof Date)) {
      if ('$ne' in want) {
        if (key === 'attempts.userId') return !(doc.attempts || []).some(a => String(a.userId) === String(want.$ne));
        return String(have ?? null) !== String(want.$ne ?? null);
      }
      if ('$gte' in want) return have != null && new Date(have) >= new Date(want.$gte);
      if ('$gt' in want) return Number(have) > want.$gt;
      if ('$lt' in want) return Number(have ?? 0) < want.$lt;
      if ('$exists' in want) return (have !== undefined) === want.$exists;
      if ('$in' in want) return want.$in.map(String).includes(String(have));
    }
    return String(have ?? null) === String(want ?? null);
  });
}
function apply(doc, change) {
  Object.assign(doc, clone(change.$set || {}));
  for (const [k, v] of Object.entries(change.$inc || {})) doc[k] = Number(doc[k] || 0) + v;
  for (const [k, v] of Object.entries(change.$push || {})) (doc[k] = doc[k] || []).push(clone(v));
}
function collection(docs = [], unique = []) {
  const chain = value => { const p = Promise.resolve(value); p.select = () => chain(value); p.lean = () => chain(value); p.sort = () => chain(value); p.limit = () => chain(value); return p; };
  const api = {
    docs,
    findById: id => chain(clone(docs.find(d => String(d._id) === String(id)) || null)),
    findOne: filter => chain(clone(docs.find(d => matches(d, filter)) || null)),
    find: filter => chain(clone(docs.filter(d => matches(d, filter)))),
    async countDocuments(filter) { return docs.filter(d => matches(d, filter)).length; },
    async create(doc) {
      for (const field of unique) if (docs.some(d => String(d[field]) === String(doc[field]))) throw Object.assign(new Error('dup'), { code: 11000 });
      const saved = { _id: oid(docs.length + 7000), attempts: [], ...clone(doc) };
      docs.push(saved);
      return Object.assign(clone(saved), { save: async function () { Object.assign(docs.find(d => d._id === saved._id), clone(this)); } });
    },
    async findOneAndUpdate(filter, change, options = {}) {
      let doc = docs.find(d => matches(d, filter));
      if (!doc && options.upsert) { doc = { _id: filter._id, count: 0 }; docs.push(doc); }
      if (!doc) return null;
      for (const field of unique) if (change.$set?.[field] && docs.some(d => d !== doc && d[field] === change.$set[field])) throw Object.assign(new Error('dup'), { code: 11000 });
      apply(doc, change);
      return clone(doc);
    },
    async updateOne(filter, change, options = {}) {
      let doc = docs.find(d => matches(d, filter));
      if (!doc && options.upsert) { doc = { ...clone(change.$setOnInsert) }; docs.push(doc); return {}; }
      if (doc) apply(doc, change);
      return {};
    },
  };
  return api;
}

test('invite codes are tidy, unique and shown with short names', async () => {
  assert.equal(cleanCode(' ada42 '), 'ADA42');
  assert.equal(cleanCode('ad'), null);
  assert.equal(shortName('chidi emeka okafor'), 'Chidi O.');
  const User = collection([{ _id: oid(1), fullName: 'Ada Obi', inviteCode: 'ADA10' }, { _id: oid(2), fullName: 'Ada Eze' }], ['inviteCode']);
  const code = await ensureInviteCode(User, oid(2), 'Ada Eze', undefined);
  assert.match(code, /^ADA\d{2,4}$/);
  assert.notEqual(code, 'ADA10');
  assert.equal(await ensureInviteCode(User, oid(2), 'Ada Eze', code), code);
});

test('the invite reward is paid once, to both students, after the first test', async () => {
  const User = collection([
    { _id: oid(1), fullName: 'Ada Obi', tutorBonus: 0, invitedBy: null, inviteRewardedAt: null },
    { _id: oid(2), fullName: 'Chidi Okafor', tutorBonus: 0, invitedBy: oid(1), inviteRewardedAt: null },
    { _id: oid(3), fullName: 'Tolu Bello', tutorBonus: 0, invitedBy: null, inviteRewardedAt: null },
  ]);
  const Badge = collection();
  const first = await rewardInvite({ User, Badge }, oid(2));
  assert.deepEqual(first, { amount: 3, inviterName: 'Ada' });
  assert.equal(User.docs[0].tutorBonus, 3);
  assert.equal(User.docs[1].tutorBonus, 3);
  assert.equal(await rewardInvite({ User, Badge }, oid(2)), null, 'second test pays nothing');
  assert.equal(await rewardInvite({ User, Badge }, oid(3)), null, 'students without an invite get nothing');
  assert.equal(User.docs[0].tutorBonus, 3);
  assert.equal(Badge.docs.length, 0);
  for (const n of [4, 5]) { User.docs.push({ _id: oid(n), fullName: 'Friend ' + n, tutorBonus: 0, invitedBy: oid(1), inviteRewardedAt: null }); await rewardInvite({ User, Badge }, oid(n)); }
  assert.equal(User.docs[0].tutorBonus, 9);
  assert.equal(Badge.docs[0].key, 'recruiter', 'third friend earns the Recruiter badge');
});

test('an inviter earns credits for at most 5 friends in any 30 days; the friends always get theirs', async () => {
  const User = collection([{ _id: oid(1), fullName: 'Ada Obi', tutorBonus: 0, invitedBy: null, inviteRewardedAt: null }]);
  const Badge = collection();
  const day = new Date('2026-12-01T10:00:00Z');
  for (let n = 2; n <= 8; n++) {
    User.docs.push({ _id: oid(n), fullName: 'Friend ' + n, tutorBonus: 0, invitedBy: oid(1), inviteRewardedAt: null });
    await rewardInvite({ User, Badge }, oid(n), new Date(day.getTime() + n * 3600e3));
  }
  assert.equal(User.docs[0].tutorBonus, 15, '5 friends rewarded this month, the 6th and 7th pay the inviter nothing');
  assert.ok(User.docs.slice(1).every(f => f.tutorBonus === 3), 'every friend still gets their 3');
  // 31 days later the window has moved on.
  User.docs.push({ _id: oid(9), fullName: 'Friend 9', tutorBonus: 0, invitedBy: oid(1), inviteRewardedAt: null });
  await rewardInvite({ User, Badge }, oid(9), new Date(day.getTime() + 31 * 864e5));
  assert.equal(User.docs[0].tutorBonus, 18);
});

test('bonus questions are used after the daily allowance, and refunded if the tutor is busy', async () => {
  const counters = new Map();
  const model = { async findOneAndUpdate(filter) { const n = counters.get(filter._id) || 0; if (n >= filter.count.$lt) return null; counters.set(filter._id, n + 1); return { count: n + 1 }; } };
  const users = collection([{ _id: 'u1', tutorBonus: 1 }]);
  const day = new Date('2026-12-09T12:00:00Z');
  for (let i = 0; i < 5; i++) await reserveTutorQuota('u1', new Date(day.getTime() + i * 60000), model, users); // 5 free a day
  await reserveTutorQuota('u1', new Date(day.getTime() + 21 * 60000), model, users); // the 6th uses the bonus
  assert.equal(users.docs[0].tutorBonus, 0);
  await assert.rejects(reserveTutorQuota('u1', new Date(day.getTime() + 22 * 60000), model, users), e => e.status === 429 && e.reason === 'daily_limit' && /5 free AI credits/.test(e.message) && /AI credits page/.test(e.message) && /you both get 3/.test(e.message));
  // Bonus spent, then the shared minute limit is full: the bonus comes back.
  users.docs[0].tutorBonus = 1;
  const busy = new Date(day.getTime() + 30 * 60000);
  counters.set(`global-minute:${Math.floor(busy.getTime() / 60000)}`, 999);
  await assert.rejects(reserveTutorQuota('u1', busy, model, users), e => e.status === 429 && !e.reason);
  assert.equal(users.docs[0].tutorBonus, 1);
});

const course = oid(900), subjectId = oid(901), topicId = oid(902);
const ada = oid(1), chidi = oid(2), outsider = oid(3);
const qs = Array.from({ length: 4 }, (_, i) => ({ _id: oid(500 + i), questionText: `Q${i}?`, options: ['A', 'B', 'C', 'D'].map(o => o + i), correctAnswer: 'C' + i, explanation: 'Because.' }));

async function challengeFixture(t) {
  let clock = new Date('2026-12-09T10:00:00Z');
  const User = collection([
    { _id: ada, fullName: 'Ada Obi', courseId: course, level: 500, inviteCode: 'ADA42', tutorBonus: 0, invitedBy: null, inviteRewardedAt: null },
    { _id: chidi, fullName: 'Chidi Okafor', courseId: course, level: 500, tutorBonus: 0, invitedBy: ada, inviteRewardedAt: null },
    { _id: outsider, fullName: 'Tolu Bello', courseId: oid(999), level: 500, tutorBonus: 0, invitedBy: null, inviteRewardedAt: null },
  ]);
  const answers = qs.map((q, i) => ({ questionId: q._id, correctAnswer: q.correctAnswer, selectedAnswer: i === 1 ? 'A1' : i === 3 ? null : q.correctAnswer }));
  const TestResult = collection([
    { _id: oid(800), userId: ada, subjectId, topicId, mode: 'topic', score: 2, total: 4, sessionId: oid(700), answers },
    { _id: oid(801), userId: ada, subjectId, topicId, mode: 'mistakes', score: 1, total: 1, answers: answers.slice(0, 1) },
  ]);
  const Challenge = collection([], ['code', 'resultId']);
  const TestSession = collection([{ _id: oid(700), duration: 420 }]);
  const app = express(); app.use(express.json());
  app.use('/api/challenges', createChallengeRouter({
    User, TestResult, Challenge, TestSession,
    Subject: collection([{ _id: subjectId, name: 'OBGYN', level: 500, courseId: course, duration: 300 }]),
    Topic: collection([{ _id: topicId, name: 'Pelvic Organ Prolapse' }]),
    Question: { find: () => ({ select: () => ({ lean: async () => clone(qs).reverse() }) }) },
    now: () => new Date(clock),
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/challenges`;
  async function call(method, path, body, user) {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  }
  const notes = [];
  const afterResult = createAfterResult({ User, Badge: collection(), Challenge, notify: async (userId, payload) => { notes.push({ userId: String(userId), ...payload }); } });
  return { call, User, Challenge, TestSession, afterResult, notes, advance: h => { clock = new Date(clock.getTime() + h * 3600000); } };
}

test('a challenge sends the same questions, hides the score, and shows a head-to-head', async t => {
  const f = await challengeFixture(t);
  assert.equal((await f.call('POST', '/', { resultId: oid(801) }, ada)).status, 400, 'mistake practice cannot be sent');
  const made = await f.call('POST', '/', { resultId: oid(800) }, ada);
  assert.equal(made.status, 201);
  const code = made.body.code;
  assert.ok(cleanChallengeCode(code));
  assert.equal((await f.call('POST', '/', { resultId: oid(800) }, ada)).body.code, code, 'same result, same link');
  assert.equal(f.Challenge.docs[0].grid, '101-');
  assert.equal(gridFor(qs.map(q => q._id), [{ questionId: qs[0]._id, selectedAnswer: 'C0', correctAnswer: 'C0' }]), '1---');

  const preview = await f.call('GET', '/' + code.toLowerCase());
  assert.equal(preview.status, 200);
  assert.equal(preview.body.creator.name, 'Ada');
  assert.equal(preview.body.topicName, 'Pelvic Organ Prolapse');
  assert.equal(preview.body.inviteCode, 'ADA42');
  assert.equal(preview.body.score, undefined, 'the score stays hidden');
  assert.equal(preview.body.viewer, undefined);
  assert.deepEqual((await f.call('GET', '/' + code, null, outsider)).body.viewer, { isCreator: false, taken: false, canTake: false });

  assert.equal((await f.call('POST', `/${code}/start`, {}, ada)).status, 409, 'not your own challenge');
  const other = await f.call('POST', `/${code}/start`, {}, outsider);
  assert.equal(other.status, 409);
  assert.equal(other.body.reason, 'other_class');
  assert.equal((await f.call('GET', `/${code}/result`, null, chidi)).status, 409, 'no peeking before answering');

  const start = await f.call('POST', `/${code}/start`, {}, chidi);
  assert.equal(start.status, 201);
  assert.deepEqual(start.body.questions.map(q => q._id), qs.map(q => q._id), 'same order as Ada');
  assert.equal(start.body.duration, 420, 'same time as Ada');
  assert.equal(start.body.questions[0].correctAnswer, undefined);
  assert.equal((await f.call('POST', `/${code}/start`, {}, chidi)).body.sessionId, start.body.sessionId, 'reopening resumes');

  const session = f.TestSession.docs.find(s => String(s._id) === start.body.sessionId);
  assert.equal(session.mode, 'challenge');
  const graded = qs.map(q => ({ questionId: q._id, correctAnswer: q.correctAnswer, selectedAnswer: q.correctAnswer }));
  const extra = await f.afterResult({ userId: chidi, session, resultId: oid(810), score: 4, total: 4, graded, at: new Date() });
  assert.deepEqual(extra.challenge, { code });
  assert.deepEqual(extra.inviteReward, { amount: 3, inviterName: 'Ada' });
  await f.afterResult({ userId: chidi, session, resultId: oid(810), score: 4, total: 4, graded, at: new Date() });
  assert.equal(f.Challenge.docs[0].attempts.length, 1, 'one attempt per student');
  await new Promise(r => setImmediate(r));
  assert.equal(f.notes.length, 1, 'the creator is told once');
  assert.equal(f.notes[0].userId, ada);
  assert.equal(f.notes[0].title, '⚔️ Chidi beat your challenge');
  assert.match(f.notes[0].body, /Chidi got 4\/4, you got 2\/4 on Pelvic Organ Prolapse/);
  assert.equal(f.notes[0].url, `/c/${code}`);

  const result = await f.call('GET', `/${code}/result`, null, chidi);
  assert.equal(result.status, 200);
  assert.equal(result.body.you.score, 4);
  assert.equal(result.body.you.grid, '1111');
  assert.equal(result.body.you.name, 'Chidi O.');
  assert.equal(result.body.creator.score, 2);
  assert.equal(result.body.creator.grid, '101-');
  assert.deepEqual(result.body.people.map(p => p.name), ['Chidi O.', 'Ada']);
  assert.equal((await f.call('POST', `/${code}/start`, {}, chidi)).body.reason, 'taken');
  assert.equal((await f.call('GET', `/${code}/result`, null, ada)).body.isCreator, true);

  f.advance(49);
  f.User.docs.push({ _id: oid(4), fullName: 'Late Student', courseId: course, level: 500 });
  const late = await f.call('POST', `/${code}/start`, {}, oid(4));
  assert.equal(late.status, 410);
  assert.equal((await f.call('GET', '/' + code)).body.expired, true);
  assert.equal((await f.call('GET', '/ZZZZZ')).status, 404);
});

test('the after-result step adds to the submit response and never loses a result', async t => {
  const { createTestRouter } = require('../routes/testRoutes');
  const sessions = [];
  const results = [];
  let fail = false;
  const Sessions = collection(sessions);
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async () => ({ _id: ada, courseId: course, level: 500 }) },
    Subject: { findById: async () => ({ _id: subjectId, courseId: course, level: 500, duration: 300 }) },
    Topic: { findById: async () => null },
    Question: { find: () => ({ select: () => ({ lean: async () => clone(qs) }) }) },
    TestSession: Sessions,
    TestResult: { create: async doc => { const r = { _id: oid(3000 + results.length), ...clone(doc) }; results.push(r); return r; } },
    unlockBadges: async () => [],
    afterResult: async () => { if (fail) throw new Error('boom'); return { inviteReward: { amount: 20, inviterName: 'Ada' } }; },
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/tests`;
  const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: ada, role: 'user' }, process.env.JWT_SECRET) };
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: auth, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const s1 = await post('/start', { subjectId });
  const done = await post(`/${s1.body.sessionId}/submit`, { answers: [] });
  assert.equal(done.status, 201);
  assert.deepEqual(done.body.inviteReward, { amount: 20, inviterName: 'Ada' });
  fail = true;
  const s2 = await post('/start', { subjectId });
  const done2 = await post(`/${s2.body.sessionId}/submit`, { answers: [] });
  assert.equal(done2.status, 201);
  assert.ok(done2.body.resultId);
  assert.equal(results.length, 2);
});

test('admin growth numbers and changing a bonus', async t => {
  const { createAdminGrowthRouter } = require('../routes/adminGrowthRoutes');
  const at = new Date('2026-12-09T12:00:00Z');
  const User = collection([
    { _id: oid(1), fullName: 'Ada Obi', email: 'ada@x.com', level: 500, tutorBonus: 40, invitedBy: null },
    { _id: oid(2), fullName: 'Chidi Okafor', email: 'c@x.com', level: 500, tutorBonus: 20, invitedBy: oid(1), inviteRewardedAt: new Date('2026-12-08T10:00:00Z'), createdAt: new Date('2026-12-08T09:00:00Z') },
    { _id: oid(3), fullName: 'Tolu Bello', email: 't@x.com', level: 500, tutorBonus: 0, invitedBy: oid(1), inviteRewardedAt: null, createdAt: new Date('2026-11-01T09:00:00Z') },
  ]);
  User.aggregate = async () => [{ total: 60, people: 2 }];
  const Challenge = collection([
    { _id: oid(70), code: '7KQ2X', creatorName: 'Ada Obi', subjectName: 'Surgery', topicName: 'Hernia', score: 7, total: 10,
      createdAt: new Date('2026-12-09T08:00:00Z'), expiresAt: new Date('2026-12-11T08:00:00Z'),
      attempts: [{ name: 'Chidi O.', score: 8, total: 10, at: new Date('2026-12-09T09:00:00Z') }] },
  ]);
  Challenge.find = filter => { const p = Promise.resolve(clone(Challenge.docs)); p.select = () => p; p.sort = () => p; p.limit = () => p; p.lean = () => p; return p; };
  const app = express(); app.use(express.json());
  app.use('/api/admin/growth', createAdminGrowthRouter({ User, Challenge, now: () => at }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin/growth`;
  const admin = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ role: 'admin' }, process.env.JWT_SECRET) };
  assert.equal((await fetch(base)).status, 401);
  const student = { Authorization: 'Bearer ' + jwt.sign({ userId: oid(1), role: 'user' }, process.env.JWT_SECRET) };
  assert.equal((await fetch(base, { headers: student })).status, 403);
  const body = await (await fetch(base, { headers: admin })).json();
  assert.equal(body.totals.invitedJoined, 2);
  assert.equal(body.totals.invitedFirstTest, 1);
  assert.equal(body.totals.joinedLast7, 1);
  assert.equal(body.totals.challengesSent30, 1);
  assert.equal(body.totals.challengeAttempts30, 1);
  assert.equal(body.totals.bonusOutstanding, 60);
  assert.deepEqual(body.inviters.map(i => [i.name, i.joined, i.firstTest, i.bonusEarned]), [['Ada Obi', 2, 1, 3]]);
  assert.equal(body.recent[0].inviterName, 'Ada Obi');
  assert.deepEqual(body.days[0], { day: '2026-12-09', sent: 1, taken: 1 });
  assert.equal(body.topChallenges[0].bestTaker, 'Chidi O.');
  const put = (id, v) => fetch(`${base}/bonus/${id}`, { method: 'PUT', headers: admin, body: JSON.stringify({ tutorBonus: v }) });
  assert.equal((await put(oid(2), -1)).status, 400);
  assert.equal((await put(oid(2), 5000)).status, 400);
  assert.equal((await put(oid(9), 0)).status, 404);
  const changed = await (await put(oid(2), 0)).json();
  assert.equal(changed.tutorBonus, 0);
  assert.equal(User.docs[1].tutorBonus, 0);
});

test('challenge notification wording', () => {
  const { challengeMessage } = require('../utils/challenges');
  const base = { takerName: 'Chidi Okafor', total: 10, creatorTotal: 10, topic: 'Inguinal Hernia', code: 'ABCDE' };
  assert.equal(challengeMessage({ ...base, score: 9, creatorScore: 8 }).title, '⚔️ Chidi beat your challenge');
  assert.equal(challengeMessage({ ...base, score: 6, creatorScore: 8 }).title, '🏆 You beat Chidi');
  assert.equal(challengeMessage({ ...base, score: 8, creatorScore: 8 }).title, '🤝 Chidi drew with you');
});
