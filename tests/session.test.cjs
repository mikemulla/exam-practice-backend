const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'isolated-session-secret';
const { createSessionRouter } = require('../routes/sessionRoutes');
const oid = n => String(n).padStart(24, '0');

async function fixture(t, users) {
  const sel = v => { const p = Promise.resolve(v); p.select = () => p; return p; };
  const User = {
    findById: id => sel(users.find(u => u._id === String(id)) || null),
    updateOne: async (f, c) => { const u = users.find(x => x._id === String(f._id)); if (u) Object.assign(u, c.$set); },
  };
  const app = express(); app.use(express.json()); app.use('/api/me', createSessionRouter({ User }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/me`;
  return async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
}
const tokenFor = (id, iatSecondsAgo = 0) => jwt.sign({ userId: id, role: 'user', iat: Math.floor(Date.now() / 1000) - iatSecondsAgo }, 'isolated-session-secret', { expiresIn: '7d' });

test('refresh gives a fresh 7-day login', async t => {
  const call = await fixture(t, [{ _id: oid(1), passwordChangedAt: null }]);
  const r = await call('POST', '/refresh', tokenFor(oid(1), 3 * 86400));
  assert.equal(r.status, 200);
  const d = jwt.verify(r.body.token, 'isolated-session-secret');
  assert.equal(d.userId, oid(1));
  assert.equal(d.role, 'user');
  assert.ok(d.exp - d.iat === 7 * 86400);
  assert.equal((await call('POST', '/refresh')).status, 401);
});

test('a login from before a password reset cannot be renewed', async t => {
  const call = await fixture(t, [{ _id: oid(1), passwordChangedAt: new Date(Date.now() - 3600 * 1000) }]);
  assert.equal((await call('POST', '/refresh', tokenFor(oid(1), 2 * 3600))).status, 401);
  assert.equal((await call('POST', '/refresh', tokenFor(oid(1), 60))).status, 200);
});

test('deleted users cannot refresh', async t => {
  const call = await fixture(t, []);
  assert.equal((await call('POST', '/refresh', tokenFor(oid(9)))).status, 401);
});

test('onboarding version is saved per account', async t => {
  const users = [{ _id: oid(1), onboardingVersion: 0 }];
  const call = await fixture(t, users);
  assert.deepEqual((await call('GET', '/onboarding', tokenFor(oid(1)))).body, { version: 0 });
  assert.equal((await call('PUT', '/onboarding', tokenFor(oid(1)), { version: 1 })).status, 200);
  assert.equal(users[0].onboardingVersion, 1);
  assert.equal((await call('PUT', '/onboarding', tokenFor(oid(1)), { version: 'x' })).status, 400);
});
