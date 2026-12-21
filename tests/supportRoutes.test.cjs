const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createSupportRouter, createOpenAiSupport } = require('../routes/supportRoutes');

// ---- tiny in-memory model with the Mongo operators the routes use ----
const same = (a, b) => String(a) === String(b);
const clone = (v) => (v === undefined ? v : structuredClone(v));
function matches(d, f) {
  return Object.entries(f).every(([k, v]) => {
    if (k === '$or') return v.some((g) => matches(d, g));
    const x = d[k];
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('$in' in v && !v.$in.some((y) => same(x, y))) return false;
      if ('$gt' in v && !(Number(x) > Number(v.$gt))) return false;
      if ('$lte' in v && !(new Date(x) <= new Date(v.$lte))) return false;
      return true;
    }
    if (v === null) return x == null;
    return same(x, v);
  });
}
function chain(v) {
  const p = Promise.resolve(v);
  for (const m of ['select', 'lean', 'limit']) p[m] = () => chain(v);
  p.sort = (s) => { const [[k, dir]] = Object.entries(s); return chain(Array.isArray(v) ? [...v].sort((a, b) => (new Date(a[k]) - new Date(b[k])) * dir) : v); };
  return p;
}
function model(defaults = () => ({})) {
  const docs = [];
  let n = 0;
  function apply(d, u, inserting) {
    Object.assign(d, clone(u.$set || {}));
    for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v;
    for (const [k, v] of Object.entries(u.$push || {})) {
      const items = v && v.$each ? v.$each : [v];
      let arr = [...(d[k] || []), ...clone(items).map((x) => (x && typeof x === 'object' && !x._id && k === 'messages' ? { _id: (++n).toString(16).padStart(24, 'f'), ...x } : x))];
      if (v && v.$slice) arr = arr.slice(v.$slice);
      d[k] = arr;
    }
    if (inserting) Object.assign(d, clone(u.$setOnInsert || {}));
  }
  return {
    docs,
    find: (f = {}) => chain(clone(docs.filter((d) => matches(d, f)))),
    findOne: (f = {}) => chain(clone(docs.find((d) => matches(d, f)) || null)),
    findById: (id) => chain(clone(docs.find((d) => same(d._id, id)) || null)),
    async create(o) {
      if (o.user && docs.some((d) => same(d.user, o.user))) { const e = new Error('dup'); e.code = 11000; throw e; }
      const d = { _id: (++n).toString(16).padStart(24, '0'), ...defaults(), createdAt: new Date(), ...clone(o) };
      docs.push(d);
      return { ...clone(d), toObject() { return clone(d); } };
    },
    findOneAndUpdate(f, u, o = {}) {
      let d = docs.find((x) => matches(x, f));
      if (!d && !o.upsert) return chain(null);
      const ins = !d;
      if (!d) { d = { _id: (++n).toString(16).padStart(24, '0'), ...defaults() }; docs.push(d); }
      const before = clone(d);
      apply(d, u, ins);
      return chain(clone(o.returnDocument === 'after' ? d : before));
    },
    async updateOne(f, u, o = {}) {
      let d = docs.find((x) => matches(x, f));
      if (!d && !o.upsert) return {};
      const ins = !d;
      if (!d) { d = { _id: (++n).toString(16).padStart(24, '0'), ...defaults(), ...clone(Object.fromEntries(Object.entries(f).filter(([, v]) => typeof v !== 'object'))) }; docs.push(d); }
      apply(d, u, ins);
      return {};
    },
  };
}

const ADA = 'a'.repeat(24);
const TOLU = 'b'.repeat(24);
let rid = 0;
const reqId = () => `req-${Date.now()}-${++rid}`;

