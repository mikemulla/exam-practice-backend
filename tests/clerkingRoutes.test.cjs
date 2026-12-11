const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createClerkingRouter } = require('../routes/clerkingRoutes');
const { factList, patientInstructions, validatePatientReply } = require('../clerking/ai');
const library = require('../clerking');

process.env.JWT_SECRET = 'isolated-clerking-test-secret';
const oid = n => String(n).padStart(24, '0');
const clone = v => structuredClone(v);

// Minimal in-memory stand-in for the ClerkingSession model.
function sessions() {
  const docs = [];
  const matches = (d, f) => Object.entries(f).every(([k, v]) => {
    if (v && typeof v === 'object' && '$gte' in v) return new Date(d[k]) >= new Date(v.$gte);
    if (v && typeof v === 'object' && '$lt' in v) return new Date(d[k]) < new Date(v.$lt);
    if (v === null) return d[k] == null;
    return String(d[k]) === String(v);
  });
  const chain = v => { const p = Promise.resolve(v); p.select = () => chain(v); p.sort = () => chain(v); p.limit = () => chain(v); p.lean = () => chain(v); return p; };
  return {
    docs,
    find: f => chain(clone(docs.filter(d => matches(d, f)))),
    findOne: async f => { const d = docs.filter(x => matches(x, f)).sort((a, b) => b.startedAt - a.startedAt)[0]; return d ? clone(d) : null; },
    async create(doc) { const d = { _id: oid(5000 + docs.length), status: 'clerking', mode: 'guided', covered: [], examined: [], requested: [], events: [], vivaTurns: [], aiCalls: 0, busyUntil: new Date(0), ...clone(doc) }; docs.push(d); return clone(d); },
    async findOneAndUpdate(f, u) {
      const d = docs.find(x => matches(x, f)); if (!d) return null;
      Object.assign(d, clone(u.$set || {}));
      for (const [k, v] of Object.entries(u.$push || {})) d[k].push(...clone(v.$each || [v]));
      for (const [k, v] of Object.entries(u.$addToSet || {})) for (const x of (v.$each || [v])) if (!d[k].includes(x)) d[k].push(x);
      for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + v;
      return clone(d);
    },
    async updateOne(f, u) { const d = docs.find(x => matches(x, f)); if (d) Object.assign(d, clone(u.$set || {})); return {}; },
    async updateMany(f, u) { for (const d of docs.filter(x => matches(x, f))) Object.assign(d, clone(u.$set || {})); return {}; },
  };
}

