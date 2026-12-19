const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { createBillingRouter } = require('../routes/billingRoutes');

// ---- tiny in-memory model ----
const same = (a, b) => String(a) === String(b);
function matches(d, f) {
  return Object.entries(f).every(([k, v]) => {
    const x = d[k];
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('$ne' in v && same(x, v.$ne)) return false;
      if ('$in' in v && !v.$in.some((y) => same(x, y))) return false;
      if ('$gte' in v && !(new Date(x) >= new Date(v.$gte))) return false;
      return true;
    }
    return same(x, v);
  });
}
function chain(v) {
  const p = Promise.resolve(v);
  for (const m of ['select', 'lean', 'limit']) p[m] = () => chain(v);
  p.sort = (s) => { const [[k, dir]] = Object.entries(s); const a = Array.isArray(v) ? [...v] : v; if (Array.isArray(a)) a.sort((x, y) => (new Date(x[k] || 0) - new Date(y[k] || 0)) * dir); return chain(a); };
  return p;
}
function model() {
  const docs = [];
  let n = 0;
  return {
    docs,
    find: (f = {}) => chain(docs.filter((d) => matches(d, f)).map((d) => ({ ...d }))),
    findOne: (f) => {
      const all = docs.filter((d) => matches(d, f)).map((d) => ({ ...d }));
      const c = chain(all[0] || null);
      c.sort = (s) => { const [[k, dir]] = Object.entries(s); all.sort((x, y) => (new Date(x[k] || 0) - new Date(y[k] || 0)) * dir); return chain(all[0] || null); };
      return c;
    },
    findById: (id) => chain(docs.find((d) => same(d._id, id)) || null),
    async create(o) { const d = { _id: (++n).toString(16).padStart(24, '0'), status: 'pending', currency: 'NGN', periodDays: 30, createdAt: new Date(), grantedUntil: null, ...o }; docs.push(d); return d; },
    async updateOne(f, u) {
      const d = docs.find((x) => matches(x, f));
      if (d) { Object.assign(d, u.$set); for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v; }
      return { modifiedCount: d ? 1 : 0 };
    },
    findOneAndUpdate(f, u) { const d = docs.find((x) => matches(x, f)); if (d) Object.assign(d, u.$set); return chain(d ? { ...d } : null); },
  };
}

const SECRET = 'sk_live_' + 'x'.repeat(40); // a made-up live key
const TEST_KEY = 'sk_test_' + 'y'.repeat(40); // a made-up test key
const ADA = 'a'.repeat(24);
const TOLU = 'b'.repeat(24);
const CHI = 'c'.repeat(24);