async function setup(t, { ai = 'default', limits = {}, failEmails = 0, extra = {} } = {}) {
  const SupportChat = model(() => ({ status: 'ai', messages: [], adminUnread: 0, studentUnread: 0, alertedAt: null, aiDay: '', aiToday: 0, aiTotal: 0, aiBusyUntil: new Date(0), lastRequestId: '', handoffReason: '' }));
  const SupportUsage = model(() => ({ aiCalls: 0 }));
  const User = model();
  User.docs.push({ _id: ADA, fullName: 'Ada Okafor', email: 'ada@example.com', level: 400 }, { _id: TOLU, fullName: 'Tolu Bello', email: 'tolu@example.com', level: 300 });
  let clock = new Date('2026-12-14T10:00:00Z');
  const asked = [];
  const emails = [];
  // A scripted assistant: hands over when the student mentions "refund", fails on "explode".
  const fakeAi = async ({ history, name }) => {
    asked.push({ history: history.map((m) => [m.from, m.text]), name });
    const last = history[history.length - 1].text;
    if (/explode/.test(last)) throw new Error('boom');
    if (/refund/i.test(last)) return { reply: 'I’ll pass this to the team. What is your payment reference?', handoff: true, reason: 'refund request' };
    return { reply: `Answer to: ${last}`, handoff: false, reason: '' };
  };
  const app = express();
  app.use(express.json());
  const authenticate = (req, res, next) => { const u = req.get('x-user'); if (!u) return res.status(401).json({ message: 'login' }); req.userId = u; next(); };
  const authenticateAdmin = (req, res, next) => (req.get('x-admin') ? next() : res.status(403).json({ message: 'admin' }));
  app.use('/api/support', createSupportRouter({
    SupportChat, SupportUsage, User, authenticate, authenticateAdmin, now: () => clock, limits, ...extra,
    ai: ai === 'default' ? fakeAi : ai, notify: async (e) => { if (failEmails > 0) { failEmails -= 1; throw new Error('Brevo down'); } emails.push(e); },
  }));
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/support`;
  async function call(method, path, body, who = ADA) {
    const h = { 'Content-Type': 'application/json' };
    if (who === 'admin') h['x-admin'] = '1'; else if (who) h['x-user'] = who;
    const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  const say = (text, who = ADA, id = reqId()) => call('POST', '/chat/messages', { text, requestId: id }, who);
  const tick = (ms) => { clock = new Date(clock.getTime() + ms); };
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return { call, say, tick, flush, asked, emails, SupportChat, SupportUsage, User };
}

test('the assistant answers, hands a refund to the team, and the admin is emailed once until they reply', async (t) => {
  const f = await setup(t);
  const empty = await f.call('GET', '/chat');
  assert.deepEqual(empty.body, { exists: false, status: 'ai', unread: 0, messages: [], assistant: true });
  assert.equal((await f.call('GET', '/chat', undefined, null)).status, 401);

  const one = await f.say('How do I remove ads?');
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.messages.map((m) => [m.from, m.text]), [['student', 'How do I remove ads?'], ['ai', 'Answer to: How do I remove ads?']]);
  assert.equal(f.asked[0].name, 'Ada', 'only the first name goes to the assistant');

  const two = await f.say('I paid but I want a refund');
  assert.equal(two.body.status, 'waiting');
  assert.deepEqual(two.body.messages.slice(-2).map((m) => m.from), ['ai', 'system']);
  await f.flush();
  assert.equal(f.emails.length, 1);
  assert.match(f.emails[0].why, /handed to you by Bo \(refund request\)/);
  assert.equal(f.emails[0].name, 'Ada Okafor');
  assert.match(f.emails[0].link, /admin-support\?chat=/);

  // while waiting, the assistant stays quiet and no second email goes out
  const three = await f.say('My reference is T123');
  assert.equal(three.body.messages[three.body.messages.length - 1].from, 'student');
  assert.equal(f.asked.length, 2);
  await f.flush();
  assert.equal(f.emails.length, 1);

  // admin side
  assert.equal((await f.call('GET', '/admin/summary')).status, 403);
  const sum = (await f.call('GET', '/admin/summary', undefined, 'admin')).body;
  assert.equal(sum.needsYou, 1);
  assert.equal(sum.assistant, true);
  const list = (await f.call('GET', '/admin/chats', undefined, 'admin')).body.chats;
  assert.equal(list.length, 1);
  assert.equal(list[0].user.name, 'Ada Okafor');
  assert.equal(list[0].handoffReason, 'refund request');
  assert.equal(list[0].lastText, 'My reference is T123');
  const id = list[0].id;
  const open = (await f.call('GET', `/admin/chats/${id}`, undefined, 'admin')).body;
  assert.equal(open.messages.length, 6);
  assert.equal(open.aiToday, 2);
  assert.equal((await f.call('GET', `/admin/chats/nope`, undefined, 'admin')).status, 404);

  const reply = await f.call('POST', `/admin/chats/${id}/messages`, { text: 'Thanks Ada, checking now.' }, 'admin');
  assert.equal(reply.body.status, 'human');
  assert.deepEqual((await f.call('GET', '/chat/unread')).body, { unread: 1, status: 'human' });
  const seen = await f.call('GET', '/chat?read=1');
  assert.equal(seen.body.unread, 0);
  assert.equal(seen.body.messages[seen.body.messages.length - 1].from, 'admin');

  // the student answers the admin: one new email, because the admin replied since the last one
  await f.say('Okay, thank you');
  await f.flush();
  assert.equal(f.emails.length, 2);
  assert.match(f.emails[1].why, /replied in a chat you took over/);
  assert.equal((await f.call('GET', '/admin/summary', undefined, 'admin')).body.needsYou, 1, 'human chat with an unread student message');

  // hand back to the assistant; it sees the admin's message in its history
  assert.equal((await f.call('POST', `/admin/chats/${id}/status`, { status: 'ai' }, 'admin')).body.status, 'ai');
  const back = await f.say('One more question');
  assert.equal(back.body.messages[back.body.messages.length - 1].text, 'Answer to: One more question');
  assert.ok(f.asked[2].history.some(([from, text]) => from === 'admin' && text === 'Thanks Ada, checking now.'));
  assert.ok(!f.asked[2].history.some(([from]) => from === 'system'), 'system notes are not sent to the assistant');
  assert.equal((await f.call('POST', `/admin/chats/${id}/status`, { status: 'resolved' }, 'admin')).body.status, 'ai');
  assert.equal((await f.call('POST', `/admin/chats/${id}/status`, { status: 'nonsense' }, 'admin')).status, 400);
});

test('talk to a person, retries, limits and failures', async (t) => {
  const f = await setup(t, { limits: { aiPerStudentDay: 2, studentPerHour: 6 } });
  const p = await f.call('POST', '/chat/person', {});
  assert.equal(p.body.status, 'waiting');
  assert.equal(p.body.messages[0].from, 'system');
  await f.flush();
  assert.equal(f.emails.length, 1);
  assert.match(f.emails[0].why, /asked to talk to a person/);
  await f.call('POST', '/chat/person', {});
  await f.flush();
  assert.equal(f.emails.length, 1, 'asking twice sends no second email');

  // Tolu: the same request sent twice is saved once
  const id = reqId();
  await f.say('Hello', TOLU, id);
  const again = await f.say('Hello', TOLU, id);
  assert.equal(again.body.messages.filter((m) => m.from === 'student').length, 1);
  assert.equal(f.asked.length, 1);
  assert.equal((await f.say('x'.repeat(1001), TOLU)).status, 400);
  assert.equal((await f.call('POST', '/chat/messages', { text: 'hi', requestId: 'bad id!' }, TOLU)).status, 400);

  // the assistant fails: a note, no crash, and the chat stays with the assistant
  const boom = await f.say('please explode', TOLU);
  assert.equal(boom.body.status, 'ai');
  assert.match(boom.body.messages[boom.body.messages.length - 1].text, /couldn't reply just now/);

  // daily limit (2 for this test): the third question gets a limit note instead of a call
  const calls = f.asked.length;
  await f.say('second real question', TOLU);
  const capped = await f.say('third question', TOLU);
  assert.equal(f.asked.length, calls + 1);
  assert.match(capped.body.messages[capped.body.messages.length - 1].text, /reached today's limit/);
  f.tick(24 * 3600000);
  const nextDay = await f.say('new day', TOLU);
  assert.equal(nextDay.body.messages[nextDay.body.messages.length - 1].from, 'ai');

  // too many messages in an hour
  for (let i = 0; i < 6; i++) await f.say(`spam ${i}`, ADA);
  assert.equal((await f.say('one more', ADA)).status, 429);

  // admin filters
  const all = (await f.call('GET', '/admin/chats?filter=all', undefined, 'admin')).body.chats;
  assert.equal(all.length, 2);
  assert.equal((await f.call('GET', '/admin/chats?filter=ai', undefined, 'admin')).body.chats[0].user.name, 'Tolu Bello');
  assert.equal((await f.call('GET', '/admin/chats?filter=all&q=tolu', undefined, 'admin')).body.chats.length, 1);
});

test('with no assistant key, messages go straight to the team', async (t) => {
  const f = await setup(t, { ai: null });
  assert.equal((await f.call('GET', '/chat')).body.assistant, false);
  assert.equal((await f.call('GET', '/admin/summary', undefined, 'admin')).body.assistant, false);
  const r = await f.say('Is anyone there?');
  assert.equal(r.body.status, 'waiting');
  await f.flush();
  assert.equal(f.emails.length, 1);
});

test('the OpenAI call: sends the rules and history, reads the JSON reply', async () => {
  const { systemPrompt } = require('../utils/supportKnowledge');
  const sent = [];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization });
    const reply = sent.length === 1 ? { reply: 'Open Settings → Ads.', handoff: false, reason: '' } : sent.length === 2 ? { reply: 'Passing you on.', handoff: true, reason: 'payment issue' } : {};
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(reply) } }] }) };
  };
  const answer = createOpenAiSupport({ apiKey: 'sk-test', fetchImpl });
  const history = [{ from: 'student', text: 'remove ads?' }, { from: 'admin', text: 'Hi from the team' }, { from: 'student', text: 'ok' }];
  assert.deepEqual(await answer({ history, name: 'Ada' }), { reply: 'Open Settings → Ads.', handoff: false, reason: '' });
  const body = sent[0].body;
  assert.equal(body.model, 'gpt-4.1-mini');
  assert.equal(body.response_format.type, 'json_object');
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /first name: Ada/);
  assert.doesNotMatch(body.messages[0].content, /₦1,000/, 'ads are switched off, so Bo does not offer the ad-free option');
  assert.match(body.messages[0].content, /no ads on Bambo at the moment/);
  assert.match(body.messages[0].content, /5 free AI credits a day/);
  assert.match(body.messages[0].content, /you both get 3 bonus credits/);
  assert.match(body.messages[0].content, /no way to buy AI credits yet/, 'payments not live in this test');
  assert.match(body.messages[0].content, /Clerk a patient: 2 new cases a day/);
  assert.match(body.messages[0].content, /Never say a feature is unlimited/);
  process.env.CLERKING_DAILY_CASES = '3';
  assert.match(systemPrompt('Ada'), /Clerk a patient: 3 new cases a day/, 'follows the server setting');
  delete process.env.CLERKING_DAILY_CASES;
  assert.match(systemPrompt('Ada', { ads: true, payments: true }), /₦1,000 for 30 days/, 'with BAMBO_ADS=on and Paystack set, Bo knows about the ad-free option');
  const soon = systemPrompt('Ada', { ads: true, payments: false });
  assert.match(soon, /see a few ads/, 'ads on without Paystack: Bo knows there are ads');
  assert.doesNotMatch(soon, /₦1,000/, 'but never asks anyone to pay');
  const savedKey = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_' + 'z'.repeat(20);
  assert.doesNotMatch(systemPrompt('Ada', { ads: true }), /₦1,000/, 'a Paystack test key is not live: Bo still says payments are coming');
  process.env.PAYSTACK_SECRET_KEY = 'sk_live_' + 'z'.repeat(20);
  assert.match(systemPrompt('Ada', { ads: true }), /₦1,000 for 30 days/, 'the live key opens it');
  assert.match(systemPrompt('Ada', { ads: true }), /50 credits for ₦500, or 150 credits for ₦1,000/, 'and Bo knows the credit packs');
  if (savedKey === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = savedKey;
  assert.doesNotMatch(body.messages[0].content, /NBME|UWorld|First Aid/);
  assert.deepEqual(body.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(body.messages[2].content, /Bambo team wrote/);
  assert.equal(sent[0].auth, 'Bearer sk-test');
  assert.equal((await answer({ history, name: '' })).handoff, true);
  await assert.rejects(() => answer({ history, name: '' }), /no reply/);
});

test('a failed alert email is tried again on the next student message', async (t) => {
  const f = await setup(t, { failEmails: 1 });
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  t.after(() => { console.error = orig; });
  await f.call('POST', '/chat/person', {});
  await f.flush();
  assert.equal(f.emails.length, 0);
  assert.ok(errors.some((e) => /support alert email failed: Brevo down/.test(e)));
  assert.equal(f.SupportChat.docs[0].alertedAt, null, 'the mark is cleared so it can try again');
  await f.say('Hello? Anyone there?');
  await f.flush();
  assert.equal(f.emails.length, 1);
  assert.match(f.emails[0].why, /is waiting for you/);
  await f.say('Still here');
  await f.flush();
  assert.equal(f.emails.length, 1, 'still one email per chat until you reply');
});

test('Bo can link to the essay pages, but never outside Bambo', async () => {
  const actions = [
    { label: 'Open Essay past questions', to: '/essays' },
    { label: 'Send a paper', to: '/essays/send' },
    { label: 'Elsewhere', to: 'https://example.com/essays' },
  ];
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: 'Here it is.', handoff: false, reason: '', actions }) } }] }) });
  const answer = createOpenAiSupport({ apiKey: 'sk-test', fetchImpl });
  const out = await answer({ history: [{ from: 'student', text: 'essays?' }], name: 'Ada' });
  assert.deepEqual(out.actions.map((a) => a.to), ['/essays', '/essays/send']);
  const bad = createOpenAiSupport({ apiKey: 'sk-test', fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: 'x', actions: [{ label: 'Bad', to: '/essays-evil//x' }, { label: 'Admin', to: '/admin-essays' }] }) } }] }) }) });
  assert.equal((await bad({ history: [{ from: 'student', text: 'x' }], name: '' })).actions, undefined);
});

test('Bo can link to the Study planner', async () => {
  const actions = [{ label: 'Open Study planner', sub: 'Your daily plan', to: '/study-plan' }, { label: 'Wrong', to: '/study-planner' }];
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ reply: 'Here it is.', handoff: false, reason: '', actions }) } }] }) });
  const out = await createOpenAiSupport({ apiKey: 'sk-test', fetchImpl })({ history: [{ from: 'student', text: 'take me to the planner' }], name: 'Ada' });
  assert.deepEqual(out.actions.map((a) => a.to), ['/study-plan']);
});

test('Bo knows when a class has no subjects yet and whether the course rep card was sent', async (t) => {
  const COURSE = 'c'.repeat(24);
  const Subject = { countDocuments: async (f) => (String(f.courseId) === COURSE && f.level === 400 ? 0 : 5) };
  const ClassLead = { findOne: (f) => chain(f.userId === TOLU ? { _id: 'lead1' } : null) };
  const f = await setup(t, { extra: { Subject, ClassLead } });
  Object.assign(f.User.docs[0], { courseId: COURSE });
  Object.assign(f.User.docs[1], { courseId: COURSE });
  const ada = (await f.call('GET', '/context')).body;
  assert.equal(ada.classSubjects, 0);
  assert.equal(ada.sentClassDetails, false);
  const tolu = (await f.call('GET', '/context', undefined, TOLU)).body;
  assert.equal(tolu.classSubjects, 5);
  assert.equal(tolu.sentClassDetails, true);
  const { systemPrompt } = require('../utils/supportKnowledge');
  const p = systemPrompt('Ada', { context: ada });
  assert.match(p, /Their class has no subjects on Bambo yet/);
  assert.match(p, /haven't sent their course rep's details/);
  assert.match(p, /Send to Bo/);
  assert.match(p, /Class Rep badge/);
  assert.match(systemPrompt('Tolu', { context: tolu }), /Subjects on Bambo for their class: 5/);
});

test('Bo knows about Blind and Tutor mode', () => {
  const { systemPrompt } = require('../utils/supportKnowledge');
  const p = systemPrompt('Ada');
  assert.match(p, /Blind and Tutor mode/);
  assert.match(p, /Check answer/);
  assert.match(p, /never count on the leaderboard/);
});
