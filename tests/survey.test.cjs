const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'isolated-survey-secret';
const { createSurveyRouter, isDue } = require('../routes/surveyRoutes');
const DAY = 86400000; let NOW = new Date('2027-01-12T10:00:00Z');
const ago = d => new Date(NOW.getTime() - d * DAY); const oid = n => String(n).padStart(24, '0');
const q = v => { const p = Promise.resolve(v); ['select', 'lean', 'populate', 'limit', 'sort'].forEach(k => (p[k] = () => p)); return p; };

test('when the survey shows', () => {
  const due = (latest, age = 30) => isDue({ user: { createdAt: ago(age) }, latest, now: NOW });
  assert.equal(due([], 2), false); assert.equal(due([]), true); assert.equal(isDue({ user: null, latest: [], now: NOW }), false);
  assert.equal(due([{ answer: 'ads', at: ago(59) }]), false); assert.equal(due([{ answer: 'ads', at: ago(60) }]), true);
  assert.equal(due([{ answer: null, at: ago(13) }]), false); assert.equal(due([{ answer: null, at: ago(14) }]), true);
  assert.equal(due([{ answer: null, at: ago(20) }, { answer: null, at: ago(35) }]), false, 'two Not nows: leave them alone');
});

test('answer, repeat taps, not now, admin view and switch', async t => {
  const rows = []; const set = []; let n = 1;
  const users = [{ _id: oid(1), fullName: 'Ada Obi', level: 200, createdAt: ago(40) }, { _id: oid(2), fullName: 'Ben', level: 100, createdAt: ago(40) }];
  const app = express(); app.use(express.json());
  app.use('/s', createSurveyRouter({
    now: () => NOW,
    User: { findById: id => q(users.find(u => u._id === String(id)) || null) },
    CheckInSetting: { findOne: f => q(set.find(s => s.key === f.key) || null), updateOne: async (f, c) => { const s = set.find(x => x.key === f.key); if (s) Object.assign(s, c.$set); else set.push({ ...f, ...c.$set }); } },
    SurveyResponse: {
      find: f => q(rows.filter(r => !f.userId || r.userId === String(f.userId)).sort((a, b) => b.at - a.at).map(r => ({ ...r, userId: f.userId ? r.userId : users.find(u => u._id === r.userId) }))),
      create: async d => rows.push({ _id: oid(100 + n++), ...d }), updateOne: async (f, c) => Object.assign(rows.find(r => r._id === f._id), c.$set),
    },
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); }); t.after(() => new Promise(r => server.close(r)));
  const call = async (method, path, who, body) => {
    const token = who === 'admin' ? { role: 'admin' } : { userId: oid(who), role: 'user' };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/s${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: 'Bearer ' + jwt.sign(token, process.env.JWT_SECRET) } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await call('GET', '/me', 1)).body.show, true);
  assert.equal((await call('POST', '/me', 1, { answer: 'nonsense' })).status, 400);
  await call('POST', '/me', 1, { answer: 'missing', note: ' Renal ' }); await call('POST', '/me', 1, { answer: 'ads' });
  assert.equal(rows.length, 1); assert.equal(rows[0].answer, 'ads'); assert.equal((await call('GET', '/me', 1)).body.show, false);
  await call('POST', '/me', 2, { later: true }); await call('POST', '/me', 2, { later: true });
  assert.equal(rows.length, 2); assert.equal((await call('GET', '/me', 2)).body.show, false);
  await call('POST', '/me', 2, { answer: 'slow' });
  assert.equal(rows.length, 3, 'changing your mind after Not now still counts');
  const a = (await call('GET', '/admin', 'admin')).body;
  assert.deepEqual([a.on, a.answered, a.later, a.counts.ads, a.counts.slow], [true, 2, 1, 1, 1]);
  assert.equal((await call('GET', '/admin', 1)).status >= 400, true);
  await call('PUT', '/admin/switch', 'admin', { on: false });
  NOW = new Date(NOW.getTime() + 100 * DAY);
  assert.equal((await call('GET', '/me', 1)).body.show, false, 'switched off');
});