async function setup(t, { withKey = true, key = SECRET, testers = [], webhookSecret = '', allowance = async (_id, bonus) => ({ leftToday: 5, dailyLimit: 5, bonus }) } = {}) {
  const logs = [];
  const Payment = model();
  const User = model();
  User.docs.push({ _id: ADA, fullName: 'Ada Okafor', email: 'ada@example.com' }, { _id: TOLU, fullName: 'Tolu Bello', email: '' }, { _id: CHI, fullName: 'Chi Eze', email: 'chi@example.com' });
  let clock = new Date('2026-12-14T10:00:00Z');
  const paystackCalls = [];
  const remote = new Map(); // what Paystack would say for each reference
  const paystack = {
    async initialize(body) { paystackCalls.push(['init', body]); return { authorization_url: `https://checkout.paystack.com/${body.reference}`, reference: body.reference }; },
    async verify(ref) { paystackCalls.push(['verify', ref]); return remote.get(ref) || { status: 'abandoned', reference: ref }; },
  };
  const authenticate = (req, res, next) => { const u = req.get('x-user'); if (!u) return res.status(401).json({ message: 'login' }); req.userId = u; next(); };
  const authenticateAdmin = (req, res, next) => (req.get('x-admin') ? next() : res.status(403).json({ message: 'admin' }));
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/billing/')) req.rawBody = buf; } }));
  app.use('/api/billing', createBillingRouter({
    Payment, User, authenticate, authenticateAdmin, appUrl: 'https://www.bamboapp.me', now: () => clock,
    secretKey: withKey ? key : '', paystack: withKey ? paystack : null, testers, webhookSecret, log: (...a) => logs.push(a.join(' ')), allowance,
  }));
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/billing`;
  async function call(method, path, body, who = ADA, headers = {}) {
    const h = { 'Content-Type': 'application/json', ...headers };
    if (who === 'admin') h['x-admin'] = '1'; else if (who) h['x-user'] = who;
    const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* empty */ }
    return { status: r.status, body: json };
  }
  const paid = (ref, extra = {}) => ({ status: 'success', reference: ref, amount: 100000, currency: 'NGN', channel: 'card', paid_at: clock.toISOString(), ...extra });
  return { call, Payment, User, remote, paystackCalls, paid, logs, tick: (ms) => { clock = new Date(clock.getTime() + ms); }, now: () => clock };
}
const sign = (raw, key = SECRET) => crypto.createHmac('sha512', key).update(raw).digest('hex');

test('₦1,000 buys 30 days without ads; a second payment adds 30 more on top', async (t) => {
  const f = await setup(t);
  const me = await f.call('GET', '/me');
  assert.deepEqual(me.body, { adFree: false, adFreeUntil: null, priceNaira: 1000, periodDays: 30, payments: true, testMode: false });
  assert.equal((await f.call('GET', '/me', undefined, null)).status, 401);

  const start = await f.call('POST', '/ad-free/start', {});
  assert.equal(start.status, 201);
  assert.match(start.body.authorizationUrl, /^https:\/\/checkout\.paystack\.com\//);
  const ref = start.body.reference;
  const [, init] = f.paystackCalls[0];
  assert.equal(init.amount, 100000, 'Paystack amounts are in kobo');
  assert.equal(init.email, 'ada@example.com');
  assert.equal(init.callback_url, 'https://www.bamboapp.me/ad-free');
  assert.equal(init.metadata.cancel_action, 'https://www.bamboapp.me/ad-free?cancelled=1');

  // back from Paystack before paying: nothing changes
  const early = await f.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(early.body.payment.status, 'pending');
  assert.equal(early.body.adFree, false);

  f.remote.set(ref, f.paid(ref));
  const ok = await f.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(ok.body.adFree, true);
  assert.equal(ok.body.payment.status, 'success');
  assert.equal(new Date(ok.body.adFreeUntil).toISOString(), '2027-01-13T10:00:00.000Z');

  // verifying again does not add more days
  await f.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(new Date((await f.call('GET', '/me')).body.adFreeUntil).toISOString(), '2027-01-13T10:00:00.000Z');

  // ten days later she pays again: the new 30 days start where the old ones end
  f.tick(10 * 86400000);
  const again = await f.call('POST', '/ad-free/start', {});
  f.remote.set(again.body.reference, f.paid(again.body.reference));
  const two = await f.call('POST', '/ad-free/verify', { reference: again.body.reference });
  assert.equal(new Date(two.body.adFreeUntil).toISOString(), '2027-02-12T10:00:00.000Z');

  // and the ads come back when the time runs out
  f.tick(61 * 86400000);
  assert.equal((await f.call('GET', '/me')).body.adFree, false);

  // someone else can't check Ada's payment
  assert.equal((await f.call('POST', '/ad-free/verify', { reference: ref }, TOLU)).status, 404);
});

test('the webhook only trusts Paystack’s signature, and a paid webhook plus the return page add 30 days once', async (t) => {
  const f = await setup(t);
  const ref = (await f.call('POST', '/ad-free/start', {})).body.reference;
  const event = JSON.stringify({ event: 'charge.success', data: f.paid(ref) });

  assert.equal((await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': 'f'.repeat(128) })).status, 401, 'forged');
  assert.equal((await f.call('POST', '/paystack/webhook', event, null)).status, 400, 'unsigned');
  assert.equal((await f.call('GET', '/me')).body.adFree, false);

  const hook = await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': sign(event) });
  assert.equal(hook.status, 200);
  assert.equal((await f.call('GET', '/me')).body.adFree, true);
  // the same event again, then the student's return page: still one month
  await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': sign(event) });
  f.remote.set(ref, f.paid(ref));
  await f.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(new Date((await f.call('GET', '/me')).body.adFreeUntil).toISOString(), '2027-01-13T10:00:00.000Z');
  assert.equal(f.Payment.docs.filter((p) => p.status === 'success').length, 1);
});

test('wrong amount, failed cards, missing email, too many tries, and payments switched off', async (t) => {
  const f = await setup(t);
  const ref = (await f.call('POST', '/ad-free/start', {})).body.reference;
  f.remote.set(ref, f.paid(ref, { amount: 10000 })); // ₦100 instead of ₦1,000
  const cheap = await f.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(cheap.body.adFree, false);
  assert.equal(cheap.body.payment.status, 'failed');

  const ref2 = (await f.call('POST', '/ad-free/start', {})).body.reference;
  f.remote.set(ref2, { status: 'failed', reference: ref2, gateway_response: 'Declined' });
  assert.equal((await f.call('POST', '/ad-free/verify', { reference: ref2 })).body.payment.status, 'failed');

  assert.equal((await f.call('POST', '/ad-free/start', {}, TOLU)).status, 400, 'Tolu has no email');
  for (let i = 0; i < 6; i++) await f.call('POST', '/ad-free/start', {});
  assert.equal((await f.call('POST', '/ad-free/start', {})).status, 429);

  const off = await setup(t, { withKey: false });
  assert.equal((await off.call('GET', '/me')).body.payments, false);
  assert.equal((await off.call('POST', '/ad-free/start', {})).status, 503);
  assert.equal((await off.call('POST', '/paystack/webhook', '{}', null)).status, 404);
});

test('admin sees payments, money in and who is ad-free', async (t) => {
  const f = await setup(t);
  for (const who of [ADA, ADA]) {
    const ref = (await f.call('POST', '/ad-free/start', {}, who)).body.reference;
    f.remote.set(ref, f.paid(ref));
    await f.call('POST', '/ad-free/verify', { reference: ref }, who);
  }
  await f.call('POST', '/ad-free/start', {}); // left pending
  assert.equal((await f.call('GET', '/admin/payments')).status, 403);
  const a = (await f.call('GET', '/admin/payments', undefined, 'admin')).body;
  assert.equal(a.totals.paidCount, 2);
  assert.equal(a.totals.revenueNaira, 2000);
  assert.equal(a.totals.afterFeesNaira, 1970, '1.5% each, no ₦100 under ₦2,500');
  assert.equal(a.totals.thisMonthNaira, 2000);
  assert.equal(a.totals.activeAdFree, 1);
  assert.equal(a.list.length, 3);
  assert.equal(a.list.find((p) => p.status === 'success').user.name, 'Ada Okafor');
  const pending = (await f.call('GET', '/admin/payments?status=pending', undefined, 'admin')).body.list;
  assert.equal(pending.length, 1);
});

test('with a test key only the listed testers can pay, and test payments stay out of the money totals', async (t) => {
  const f = await setup(t, { key: TEST_KEY, testers: [' ADA@example.com ', ''] });
  // Ada is a tester: she can pay, and the page knows it's a test
  const ada = (await f.call('GET', '/me')).body;
  assert.equal(ada.payments, true);
  assert.equal(ada.testMode, true);
  // Chi is an ordinary student: payments look closed to her, exactly as before Paystack was set up
  const chi = (await f.call('GET', '/me', undefined, CHI)).body;
  assert.equal(chi.payments, false);
  assert.equal(chi.testMode, false);
  assert.equal((await f.call('POST', '/ad-free/start', {}, CHI)).status, 503);

  const ref = (await f.call('POST', '/ad-free/start', {})).body.reference;
  assert.equal(f.Payment.docs.find((p) => p.reference === ref).mode, 'test');
  // Paystack signs test webhooks with the test key
  const event = JSON.stringify({ event: 'charge.success', data: f.paid(ref) });
  assert.equal((await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': sign(event) })).status, 401, 'live-key signature');
  assert.equal((await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': sign(event, TEST_KEY) })).status, 200);
  assert.equal((await f.call('GET', '/me')).body.adFree, true);

  const a = (await f.call('GET', '/admin/payments', undefined, 'admin')).body;
  assert.equal(a.mode, 'test');
  assert.equal(a.testers, 1);
  assert.equal(a.totals.paidCount, 0, 'test payments are not money in');
  assert.equal(a.totals.revenueNaira, 0);
  assert.equal(a.totals.activeAdFree, 0);
  assert.equal(a.list[0].mode, 'test');

  // a test key with nobody listed: nobody can pay
  const none = await setup(t, { key: TEST_KEY });
  assert.equal((await none.call('GET', '/me')).body.payments, false);
  assert.equal((await none.call('POST', '/ad-free/start', {})).status, 503);

  // the live key: everyone can pay, payments are real, testers list ignored
  const live = await setup(t, { testers: ['ada@example.com'] });
  assert.equal((await live.call('GET', '/me', undefined, CHI)).body.payments, true);
  const lref = (await live.call('POST', '/ad-free/start', {}, CHI)).body.reference;
  assert.equal(live.Payment.docs.find((p) => p.reference === lref).mode, 'live');
  assert.equal((await live.call('GET', '/admin/payments', undefined, 'admin')).body.mode, 'live');
  const off = await setup(t, { withKey: false });
  assert.equal((await off.call('GET', '/admin/payments', undefined, 'admin')).body.mode, 'off');
});

test('webhooks signed with the current Paystack-Signature header and the webhook signing secret', async (t) => {
  const WHSEC = 'whsec_' + 'q'.repeat(32);
  const f = await setup(t, { key: TEST_KEY, testers: ['ada@example.com'], webhookSecret: WHSEC });
  const ref = (await f.call('POST', '/ad-free/start', {})).body.reference;
  const event = JSON.stringify({ event: 'charge.success', data: { ...f.paid(ref), domain: 'test' } });
  const ts = Math.floor(f.now().getTime() / 1000);
  const v1 = (secret, at = ts) => `v1=whk_abc123:${crypto.createHmac('sha512', secret).update(`${at}.${event}`).digest('hex')}`;
  const hook = (header) => f.call('POST', '/paystack/webhook', event, null, { 'paystack-signature': header });

  assert.equal((await hook(`t=${ts},${v1('whsec_wrong')}`)).status, 401, 'wrong secret');
  assert.equal((await hook(`t=${ts - 900},${v1(WHSEC, ts - 900)}`)).status, 401, 'more than 5 minutes old');
  assert.equal((await f.call('GET', '/me')).body.adFree, false);
  // the log says which check failed, and never prints a key, a secret or a signature
  const line = f.logs.at(-1);
  assert.match(line, /webhook signature rejected/);
  assert.match(line, /"newHeader":true/);
  assert.match(line, /"newKeyIds":\["whk_abc123"\]/);
  assert.match(line, /"webhookSecretMode":"ok-prefix"/);
  assert.match(line, /"eventMode":"test"/);
  for (const secret of [WHSEC, TEST_KEY, SECRET]) assert.ok(!line.includes(secret), 'no secrets in logs');
  assert.ok(!/[0-9a-f]{64}/.test(line), 'no signatures in logs');

  // while a secret is being rotated there are two v1 values; one good one is enough
  assert.equal((await hook(`t=${ts},${v1('whsec_old')},${v1(WHSEC)}`)).status, 200);
  assert.equal((await f.call('GET', '/me')).body.adFree, true);

  // the older X-Paystack-Signature still works on its own
  const g = await setup(t, { key: TEST_KEY, testers: ['ada@example.com'], webhookSecret: WHSEC });
  const ref2 = (await g.call('POST', '/ad-free/start', {})).body.reference;
  const ev2 = JSON.stringify({ event: 'charge.success', data: g.paid(ref2) });
  assert.equal((await g.call('POST', '/paystack/webhook', ev2, null, { 'x-paystack-signature': sign(ev2, TEST_KEY) })).status, 200);
  // no signature at all
  assert.equal((await g.call('POST', '/paystack/webhook', ev2, null)).status, 400);
});

test('test payments stop removing ads once the live key is in', async (t) => {
  const testDays = { user: ADA, reference: 'BMB-AF-T1', status: 'success', mode: 'test', amountKobo: 100000, grantedUntil: new Date('2027-01-18T10:00:00Z') };
  const trial = await setup(t, { key: TEST_KEY, testers: ['ada@example.com'] });
  trial.Payment.docs.push({ ...testDays });
  assert.equal((await trial.call('GET', '/me')).body.adFree, true, 'in test mode the test payment counts');

  const live = await setup(t);
  live.Payment.docs.push({ ...testDays });
  assert.equal((await live.call('GET', '/me')).body.adFree, false, 'live: ads are back');
  // a real payment starts from today, not from the end of the test time
  const ref = (await live.call('POST', '/ad-free/start', {})).body.reference;
  live.remote.set(ref, live.paid(ref));
  const ok = await live.call('POST', '/ad-free/verify', { reference: ref });
  assert.equal(new Date(ok.body.adFreeUntil).toISOString(), '2027-01-13T10:00:00.000Z');
});

test('AI credit packs: 50 for ₦500 and 150 for ₦1,000, added to bonus credits exactly once', async (t) => {
  const f = await setup(t);
  const c = (await f.call('GET', '/credits')).body;
  assert.deepEqual(c.packs.map((p) => [p.id, p.credits, p.naira]), [['c50', 50, 500], ['c150', 150, 1000]]);
  assert.equal(c.payments, true);
  assert.deepEqual(c.credits, { leftToday: 5, dailyLimit: 5, bonus: 0, left: 5 });

  assert.equal((await f.call('POST', '/credits/start', { pack: 'c9999' })).status, 400);
  const start = await f.call('POST', '/credits/start', { pack: 'c150' });
  assert.equal(start.status, 201);
  const ref = start.body.reference;
  assert.match(ref, /^BMB-CR-/);
  const [, init] = f.paystackCalls.at(-1);
  assert.equal(init.amount, 100000);
  assert.equal(init.callback_url, 'https://www.bamboapp.me/credits');
  assert.equal(init.metadata.purpose, 'ai_credits');
  assert.equal(init.metadata.credits, 150);
  const doc = f.Payment.docs.find((p) => p.reference === ref);
  assert.equal(doc.purpose, 'ai_credits');
  assert.equal(doc.credits, 150);

  // back from Paystack before paying: nothing yet
  assert.equal((await f.call('POST', '/credits/verify', { reference: ref })).body.payment.status, 'pending');
  assert.equal(f.User.docs[0].tutorBonus, undefined);

  // paid: the return page, then the webhook, then the return page again: 150 credits, once
  f.remote.set(ref, f.paid(ref));
  const ok = (await f.call('POST', '/credits/verify', { reference: ref })).body;
  assert.equal(ok.payment.status, 'success');
  assert.equal(ok.payment.credits, 150);
  assert.equal(ok.credits.bonus, 150);
  assert.equal(ok.credits.left, 155);
  const event = JSON.stringify({ event: 'charge.success', data: f.paid(ref) });
  assert.equal((await f.call('POST', '/paystack/webhook', event, null, { 'x-paystack-signature': sign(event) })).status, 200);
  await f.call('POST', '/credits/verify', { reference: ref });
  assert.equal(f.User.docs[0].tutorBonus, 150);

  // a webhook alone (the student closed the tab) also adds them
  const ref2 = (await f.call('POST', '/credits/start', { pack: 'c50' })).body.reference;
  const ev2 = JSON.stringify({ event: 'charge.success', data: { ...f.paid(ref2), amount: 50000 } });
  await f.call('POST', '/paystack/webhook', ev2, null, { 'x-paystack-signature': sign(ev2) });
  assert.equal(f.User.docs[0].tutorBonus, 200);
  // paying less than the pack price adds nothing
  const ref3 = (await f.call('POST', '/credits/start', { pack: 'c150' })).body.reference;
  f.remote.set(ref3, f.paid(ref3, { amount: 50000 }));
  assert.equal((await f.call('POST', '/credits/verify', { reference: ref3 })).body.payment.status, 'failed');
  assert.equal(f.User.docs[0].tutorBonus, 200);

  // buying credits doesn't make anyone ad-free
  assert.equal((await f.call('GET', '/me')).body.adFree, false);
  const a = (await f.call('GET', '/admin/payments', undefined, 'admin')).body;
  assert.equal(a.totals.creditsSold, 200);
  assert.equal(a.totals.revenueNaira, 1500);
  assert.equal(a.totals.activeAdFree, 0);
  assert.equal(a.list.find((p) => p.reference === ref).purpose, 'ai_credits');
  assert.equal(a.list.find((p) => p.reference === ref).credits, 150);

  // test mode: only testers can buy
  const trial = await setup(t, { key: TEST_KEY, testers: ['ada@example.com'] });
  assert.equal((await trial.call('GET', '/credits', undefined, CHI)).body.payments, false);
  assert.equal((await trial.call('POST', '/credits/start', { pack: 'c50' }, CHI)).status, 503);
  assert.equal((await trial.call('POST', '/credits/start', { pack: 'c50' })).status, 201);
});
