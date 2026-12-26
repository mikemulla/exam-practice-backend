const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'test-secret';
const { apiLimiter, studentLoginLimiter } = require('../middleware/rateLimiter');
const start = async (t, app) => { const s = await new Promise(r => { const x = app.listen(0, '127.0.0.1', () => r(x)); }); t.after(() => { s.closeAllConnections?.(); return new Promise(r => s.close(r)); }); return `http://127.0.0.1:${s.address().port}`; };
const token = (id, secret = 'test-secret') => 'Bearer ' + jwt.sign({ userId: id, role: 'user' }, secret);

test('students on one campus address each get their own limit', async t => {
  const app = express(); app.set('trust proxy', 1); app.use(apiLimiter); app.get('/x', (_q, r) => r.json({}));
  const base = await start(t, app);
  const hit = async (auth, ip = '9.9.9.9') => (await fetch(base + '/x', { headers: { 'x-forwarded-for': ip, ...(auth ? { authorization: auth } : {}) } })).status;
  for (let i = 0; i < 180; i++) assert.equal(await hit(token('ada')), 200);
  assert.equal(await hit(token('ada')), 429, 'one student still has a limit');
  assert.equal(await hit(token('ben')), 200, 'a classmate is not blocked');
  assert.equal(await hit(null), 200);
  let blocked = 0; for (let i = 0; i < 405; i++) if (await hit(token('fake' + i, 'wrong-secret'), '8.8.8.8') === 429) blocked++;
  assert.ok(blocked > 0, 'made-up logins are counted by address');
});

test('one student mistyping a password does not lock out the campus', async t => {
  const app = express(); app.set('trust proxy', 1); app.use(express.json()); app.post('/login', studentLoginLimiter, (q, r) => r.status(q.body.password === 'ok' ? 200 : 401).json({}));
  const base = await start(t, app);
  const go = async (email, password) => (await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '7.7.7.7' }, body: JSON.stringify({ email, password }) })).status;
  for (let i = 0; i < 10; i++) assert.equal(await go('Ada@x.com', 'no'), 401);
  assert.equal(await go('ada@x.com ', 'ok'), 429); assert.equal(await go('ben@x.com', 'ok'), 200);
  let last; for (let i = 0; i < 100; i++) last = await go(`s${i}@x.com`, 'no');
  assert.equal(last, 429, 'guessing across many emails is still stopped');
});

test('the visitor address comes from Cloudflare and cannot be made up', async t => {
  const { clientIp, clientKey } = require('../utils/clientIp');
  const r = (headers, ip = '10.1.2.3') => ({ headers, ip });
  assert.equal(clientIp(r({ 'cf-connecting-ip': '102.89.1.1', 'x-forwarded-for': '1.1.1.1, 102.89.1.1, 172.70.1.1, 10.1.2.3' })), '102.89.1.1');
  assert.equal(clientIp(r({ 'x-forwarded-for': '102.89.1.1, 172.70.1.1' })), '102.89.1.1');
  assert.equal(clientIp(r({ 'cf-connecting-ip': 'nonsense' }, '::ffff:127.0.0.1')), '127.0.0.1'); assert.equal(clientIp(r({}, null)), 'unknown');
  const k = ip => clientKey(r({ 'cf-connecting-ip': ip }));
  assert.equal(k('2c0f:f5c0:0123:4::1'), k('2c0f:f5c0:123:4:aaaa:bbbb:cccc:dddd')); assert.notEqual(k('2c0f:f5c0:123:4::1'), k('2c0f:f5c0:123:5::1')); assert.equal(k('::1'), '0:0:0:0::/64'); assert.equal(k('102.89.1.1'), '102.89.1.1');
  const app = express(); app.set('trust proxy', 1); app.use(express.json()); app.post('/login', studentLoginLimiter, (_q, x) => x.status(401).json({}));
  const base = await start(t, app); let last;
  for (let i = 0; i < 11; i++) last = (await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '102.89.9.9', 'x-forwarded-for': `5.5.5.${i}` }, body: '{"email":"a@b.c"}' })).status;
  assert.equal(last, 429, 'changing X-Forwarded-For no longer resets the count');
});