async function fixture(t, { level = 400, reserveCase } = {}) {
  const S = sessions();
  const calls = [];
  let reserved = 0;
  const app = express(); app.use(express.json());
  app.use('/api/clerking', createClerkingRouter({
    User: { findById: () => ({ select: () => ({ lean: async () => ({ _id: oid(1), level }) }) }) },
    ClerkingSession: S,
    generate: async ({ c, language, turns }) => { calls.push({ c: c.id, language, last: turns.at(-1) }); return { reply: 'Since Monday, doctor.', covered: [0, 3] }; },
    reserveCase: reserveCase || (async () => { reserved += 1; }),
    reserveMessage: async () => {},
    casesLeftToday: async () => 2,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/clerking`;
  const call = async (method, path, body, user = oid(1)) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { call, S, calls, reservedCount: () => reserved };
}

test('the patient prompt keeps to the facts and the reply is checked', () => {
  const c = library.getCase('med-01');
  const facts = factList(c);
  assert.equal(facts[0].section, 'biodata');
  const prompt = patientInstructions(c, 'pidgin');
  assert.match(prompt, /Never invent a new symptom/);
  assert.match(prompt, /Pidgin/);
  assert.equal(prompt.includes(c.answer.diagnosis), false, 'the diagnosis is never given to the patient');
  assert.deepEqual(validatePatientReply({ reply: ' No o. ', covered: [1, 1, 99, -1, 'x'] }, facts.length), { reply: 'No o.', covered: [1] });
  assert.throws(() => validatePatientReply({ reply: '' }, 5), /didn't answer/);
});

test('case picker by level, starting, resuming, asking, examining and requesting tests', async t => {
  const f = await fixture(t);
  const picker = await f.call('GET', '/cases');
  assert.equal(picker.status, 200);
  const open400 = (posting) => library.CASES.filter(c => c.posting === posting && Math.min(...c.levels) <= 400).length;
  assert.deepEqual(picker.body.main.map(p => [p.posting, p.cases.length]), [['medicine', open400('medicine')], ['surgery', open400('surgery')]]);
  assert.ok(picker.body.main[0].cases.some(c => c.id === 'med-01'));
  assert.ok(!picker.body.main[0].cases.some(c => c.id === 'med-02'), 'final-year cases stay hidden at 400L');
  assert.equal(JSON.stringify(picker.body).includes('checklist'), false);
  assert.equal(picker.body.consultants.length, 2);

  assert.equal((await f.call('POST', '/sessions', { caseId: 'med-02' })).body.reason, 'level', '600L case is closed at 400L');
  assert.equal((await f.call('POST', '/sessions', { caseId: 'nope' })).status, 404);

  const started = await f.call('POST', '/sessions', { caseId: 'med-01', language: 'pidgin' });
  assert.equal(started.status, 201);
  const id = started.body.id;
  assert.match(started.body.turns[0].text, /breath dey cut/);
  assert.ok(started.body.progress.every(p => !p.done));
  assert.ok(started.body.systems.some(s => s.key === 'cvs' && s.label === 'Cardiovascular'));
  for (const key of ['answer', 'checklist', 'investigations', 'history']) assert.equal(key in started.body.case, false);
  const again = await f.call('POST', '/sessions', { caseId: 'med-01', language: 'english' });
  assert.equal(again.body.id, id, 'reopening carries on with the same patient');
  assert.equal(f.reservedCount(), 1, 'carrying on does not use another case');

  assert.equal((await f.call('POST', `/sessions/${id}/messages`, { text: '' })).status, 400);
  const asked = await f.call('POST', `/sessions/${id}/messages`, { text: 'When did the breathlessness start?' });
  assert.equal(asked.status, 200);
  assert.deepEqual(f.calls[0], { c: 'med-01', language: 'pidgin', last: { role: 'student', text: 'When did the breathlessness start?' } });
  assert.deepEqual(asked.body.turns.slice(-2).map(x => x.role), ['student', 'patient']);
  const done = Object.fromEntries(asked.body.progress.map(p => [p.key, p.done]));
  assert.equal(done.biodata, true);
  assert.equal(done.hpc, true);
  assert.equal(done.drugs, false);

  const exam = await f.call('POST', `/sessions/${id}/examine`, { system: 'cvs' });
  assert.match(exam.body.finding.text, /JVP raised/);
  assert.equal(exam.body.findings.length, 1);
  assert.equal((await f.call('POST', `/sessions/${id}/examine`, { system: 'pelvic' })).status, 400);

  const tests = await f.call('POST', `/sessions/${id}/investigations`, { request: 'FBC and a chest xray please' });
  assert.deepEqual(tests.body.matched.map(m => m.test), ['Full blood count', 'Chest X-ray']);
  const none = await f.call('POST', `/sessions/${id}/investigations`, { request: 'serum ferritin' });
  assert.equal(none.body.matched.length, 0);
  assert.match(none.body.note, /isn't available/);
  assert.equal(none.body.results.length, 2, 'earlier results stay on the session');

  assert.equal((await f.call('GET', `/sessions/${id}`, null, oid(2))).status, 404, 'other students cannot open it');
});

test('the daily case limit and level rules', async t => {
  const limited = await fixture(t, { reserveCase: async () => { throw Object.assign(new Error('You have started 2 cases today.'), { status: 429, reason: 'daily_cases' }); } });
  const r = await limited.call('POST', '/sessions', { caseId: 'med-01' });
  assert.equal(r.status, 429);
  assert.equal(r.body.reason, 'daily_cases');
  const pre = await fixture(t, { level: 300 });
  const picker = await pre.call('GET', '/cases');
  assert.deepEqual(picker.body.main, []);
  assert.equal((await pre.call('POST', '/sessions', { caseId: 'med-01' })).body.reason, 'level');
});

test('marking: the server clamps marks and adds up the score', () => {
  const { scoreMarking, markerInstructions } = require('../clerking/marking');
  const c = library.getCase('med-01');
  const m = scoreMarking(c, { items: [{ id: 'orthopnoea', awarded: 2 }, { id: 'drugs', awarded: 99 }, { id: 'pnd', awarded: -4 }, { id: 'made-up', awarded: 50 }, { id: 'dd-hhd', awarded: 6 }], feedback: 'Sit down.', missed: ['Salt intake'], viva: 'Define heart failure.' });
  assert.equal(m.items.find(i => i.id === 'drugs').awarded, 3, 'capped at the item points');
  assert.equal(m.items.find(i => i.id === 'pnd').awarded, 0);
  assert.equal(m.total, 11);
  assert.equal(m.sections.find(s => s.key === 'history').score, 5);
  assert.equal(m.sections.find(s => s.key === 'differentials').score, 6);
  const strict = markerInstructions(c, library.CONSULTANTS.thunder);
  assert.match(strict, /Thunder/);
  assert.match(strict, /never the student's tribe/i);
  assert.match(strict, /same way whatever your personality/);
});

test('presenting to a consultant marks the case once and reveals the answer', async t => {
  const S = sessions();
  const app = express(); app.use(express.json());
  let seen = null;
  app.use('/api/clerking', createClerkingRouter({
    User: { findById: () => ({ select: () => ({ lean: async () => ({ _id: oid(1), level: 600 }) }) }) },
    ClerkingSession: S,
    generate: async () => ({ reply: 'Yes.', covered: [] }),
    mark: async ({ c, consultantId, presentation }) => { seen = { consultantId, presentation }; return require('../clerking/marking').scoreMarking(c, { items: c.checklist.map(i => ({ id: i.id, awarded: i.points })), feedback: 'Hmm. Not bad.', missed: [], viva: 'Define heart failure.' }); },
    reserveCase: async () => {}, reserveMessage: async () => {}, casesLeftToday: async () => 1,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/clerking`;
  const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: oid(1), role: 'user' }, process.env.JWT_SECRET) };
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };
  const { body: s } = await call('POST', '/sessions', { caseId: 'med-01' });
  assert.equal(s.result, null);
  assert.equal((await call('POST', `/sessions/${s.id}/present`, { consultant: 'nobody', summary: 'x'.repeat(30) })).status, 400);
  assert.equal((await call('POST', `/sessions/${s.id}/present`, { consultant: 'thunder', summary: 'short' })).status, 400);
  const marked = await call('POST', `/sessions/${s.id}/present`, { consultant: 'thunder', summary: '58-year-old hypertensive man off treatment with orthopnoea and PND.', differentials: 'Hypertensive heart disease in CCF; DCM', investigations: 'ECG, echo', management: 'Furosemide, lisinopril' });
  assert.equal(marked.status, 200);
  assert.equal(seen.consultantId, 'thunder');
  assert.equal(marked.body.status, 'marked');
  assert.equal(marked.body.result.score, 100);
  assert.equal(marked.body.result.consultant.nickname, 'Thunder');
  assert.match(marked.body.result.answer.diagnosis, /Hypertensive heart disease/);
  assert.equal(marked.body.result.sections.length, 6);
  assert.equal((await call('POST', `/sessions/${s.id}/present`, { consultant: 'ngozi', summary: 'y'.repeat(30) })).body.reason, 'presented', 'marked once');
  assert.equal((await call('POST', `/sessions/${s.id}/messages`, { text: 'hello' })).body.reason, 'presented');
  const picker = await call('GET', '/cases');
  assert.equal(picker.body.main[0].cases.find(c => c.id === 'med-01').best, 100);
});


test('guided/blind mode, findings in the chat in order, viva reply and the dashboard summary', async t => {
  const S = sessions();
  const app = express(); app.use(express.json());
  let vivaCalls = 0;
  app.use('/api/clerking', createClerkingRouter({
    User: { findById: () => ({ select: () => ({ lean: async () => ({ _id: oid(1), level: 600 }) }) }) },
    ClerkingSession: S,
    generate: async () => ({ reply: 'Yes doctor.', covered: [] }),
    mark: async ({ c }) => require('../clerking/marking').scoreMarking(c, { items: c.checklist.map(i => ({ id: i.id, awarded: i.points })), feedback: 'Good.', missed: [], viva: 'What does an S3 tell you?' }),
    viva: async ({ turns, message, consultantId }) => { vivaCalls++; assert.equal(turns[0].ask, 'What does an S3 tell you?'); assert.equal(consultantId, 'ngozi'); return { reply: `Yes, ${message}. Well done, my dear.`, grade: 'correct', ask: 'Which drugs improve survival?' }; },
    reserveCase: async () => {}, reserveMessage: async () => {}, casesLeftToday: async () => 1,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/clerking`;
  const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: oid(1), role: 'user' }, process.env.JWT_SECRET) };
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };

  assert.deepEqual((await call('GET', '/summary')).body, { casesLeftToday: 1, marked: 0, best: null, resume: null });
  const { body: s } = await call('POST', '/sessions', { caseId: 'med-01', mode: 'blind' });
  assert.equal(s.mode, 'blind');
  assert.deepEqual(s.events, []);
  const { body: s2 } = await call('POST', '/sessions', { caseId: 'med-02', mode: 'nonsense' });
  assert.equal(s2.mode, 'guided', 'unknown modes fall back to guided');

  await call('POST', `/sessions/${s.id}/examine`, { system: 'cvs' });
  await call('POST', `/sessions/${s.id}/investigations`, { request: 'ECG and CXR' });
  await call('POST', `/sessions/${s.id}/examine`, { system: 'cvs' }); // again: no second card
  const lab = await call('POST', `/sessions/${s.id}/investigations`, { request: 'chest x-ray, FBC' });
  assert.deepEqual(lab.body.events.map(e => `${e.kind}:${e.key}`), ['exam:cvs', 'lab:ECG', 'lab:Chest X-ray', 'lab:Full blood count']);
  assert.match(lab.body.events[0].text, /JVP/);
  assert.equal(lab.body.events[0].label, 'Cardiovascular');
  assert.equal(lab.body.matched.length, 2, 'asking again still shows the result');

  assert.equal((await call('POST', `/sessions/${s.id}/viva`, { answer: 'Volume overload' })).body.reason, 'not_marked');
  await call('POST', `/sessions/${s.id}/present`, { consultant: 'ngozi', summary: 'A 58-year-old hypertensive man with orthopnoea and PND.' });
  assert.equal((await call('POST', `/sessions/${s.id}/viva`, { answer: 'x' })).status, 400);
  const v = await call('POST', `/sessions/${s.id}/viva`, { answer: 'A dilated, failing ventricle' });
  assert.equal(v.status, 200);
  assert.equal(v.body.result.vivaReply.grade, 'correct', 'pages from before the update still see the first exchange');
  assert.match(v.body.result.vivaReply.reply, /failing ventricle/);
  assert.equal(v.body.result.vivaChat.done, false, 'the viva carries on');
  const ended = await call('POST', `/sessions/${s.id}/viva/end`);
  assert.equal(ended.body.result.vivaChat.done, true);
  assert.equal((await call('POST', `/sessions/${s.id}/viva`, { answer: 'Again' })).body.reason, 'viva_over');
  assert.equal(vivaCalls, 1);
  const after = (await call('GET', '/summary')).body;
  assert.deepEqual([after.casesLeftToday, after.marked, after.best], [1, 1, 100]);
  assert.equal(after.resume.caseId, 'med-02', 'the marked case is done; the other one is still open to continue');
});

test('viva prompt keeps the consultant fair and in character', () => {
  const { vivaInstructions, cleanVivaTurn } = require('../clerking/marking');
  const c = library.getCase('med-01');
  const text = vivaInstructions(c, library.CONSULTANTS.thunder);
  assert.match(text, /Thunder/);
  assert.match(text, /at most 80 words/);
  assert.match(text, /same way whatever your personality/);
  assert.match(text, /never the student's tribe/i);
  assert.match(text, /never changes their score/);
  for (const q of c.viva) assert.ok(text.includes(q), 'the case viva questions are there to draw on');
  // Thunder stays harsh on every turn and is shocked by strange answers; Aunty Ngozi stays gentle.
  assert.match(text, /Don't get softer as the viva goes on/);
  assert.match(text, /strict and harsh/);
  assert.match(text, /Ehn\?! Say that again/);
  assert.match(text, /never insult the student as a person/);
  assert.match(text, /Go and read\. Tomorrow I will ask you again\./);
  const gentle = vivaInstructions(c, library.CONSULTANTS.ngozi);
  assert.doesNotMatch(gentle, /strict and harsh/);
  assert.match(gentle, /Oh dear\. No, my dear/);
  for (const k of Object.keys(library.CONSULTANTS)) assert.ok(library.CONSULTANTS[k].shocked.length >= 3, `${k} has shocked lines`);
  // The server tidies the AI's turn: known grade, no new question on the final turn, a case question if it forgot one.
  const opening = [{ role: 'consultant', text: '', ask: c.viva[0] }];
  assert.deepEqual(cleanVivaTurn(c, opening, { reply: ' Good. ', grade: 'brilliant', ask: '' }, false), { reply: 'Good.', grade: 'partly', ask: c.viva[1] });
  assert.equal(cleanVivaTurn(c, opening, { reply: 'Go and read.', grade: 'correct', ask: 'One more?' }, true).ask, '');
  assert.throws(() => cleanVivaTurn(c, opening, { reply: '  ', grade: 'correct', ask: '' }, false), /couldn't reply/);
});

test('a viva turn sends the conversation to Gemini and reads the reply', async () => {
  const { vivaTurn } = require('../clerking/marking');
  const c = library.getCase('med-01');
  process.env.GEMINI_API_KEY = 'test-key';
  let sent;
  const fetchImpl = async (url, opts) => { sent = { url, body: JSON.parse(opts.body) }; return { ok: true, status: 200, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ reply: 'Correct, my dear.', grade: 'correct', ask: 'Name two causes in Nigeria.' }) }] } }] }) }; };
  const turns = [{ role: 'consultant', text: '', ask: 'Define heart failure.' }];
  const out = await vivaTurn({ c, consultantId: 'ngozi', turns, message: 'The heart cannot meet demand', final: false, missed: ['Salt'], fetchImpl });
  assert.deepEqual(out, { reply: 'Correct, my dear.', grade: 'correct', ask: 'Name two causes in Nigeria.' });
  const ctx = JSON.parse(sent.body.contents[0].parts[0].text);
  assert.deepEqual(ctx.conversation, [{ from: 'you', text: 'Define heart failure.' }]);
  assert.equal(ctx.studentSays, 'The heart cannot meet demand');
  assert.equal(ctx.final, false);
  assert.match(sent.body.systemInstruction.parts[0].text, /Aunty Ngozi|Ngozi/);
  delete process.env.GEMINI_API_KEY;
});

test('the viva is a conversation: answers, the student asking too, a reply limit and the final turn', async t => {
  const S = sessions();
  const app = express(); app.use(express.json());
  const seen = [];
  let n = 0;
  app.use('/api/clerking', createClerkingRouter({
    User: { findById: () => ({ select: () => ({ lean: async () => ({ _id: oid(1), level: 600 }) }) }) },
    ClerkingSession: S,
    generate: async () => ({ reply: 'Yes doctor.', covered: [] }),
    mark: async ({ c }) => require('../clerking/marking').scoreMarking(c, { items: c.checklist.map(i => ({ id: i.id, awarded: 1 })), feedback: 'Hmm.', missed: ['Salt intake'], viva: 'Define heart failure.' }),
    viva: async (args) => {
      seen.push(args); n++;
      if (args.final) return { reply: 'That will do. Read on ARNIs.', grade: 'correct', ask: '' };
      if (/\?$/.test(args.message)) return { reply: 'Because the ventricle is stiff.', grade: 'question', ask: `Question ${n + 1}?` };
      return { reply: `Reply ${n}.`, grade: n === 1 ? 'partly' : 'correct', ask: `Question ${n + 1}?` };
    },
    reserveCase: async () => {}, reserveMessage: async () => {}, casesLeftToday: async () => 1,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/clerking`;
  const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: oid(1), role: 'user' }, process.env.JWT_SECRET) };
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };

  const { body: s } = await call('POST', '/sessions', { caseId: 'med-01' });
  const marked = (await call('POST', `/sessions/${s.id}/present`, { consultant: 'thunder', summary: 'A 58-year-old man with orthopnoea.', differentials: 'Heart failure' })).body;
  const score = marked.result.score;
  assert.deepEqual(marked.result.vivaChat, { turns: [{ role: 'consultant', text: '', ask: 'Define heart failure.', grade: null, at: marked.result.vivaChat.turns[0].at }], done: false, left: 4 });

  const r1 = (await call('POST', `/sessions/${s.id}/viva`, { message: 'The heart cannot pump enough' })).body;
  assert.deepEqual(r1.result.vivaChat.turns.slice(1).map(x => [x.role, x.text, x.ask, x.grade]), [
    ['student', 'The heart cannot pump enough', '', null],
    ['consultant', 'Reply 1.', 'Question 2?', 'partly'],
  ]);
  assert.equal(r1.result.vivaChat.left, 3);
  assert.equal(seen[0].final, false);
  assert.equal(seen[0].turns.length, 1, 'the consultant sees the conversation so far');
  assert.deepEqual(seen[0].missed, ['Salt intake'], 'and what they missed, to probe');
  assert.equal(seen[0].presentation.differentials, 'Heart failure');

  const r2 = (await call('POST', `/sessions/${s.id}/viva`, { message: 'Why does he get worse lying flat?' })).body;
  assert.equal(r2.result.vivaChat.turns.at(-1).grade, 'question', 'the student can ask the consultant too');
  assert.equal(seen[1].turns.length, 3);
  await call('POST', `/sessions/${s.id}/viva`, { message: 'ACE inhibitors and beta blockers' });
  const last = (await call('POST', `/sessions/${s.id}/viva`, { message: 'Spironolactone as well' })).body;
  assert.equal(seen[3].final, true, 'the fourth reply is the final turn');
  assert.deepEqual([last.result.vivaChat.done, last.result.vivaChat.left, last.result.vivaChat.turns.at(-1).ask], [true, 0, '']);
  assert.equal(last.result.vivaChat.turns.length, 9);
  assert.equal(last.result.score, score, 'the viva never changes the score');
  assert.ok(last.result.clerking.history.length > 3, 'the full clerking comes with the result');
  assert.equal((await call('POST', `/sessions/${s.id}/viva`, { message: 'One more thing' })).body.reason, 'viva_over');
  assert.equal(n, 4);
  assert.equal(S.docs[0].aiCalls, 5, 'marking plus four viva replies');

  // A failed AI call doesn't leave the viva stuck.
  const { body: s2 } = await call('POST', '/sessions', { caseId: 'med-02' });
  assert.equal((await call('POST', `/sessions/${s2.id}/present`, { consultant: 'ngozi', summary: 'A 60-year-old woman with a cough.' })).status, 200);
  const busy = S.docs.find(d => String(d._id) === s2.id);
  busy.busyUntil = new Date(Date.now() + 60000);
  assert.equal((await call('POST', `/sessions/${s2.id}/viva`, { message: 'Answer' })).body.reason, 'busy');
  busy.busyUntil = new Date(0);
  assert.equal((await call('POST', `/sessions/${s2.id}/viva`, { message: 'x' })).status, 400);
});

test('older sessions with one viva reply show as a finished conversation', async t => {
  const f = await fixture(t);
  const { body: s } = await f.call('POST', '/sessions', { caseId: 'med-01' });
  const d = f.S.docs[0];
  Object.assign(d, { status: 'marked', consultantId: 'thunder', score: 40, marking: { items: [], sections: [], feedback: 'x', missed: [], viva: 'Define heart failure.' }, vivaReply: { answer: 'Pump failure', reply: 'Partly.', grade: 'partly', at: new Date() } });
  delete d.vivaTurns;
  const { body } = await f.call('GET', `/sessions/${s.id}`);
  assert.deepEqual(body.result.vivaChat.turns.map(x => x.role), ['consultant', 'student', 'consultant']);
  assert.equal(body.result.vivaChat.done, true);
  assert.equal((await f.call('POST', `/sessions/${s.id}/viva`, { message: 'More' })).body.reason, 'viva_over');
});


test('a started case is saved: it can be continued days later, restarted, and the Present form autosaves', async t => {
  const S = sessions();
  let clock = new Date('2026-12-11T08:00:00Z');
  let reserved = 0;
  const app = express(); app.use(express.json());
  app.use('/api/clerking', createClerkingRouter({
    User: { findById: () => ({ select: () => ({ lean: async () => ({ _id: oid(1), level: 600 }) }) }) },
    ClerkingSession: S, now: () => new Date(clock),
    generate: async () => ({ reply: 'Yes doctor.', covered: [] }),
    reserveCase: async () => { reserved++; }, reserveMessage: async () => {}, casesLeftToday: async () => 2 - reserved,
  }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/clerking`;
  const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt.sign({ userId: oid(1), role: 'user' }, process.env.JWT_SECRET) };
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: h, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };
  const tick = (min) => { clock = new Date(clock.getTime() + min * 60000); };

  assert.equal((await call('GET', '/summary')).body.resume, null);
  const { body: s } = await call('POST', '/sessions', { caseId: 'med-01', mode: 'blind' });
  tick(2); await call('POST', `/sessions/${s.id}/messages`, { text: 'What brought you here?' });
  tick(3); await call('POST', `/sessions/${s.id}/examine`, { system: 'cvs' });
  tick(1);
  assert.equal((await call('PUT', `/sessions/${s.id}/draft`, { summary: 'A 58-year-old man', consultant: 'ngozi', management: 'x'.repeat(5000), extra: 'ignored' })).status, 200);

  // Three days later: same case, same session, no new case used, notes still there.
  tick(3 * 24 * 60);
  const summary = (await call('GET', '/summary')).body.resume;
  assert.equal(summary.id, s.id);
  assert.equal(summary.firstName, 'Samuel');
  assert.equal(summary.asked, 1);
  assert.equal(summary.examined, 1);
  assert.equal(summary.drafting, true);
  assert.equal((await call('GET', '/cases')).body.resume.id, s.id);
  const again = await call('POST', '/sessions', { caseId: 'med-01' });
  assert.equal(again.body.id, s.id);
  assert.equal(reserved, 1, 'continuing never uses a new case');
  assert.equal(again.body.mode, 'blind');
  assert.equal(again.body.draft.summary, 'A 58-year-old man');
  assert.equal(again.body.draft.consultant, 'ngozi');
  assert.equal(again.body.draft.management.length, 2000);
  assert.equal(again.body.draft.extra, undefined);
  assert.equal(again.body.activeMs, 6 * 60000, 'the 3-day break is not counted as clerking time');
  const picker = (await call('GET', '/cases')).body;
  assert.equal(picker.main[0].cases.find(c => c.id === 'med-01').inProgress, s.id);

  // Start over: a fresh attempt, uses a new case, the old one can't be continued.
  const fresh = await call('POST', '/sessions', { caseId: 'med-01', restart: true });
  assert.notEqual(fresh.body.id, s.id);
  assert.equal(reserved, 2);
  assert.equal(fresh.body.draft, null);
  assert.equal((await call('POST', `/sessions/${s.id}/messages`, { text: 'hello' })).body.reason, 'restarted');
  assert.equal((await call('GET', '/summary')).body.resume.id, fresh.body.id);

  // After presenting there's nothing to continue and no draft to save.
  await call('POST', `/sessions/${fresh.body.id}/present`, { consultant: 'thunder', summary: 'A 58-year-old hypertensive man with orthopnoea.' }).catch(() => {});
});

test('after marking, the full clerking shows everything in the case and what came up in theirs', async t => {
  const f = await fixture(t);
  const { body: s } = await f.call('POST', '/sessions', { caseId: 'med-01' });
  assert.equal(s.result, null, 'nothing before presenting');
  await f.call('POST', `/sessions/${s.id}/messages`, { text: 'When did it start?' }); // the fake patient covers facts 0 and 3
  await f.call('POST', `/sessions/${s.id}/examine`, { system: 'cvs' });
  await f.call('POST', `/sessions/${s.id}/investigations`, { request: 'ECG' });
  const d = f.S.docs[0];
  Object.assign(d, { status: 'marked', consultantId: 'thunder', score: 30, marking: { items: [], sections: [], feedback: 'x', missed: [], viva: 'Define heart failure.' } });
  const { body } = await f.call('GET', `/sessions/${s.id}`);
  const k = body.result.clerking;
  const c = library.getCase('med-01');
  assert.deepEqual(k.history.map(x => x.key), ['biodata', 'complaint', 'hpc', 'negatives', 'past', 'drugs', 'family', 'social', 'systems'], 'in clerking order');
  assert.equal(k.counts.history.of, factList(c).length, 'every history fact is there');
  assert.equal(k.history[0].items[0].got, true, 'fact 0 (biodata) came up');
  const hpc = k.history.find(x => x.key === 'hpc').items;
  assert.deepEqual(hpc.filter(i => i.got).map(i => i.label), ['Lying flat'], 'fact 3 came up, with its topic as the label');
  assert.equal(k.counts.history.got, 2);
  assert.deepEqual(k.examination.map(x => x.key), ['general', 'vitals', 'cvs', 'chest', 'abdomen', 'cns', 'fundi']);
  assert.deepEqual(k.examination.filter(x => x.got).map(x => x.key), ['cvs']);
  assert.match(k.examination.find(x => x.key === 'fundi').text, /retinopathy/, 'findings they never examined are shown after marking');
  assert.deepEqual(k.investigations.filter(x => x.got).map(x => x.label), ['ECG']);
  assert.deepEqual(k.counts.examination, { got: 1, of: 7 });
  assert.equal(k.counts.investigations.of, Object.keys(c.investigations).length);
});

test('every case builds a full clerking with its own history sections', () => {
  const { fullClerking } = require('../clerking/review');
  for (const c of library.CASES) {
    const k = fullClerking(c, {});
    assert.equal(k.counts.history.of, factList(c).length, c.id);
    assert.equal(k.counts.history.got + k.counts.examination.got + k.counts.investigations.got, 0, c.id);
    for (const s of k.history) assert.ok(s.title && s.items.every(i => i.text), `${c.id} ${s.key}`);
    assert.equal(k.examination.length, Object.keys(c.examination).length, c.id);
  }
});
