const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createUsmleRouter } = require('../routes/usmleRoutes');
const srs = require('../usmle/srs');

process.env.JWT_SECRET = 'isolated-usmle-test-secret';
// ObjectIds become hex strings, as they read back from the database.
const plain = (v) => (v && typeof v === 'object' && v._bsontype === 'ObjectId' ? v.toHexString()
  : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
const clone = (v) => structuredClone(plain(v));
let idSeq = 0;
const newId = () => (++idSeq).toString(16).padStart(24, 'a');

// ---- a small in-memory stand-in for a Mongoose model ----
// A path through an array of objects (members.user) gives the list of values, as Mongo matches it.
const get = (o, path) => path.split('.').reduce((v, k) => (v == null ? undefined : Array.isArray(v) && !/^\d+$/.test(k) ? v.map((e) => e?.[k]) : v[k]), o);
function put(o, path, val) {
  const keys = path.split('.');
  let cur = o;
  for (const k of keys.slice(0, -1)) { if (cur[k] == null) cur[k] = /^\d+$/.test(k) ? {} : {}; cur = cur[k]; }
  cur[keys.at(-1)] = val;
}
const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));
function matches(d, f) {
  return Object.entries(f).every(([k, v]) => {
    const x = get(d, k);
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && Object.keys(v).some((o) => o.startsWith('$'))) {
      if ('$in' in v && !v.$in.some((y) => same(x, y))) return false;
      if ('$lte' in v && !(new Date(x) <= new Date(v.$lte))) return false;
      if ('$gte' in v && !(new Date(x) >= new Date(v.$gte))) return false;
      if ('$gt' in v && !(Number(x) > Number(v.$gt))) return false;
      if ('$ne' in v && (Array.isArray(x) ? x.some((y) => same(y, v.$ne)) : same(x, v.$ne))) return false;
      return true;
    }
    if (v === null) return x == null;
    if (Array.isArray(x)) return x.some((y) => same(y, v));
    return same(x, v);
  });
}
function chain(v) {
  const p = Promise.resolve(v);
  for (const m of ['select', 'limit', 'lean', 'skip']) p[m] = () => chain(v);
  p.sort = (spec) => {
    const [[k, dir]] = Object.entries(spec);
    return chain(Array.isArray(v) ? [...v].sort((a, b) => (get(a, k) > get(b, k) ? dir : get(a, k) < get(b, k) ? -dir : 0)) : v);
  };
  return p;
}
function model(defaults = () => ({})) {
  const docs = [];
  const withObj = (d) => (d ? Object.assign(clone(d), { toObject() { const c = { ...this }; delete c.toObject; return c; } }) : null);
  function apply(d, u, inserting) {
    for (const [k, v] of Object.entries(u.$set || {})) put(d, k, clone(v));
    if (inserting) for (const [k, v] of Object.entries(u.$setOnInsert || {})) put(d, k, clone(v));
    for (const [k, v] of Object.entries(u.$inc || {})) put(d, k, (get(d, k) || 0) + v);
    for (const [k, v] of Object.entries(u.$push || {})) put(d, k, [...(get(d, k) || []), clone(v)]);
    d.updatedAt = new Date(Date.now() + docs.length);
  }
  function upsertDoc(f) {
    const d = { _id: newId(), ...defaults(), createdAt: new Date() };
    for (const [k, v] of Object.entries(f)) if (!(v && typeof v === 'object' && !(typeof v === 'string'))) put(d, k, v); else if (typeof v === 'string' || /^[a-f0-9]{24}$/.test(String(v))) put(d, k, v);
    docs.push(d);
    return d;
  }
  return {
    docs,
    find: (f = {}) => chain(clone(docs.filter((d) => matches(d, f)))),
    findOne: (f = {}) => chain(clone(docs.find((d) => matches(d, f)) || null)),
    findById: (id) => chain(clone(docs.find((d) => same(d._id, id)) || null)),
    async create(doc) { const d = { _id: newId(), ...defaults(), createdAt: new Date(Date.now() + docs.length), ...clone(doc) }; docs.push(d); return withObj(d); },
    findOneAndUpdate(f, u, o = {}) {
      let d = docs.find((x) => matches(x, f));
      const before = d ? clone(d) : null;
      if (!d && !o.upsert) return chain(null);
      const inserting = !d;
      if (!d) d = upsertDoc(f);
      apply(d, u, inserting);
      return chain(o.returnDocument === 'after' ? clone(d) : before);
    },
    async updateOne(f, u, o = {}) {
      let d = docs.find((x) => matches(x, f));
      if (!d && !o.upsert) return {};
      const inserting = !d;
      if (!d) d = upsertDoc(f);
      apply(d, u, inserting);
      return {};
    },
    async deleteOne(f) { const i = docs.findIndex((x) => matches(x, f)); if (i >= 0) docs.splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; },
    async deleteMany(f) { let n = 0; for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], f)) { docs.splice(i, 1); n++; } return { deletedCount: n }; },
  };
}

// ---- questions: the shared example, cloned into several topics ----
const examples = require('./fixtures/usmle-example-questions.json');
function makeQuestions() {
  const out = [];
  const spots = [['general', 'amino-acids-and-urea-cycle-disorders'], ['general', 'enzymes-and-energy-metabolism'], ['cardiovascular', 'heart-failure'], ['cardiovascular', 'hypertension'], ['renal', 'acid-base-disorders']];
  let n = 2;
  for (const [system, topic] of spots) {
    for (let k = 0; k < 2; k++) {
      const q = clone(examples[0]);
      q.id = `S1-${system === 'general' ? 'GEN' : system === 'renal' ? 'REN' : 'CVS'}-${String(n++).padStart(4, '0')}`;
      q.system = system; q.topic = topic;
      out.push(q);
    }
  }
  out.push(clone(examples[1]));
  return out;
}

async function fixture(t, opts = {}) {
  const M = {
    UsmleQuestion: model(() => ({ active: true, step: 'step1', stats: { answered: 0, correct: 0, choices: [0, 0, 0, 0, 0], timeMs: 0 } })),
    UsmleTest: model(() => ({ status: 'active', current: 0, timeUsedMs: 0, kind: 'practice', step: 'step1', assessment: null, block: null, score: { correct: 0, total: 0 }, finishedAt: null })),
    UsmleAnswer: model(() => ({ status: 'pending', firstStatus: 'pending', attempts: 0, marked: false, step: 'step1' })),
    UsmleCard: model(() => ({ interval: 0, ease: 2.5, reps: 0, lapses: 0, reviews: 0, passes: 0, front: '', back: '', step: 'step1' })),
    UsmleReport: model(() => ({ status: 'open', message: '', adminNote: '', resolvedAt: null })),
    UsmleNote: model(() => ({ note: '', tableSaved: false, objectiveSaved: false, step: 'step1' })),
    UsmleCoBlock: model(() => ({ members: [], step: 'step1' })),
    UsmleReading: model(() => ({ done: [], highlights: [], last: null, step: 'step1' })),
    User: model(),
  };
  M.User.docs.push({ _id: 'b'.repeat(24), fullName: 'Ada Okafor', email: 'ada@example.com' }, { _id: 'c'.repeat(24), fullName: 'Tolu Bello', email: 'tolu@example.com' }, { _id: 'd'.repeat(24), fullName: 'Bayo Ade', email: 'bayo@example.com' });
  let clock = new Date('2026-12-14T09:00:00Z');
  const app = express(); app.use(express.json({ limit: '8mb' }));
  app.use('/api/usmle', createUsmleRouter({ ...M, now: () => clock, random: () => 0.42, ...(opts.reading ? { reading: opts.reading } : {}), assessment: opts.assessment || { blocks: 2, perBlock: 3, minutesPerBlock: 10 } }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/usmle`;
  const token = (claims) => 'Bearer ' + jwt.sign(claims, process.env.JWT_SECRET);
  const call = async (method, path, body, who = 'u1') => {
    const auth = who === 'admin' ? token({ role: 'admin' }) : token({ userId: who === 'u1' ? 'b'.repeat(24) : who === 'u3' ? 'd'.repeat(24) : 'c'.repeat(24), role: 'user' });
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: auth }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { call, M, tick: (ms) => { clock = new Date(clock.getTime() + ms); } };
}
async function seeded(t, opts) {
  const f = await fixture(t, opts);
  const up = await f.call('POST', '/admin/questions/bulk', { questions: makeQuestions() }, 'admin');
  assert.equal(up.status, 200);
  assert.equal(up.body.inserted, 11);
  return f;
}

test('admin upload checks every question, upserts by id and reports counts', async (t) => {
  const f = await fixture(t);
  const qs = makeQuestions();
  const bad = clone(qs[0]); bad.id = 'S1-GEN-0099'; bad.options[0] = 'Paracetamol';
  assert.equal((await f.call('POST', '/admin/questions/bulk', { questions: qs })).status, 403, 'students cannot upload');
  const up = await f.call('POST', '/admin/questions/bulk', { questions: [...qs, bad] }, 'admin');
  assert.equal(up.body.inserted, 11);
  assert.equal(up.body.rejected.length, 1);
  assert.equal(up.body.rejected[0].id, 'S1-GEN-0099');
  assert.ok(up.body.rejected[0].errors.some((e) => /acetaminophen/.test(e)));
  const again = await f.call('POST', '/admin/questions/bulk', { questions: [qs[0]] }, 'admin');
  assert.deepEqual([again.body.inserted, again.body.updated], [0, 1], 'same id updates, never duplicates');
  const stored = f.M.UsmleQuestion.docs.find((d) => d.qid === qs[0].id);
  assert.ok(Array.isArray(stored.explanation.wrong) && stored.explanation.wrong.length === 4, 'wrong explanations stored as a list');
  assert.equal(stored.explanation.table.columns.length, 3);
  const stats = await f.call('GET', '/admin/questions/stats', null, 'admin');
  assert.equal(stats.body.total, 11);
  assert.equal(stats.body.bySystem.cardiovascular, 4);
  const del = await f.call('DELETE', '/admin/questions/bulk', { ids: ['S1-BIO-0001'] }, 'admin');
  assert.equal(del.body.deleted, 1);
  assert.equal((await f.call('POST', '/admin/questions/bulk', { questions: new Array(101).fill(qs[0]) }, 'admin')).status, 400);
});

test('taxonomy counts, tutor mode answer and reveal, marking, strike-outs and block summary', async (t) => {
  const f = await seeded(t);
  const tax = await f.call('GET', '/taxonomy');
  assert.equal(tax.status, 200);
  assert.equal(tax.body.pools.unused, 11);
  const cvs = tax.body.systems.find((s) => s.id === 'cardiovascular');
  assert.equal(cvs.counts.total, 4);
  assert.equal(cvs.topics.find((x) => x.id === 'heart-failure').counts.unused, 2);
  assert.deepEqual(tax.body.groups.map((g) => g.id), ['organ', 'general']);
  assert.equal(tax.body.systems.find((s) => s.id === 'biostatistics').group, 'general');

  assert.equal((await f.call('POST', '/tests', { mode: 'tutor', by: 'system' })).status, 400, 'needs a selection');
  const made = await f.call('POST', '/tests', { mode: 'tutor', by: 'system', systems: ['general'], topics: ['heart-failure'], count: 10 });
  assert.equal(made.status, 201);
  assert.equal(made.body.total, 6);
  assert.equal(made.body.label, 'Mixed, 2 systems');
  assert.equal(made.body.timeLimitMs, null, 'tutor mode has no clock');
  const first = made.body.items[0];
  assert.equal(first.reveal, null);
  for (const hidden of ['correctAnswer', 'explanation', 'qc', 'distractorNotes', 'calc', 'difficulty']) assert.equal(hidden in first, false, hidden + ' stays hidden');
  assert.match(first.questionText, /\[LABS\]/);
  assert.equal(first.labs.length, 7);

  const id = made.body.id;
  const struck = await f.call('PUT', `/tests/${id}/items/0`, { strikes: [0, 4, 9], marked: true, highlights: [{ start: 10, end: 20 }, { start: 5, end: 2 }] });
  assert.deepEqual(struck.body.item.strikes, [0, 4]);
  assert.equal(struck.body.item.highlights.length, 1);
  assert.equal(struck.body.item.marked, true);
  const wrong = await f.call('PUT', `/tests/${id}/items/0`, { answer: 2, timeMs: 84000 });
  assert.equal(wrong.status, 200);
  const r = wrong.body.item.reveal;
  assert.equal(r.correctIndex, 3);
  assert.equal(r.correct, false);
  assert.match(r.explanation.wrong[2], /orotic acid is normal/);
  assert.equal(r.explanation.correct.length > 100, true);
  assert.deepEqual(r.peer, { answered: 1, needed: 30 }, 'peer percentages wait for 30 answers');
  assert.equal(r.cardSaved, false, 'wrong answers are not added to flashcards until the student asks');
  assert.equal((await f.call('PUT', `/tests/${id}/items/0`, { answer: 3 })).status, 409, 'tutor answers are final');
  assert.equal((await f.call('PUT', `/tests/${id}/items/1`, { answer: 7 })).status, 400);
  await f.call('PUT', `/tests/${id}/items/1`, { answer: 3, timeMs: 60000 });

  const pools = (await f.call('GET', '/taxonomy')).body.pools;
  assert.deepEqual([pools.unused, pools.incorrect, pools.marked], [5, 1, 1], 'block questions leave the unused pool when the block is made');

  const done = await f.call('POST', `/tests/${id}/finish`);
  assert.equal(done.body.status, 'finished');
  assert.equal(done.body.summary.correct, 1);
  assert.equal(done.body.summary.omitted, 4);
  assert.equal(done.body.summary.wrongWithoutCard, 1);
  assert.ok(done.body.items.every((x) => x.reveal), 'everything opens when the block ends');
  const after = (await f.call('GET', '/taxonomy')).body.pools;
  assert.equal(after.omitted, 4);

  const add = await f.call('POST', '/cards', { testId: id });
  assert.deepEqual([add.status, add.body.added], [201, 1]);
  assert.equal((await f.call('POST', '/cards', { testId: id })).body.added, 0, 'adding twice makes no duplicate');
  const perf = await f.call('GET', '/performance');
  assert.deepEqual([perf.body.correct, perf.body.incorrect, perf.body.omitted, perf.body.correctPct], [1, 1, 4, 17]);
  assert.equal(perf.body.avgTimeSec, 72);
  assert.equal(perf.body.trend.length, 1);
  assert.equal(perf.body.bySystem[0].answered >= 1, true);
  const list = await f.call('GET', '/tests');
  assert.equal(list.body.counts.all, 1);
  assert.equal(list.body.tests[0].pct, 17);
});

test('timed mode hides answers until the end, lets answers change and counts omitted', async (t) => {
  const f = await seeded(t);
  const made = await f.call('POST', '/tests', { mode: 'timed', by: 'topic', topics: ['heart-failure', 'hypertension'], count: 3 });
  assert.equal(made.body.total, 3);
  assert.equal(made.body.timeLimitMs, 3 * 90000);
  assert.equal(made.body.label, '2 topics');
  const id = made.body.id;
  const a1 = await f.call('PUT', `/tests/${id}/items/0`, { answer: 1, timeMs: 30000 });
  assert.equal(a1.body.item.reveal, null, 'no explanation in timed mode');
  assert.equal('correct' in a1.body.item, false);
  assert.equal(a1.body.remainingMs, 240000);
  await f.call('PUT', `/tests/${id}/items/0`, { answer: 3 });
  await f.call('PUT', `/tests/${id}/items/1`, { answer: 0 });
  const listed = await f.call('GET', '/tests');
  assert.equal(listed.body.counts.paused, 1);
  assert.equal((await f.call('GET', '/overview')).body.resume.id, id);
  const done = await f.call('POST', `/tests/${id}/finish`);
  assert.equal(done.body.summary.correct, 1);
  assert.equal(done.body.items[0].reveal.correct, true, 'the changed answer counts');
  assert.equal(done.body.items[2].reveal.omitted, true);
  assert.equal((await f.call('PUT', `/tests/${id}/items/2`, { answer: 1 })).status, 409, 'no answering after the end');
  const q = f.M.UsmleQuestion.docs.find((d) => d.qid === done.body.items[0].qid);
  assert.equal(q.stats.answered, 1);
  const again = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['heart-failure', 'hypertension'], pool: 'omitted' });
  assert.equal(again.body.total, 1);
  assert.equal(again.body.label, 'Omitted · 2 topics');
  assert.equal((await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['hypertension'], pool: 'marked' })).body.reason, 'empty');
  assert.equal((await f.call('GET', `/tests/${id}`, null, 'other')).status, 404, "another student can't open it");
});

test('peer percentages and pace appear once 30 students have answered', async (t) => {
  const f = await seeded(t);
  const q = f.M.UsmleQuestion.docs.find((d) => d.qid === 'S1-GEN-0002');
  q.stats = { answered: 199, correct: 120, choices: [6, 18, 48, 121, 6], timeMs: 199 * 91000 };
  const made = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['amino-acids-and-urea-cycle-disorders'], count: 2 });
  const i = made.body.items.findIndex((x) => x.qid === 'S1-GEN-0002');
  const r = (await f.call('PUT', `/tests/${made.body.id}/items/${i}`, { answer: 3, timeMs: 84000 })).body.item.reveal;
  assert.equal(r.peer.answered, 200);
  assert.deepEqual(r.peer.pct, [3, 9, 24, 61, 3]);
  assert.equal(Math.round(r.peer.avgTimeMs / 1000), 91);
});

test('flashcards: add after answering, review with spaced intervals, own cards and decks', async (t) => {
  const f = await seeded(t);
  assert.equal((await f.call('POST', '/cards', { questionIds: ['S1-GEN-0002'] })).status, 409, 'no card before the question is answered');
  const made = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['amino-acids-and-urea-cycle-disorders'], count: 2 });
  const it = made.body.items[0];
  await f.call('PUT', `/tests/${made.body.id}/items/0`, { answer: 0 });
  const add = await f.call('POST', '/cards', { questionIds: [it.qid], source: 'wrong' });
  assert.equal(add.body.added, 1);
  const own = await f.call('POST', '/cards', { front: 'Antidote for heparin?', back: 'Protamine sulfate' });
  assert.equal(own.status, 201);
  assert.equal((await f.call('POST', '/cards', { front: 'x', back: '' })).status, 400);
  const sum = await f.call('GET', '/cards/summary');
  assert.equal(sum.body.due, 2);
  assert.deepEqual(sum.body.decks.map((d) => d.key), ['wrong', 'sys:general', 'own']);
  const due = await f.call('GET', '/cards/due?deck=wrong');
  assert.equal(due.body.cards.length, 1);
  const card = due.body.cards[0];
  assert.match(card.front, /orotic acid|urine test/i);
  assert.deepEqual(card.intervals, { again: 0, hard: 1, good: 2, easy: 4 });
  const rev = await f.call('POST', `/cards/${card.id}/review`, { grade: 'good' });
  assert.equal(rev.body.interval, 2);
  assert.equal((await f.call('GET', '/cards/summary')).body.due, 1, 'reviewed card leaves today');
  assert.equal((await f.call('POST', `/cards/${card.id}/review`, { grade: 'meh' })).status, 400);
  f.tick(3 * 86400000);
  const back = (await f.call('GET', '/cards/due?deck=wrong')).body.cards[0];
  assert.deepEqual(back.intervals, { again: 0, hard: 3, good: 5, easy: 7 });
  const edited = await f.call('PUT', `/cards/${card.id}`, { front: 'My front', back: 'My back' });
  assert.equal(edited.body.card.front, 'My front');
  assert.equal(edited.body.card.edited, true);
  assert.equal((await f.call('GET', '/cards/summary')).body.decks[0].retention, 100);
  await f.call('DELETE', `/cards/by-question/${it.qid}`);
  assert.equal((await f.call('GET', '/cards/summary')).body.total, 1);
});

test('self-assessment: unused questions only, explanations after the last block, then a report', async (t) => {
  const f = await seeded(t, { assessment: { blocks: 2, perBlock: 3, minutesPerBlock: 10 } });
  const ov = await f.call('GET', '/overview');
  assert.equal(ov.body.assessment.available, true);
  assert.equal(ov.body.steps[1].ready, false, 'Step 2 CK is coming soon');
  const a = await f.call('POST', '/assessments');
  assert.equal(a.status, 201);
  assert.equal(a.body.blocks.length, 2);
  assert.equal(a.body.next.block, 1);
  assert.equal((await f.call('POST', '/assessments')).body.id, a.body.id, 'an open assessment is resumed, not doubled');
  const b1 = a.body.blocks[0].id, b2 = a.body.blocks[1].id;
  const blk = await f.call('GET', `/tests/${b1}`);
  assert.equal(blk.body.mode, 'timed');
  assert.equal(blk.body.timeLimitMs, 600000);
  await f.call('PUT', `/tests/${b1}/items/0`, { answer: 3, timeMs: 80000 });
  const f1 = await f.call('POST', `/tests/${b1}/finish`);
  assert.equal(f1.body.revealed, false, 'no explanations between blocks');
  assert.ok(f1.body.items.every((x) => x.reveal === null));
  const mid = await f.call('GET', `/assessments/${a.body.id}`);
  assert.equal(mid.body.blocks[0].correct, null, 'block scores wait for the end');
  assert.equal(mid.body.next.block, 2);
  await f.call('PUT', `/tests/${b2}/items/1`, { answer: 3, timeMs: 70000 });
  await f.call('POST', `/tests/${b2}/finish`);
  const rep = await f.call('GET', `/assessments/${a.body.id}`);
  assert.equal(rep.body.finished, true);
  assert.equal(rep.body.report.total, 6);
  assert.ok(rep.body.report.bySystem.length >= 1);
  assert.equal((await f.call('GET', `/tests/${b1}`)).body.revealed, true);
  const again = await f.call('POST', '/assessments');
  assert.equal(again.status, 400);
  assert.equal(again.body.reason, 'not_enough');
  assert.equal((await f.call('GET', '/tests')).body.counts.all, 0, 'assessment blocks stay out of practice history');
});

test('lab table and spaced review rules', async (t) => {
  const f = await fixture(t);
  const labs = await f.call('GET', '/labs');
  assert.equal(labs.body.tests.find((x) => x.id === 'sodium').si, '136–146 mmol/L');
  assert.deepEqual(labs.body.tabs.map((x) => x.id), ['serum', 'abg', 'heme', 'csf', 'urine']);
  const n = new Date('2026-12-14T00:00:00Z');
  const again = srs.review({ interval: 10, ease: 2.5 }, 'again', n);
  assert.equal(again.interval, 0);
  assert.equal(again.ease, 2.3);
  assert.equal(again.due.getTime() - n.getTime(), 600000);
  assert.equal(srs.review({ interval: 10, ease: 2.5 }, 'easy', n).interval, 33);
});

test('admin page: overview, question list with flags, preview, edit, hide and student reports', async (t) => {
  const f = await seeded(t);
  // a question that looks miskeyed: most students pick another option
  const q = f.M.UsmleQuestion.docs.find((d) => d.qid === 'S1-GEN-0002');
  q.stats = { answered: 40, correct: 8, choices: [2, 4, 25, 8, 1], timeMs: 40 * 70000 };
  assert.equal((await f.call('GET', '/admin/overview')).status, 403, 'students cannot see the admin page');
  const ov = await f.call('GET', '/admin/overview', null, 'admin');
  assert.equal(ov.body.bank.live, 11);
  assert.equal(ov.body.flagged.possible_miskey, 1);
  assert.equal(ov.body.flagged.very_hard, 1);
  assert.ok(ov.body.bank.bySystem.find((s) => s.id === 'cardiovascular').total === 4);

  const list = await f.call('GET', '/admin/questions?status=flagged', null, 'admin');
  assert.equal(list.body.total, 1);
  assert.deepEqual(list.body.questions[0].flags, ['possible_miskey', 'very_hard']);
  assert.equal(list.body.questions[0].pctCorrect, 20);
  assert.match(list.body.questions[0].lead, /\?$/);
  const search = await f.call('GET', '/admin/questions?q=S1-CVS&sort=id&limit=2', null, 'admin');
  assert.deepEqual([search.body.total, search.body.pages, search.body.questions.length], [4, 2, 2]);

  const one = await f.call('GET', '/admin/questions/S1-GEN-0002', null, 'admin');
  assert.equal(one.body.question.correctAnswer, 'Ornithine transcarbamylase');
  assert.deepEqual(one.body.stats.choicePct, [5, 10, 63, 20, 3]);
  assert.equal(one.body.labs.find((l) => l.test === 'ph').flag, 'high');
  assert.equal(one.body.question.explanation.wrong['Arginase'].length > 10, true);

  // an edit that breaks the rules is refused with the reasons
  const bad = await f.call('PUT', '/admin/questions/S1-GEN-0002', { questionText: 'Too short?' }, 'admin');
  assert.equal(bad.status, 400);
  assert.ok(bad.body.errors.some((e) => /words/.test(e)));
  // fixing a typo keeps the statistics
  const fixed = await f.call('PUT', '/admin/questions/S1-GEN-0002', { educationalObjective: one.body.question.educationalObjective.replace('X-linked', 'X-linked recessive') }, 'admin');
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.statsReset, false);
  assert.match(f.M.UsmleQuestion.docs.find((d) => d.qid === 'S1-GEN-0002').educationalObjective, /X-linked recessive/);
  // renaming an option carries its explanation across, and resets the statistics
  const opts = [...one.body.question.options];
  opts[0] = 'Arginase 1';
  const renamed = await f.call('PUT', '/admin/questions/S1-GEN-0002', { options: opts }, 'admin');
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body.errors));
  assert.equal(renamed.body.statsReset, true);
  assert.equal(renamed.body.stats.answered, 0);
  assert.equal(renamed.body.question.explanation.wrong['Arginase 1'], one.body.question.explanation.wrong['Arginase']);

  // hiding takes it out of new blocks
  await f.call('PUT', '/admin/questions/S1-CVS-0006/status', { active: false }, 'admin');
  const blk = await f.call('POST', '/tests', { mode: 'tutor', by: 'system', systems: ['cardiovascular'], count: 10 });
  assert.equal(blk.body.total, 3);
  assert.ok(!blk.body.items.some((x) => x.qid === 'S1-CVS-0006'));
  assert.equal((await f.call('GET', '/admin/questions?status=hidden', null, 'admin')).body.total, 1);

  // students report a problem after answering; admins see and resolve it
  assert.equal((await f.call('POST', '/reports', { qid: 'S1-CVS-0007', reason: 'unclear' })).status, 409, 'answer first');
  await f.call('PUT', `/tests/${blk.body.id}/items/0`, { answer: 1 });
  const qid = blk.body.items[0].qid;
  assert.equal((await f.call('POST', '/reports', { qid, reason: 'other' })).status, 400, 'other needs a message');
  assert.equal((await f.call('POST', '/reports', { qid, reason: 'wrong_answer', message: 'I think C is right' })).status, 201);
  assert.equal((await f.call('POST', '/reports', { qid, reason: 'labs', message: 'Units look off' })).status, 200, 'second report updates the first');
  assert.equal((await f.call('GET', `/tests/${blk.body.id}`)).body.items[0].reveal.reported, true);
  const reps = await f.call('GET', '/admin/reports', null, 'admin');
  assert.equal(reps.body.counts.open, 1);
  assert.equal(reps.body.reports[0].reason, 'labs');
  assert.equal(reps.body.reports[0].student.name, 'Ada Okafor');
  assert.equal((await f.call('GET', '/admin/questions?status=reported', null, 'admin')).body.questions[0].openReports, 1);
  await f.call('PUT', `/admin/reports/${reps.body.reports[0].id}`, { status: 'resolved', adminNote: 'Units fixed' }, 'admin');
  const after = await f.call('GET', '/admin/reports?status=resolved', null, 'admin');
  assert.deepEqual([after.body.counts.open, after.body.counts.resolved, after.body.reports[0].adminNote], [0, 1, 'Units fixed']);
});

test('exam habits: answer changes and pace across finished blocks, and a review block from them', async (t) => {
  const f = await seeded(t);
  const tb = await f.call('POST', '/tests', { mode: 'timed', by: 'topic', topics: ['heart-failure', 'hypertension'], count: 3 });
  const id = tb.body.id; // every sample question's key is D (index 3)
  await f.call('PUT', `/tests/${id}/items/0`, { answer: 3, timeMs: 10000 });
  await f.call('PUT', `/tests/${id}/items/0`, { answer: 1, timeMs: 8000 }); // right -> wrong, rushed (18 s)
  await f.call('PUT', `/tests/${id}/items/1`, { answer: 0, timeMs: 40000 });
  await f.call('PUT', `/tests/${id}/items/1`, { answer: 3, timeMs: 20000 }); // wrong -> right
  await f.call('PUT', `/tests/${id}/items/2`, { answer: 0, timeMs: 60000 });
  await f.call('PUT', `/tests/${id}/items/2`, { answer: 2, timeMs: 65000 }); // wrong -> wrong, overthought (125 s)
  const doc = f.M.UsmleTest.docs.find((d) => d._id === id);
  assert.deepEqual([doc.items[0].firstPick, doc.items[0].changes], [3, 1]);
  await f.call('POST', `/tests/${id}/finish`);
  const tu = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['amino-acids-and-urea-cycle-disorders'], count: 1 });
  await f.call('PUT', `/tests/${tu.body.id}/items/0`, { answer: 3, firstPick: 1, timeMs: 50000 }); // wrong -> right before submitting
  await f.call('POST', `/tests/${tu.body.id}/finish`);
  const ins = await f.call('GET', '/insights');
  assert.equal(ins.status, 200);
  assert.deepEqual([ins.body.blocks, ins.body.questions], [2, 4]);
  const c = ins.body.changes;
  assert.deepEqual([c.rightToWrong, c.wrongToRight, c.wrongToWrong, c.net, c.total], [1, 2, 1, 1, 4]);
  assert.deepEqual(c.rightToWrongIds, [tb.body.items[0].qid]);
  assert.deepEqual(ins.body.pace.rushed, [tb.body.items[0].qid]);
  assert.deepEqual(ins.body.pace.overthought, [tb.body.items[2].qid]);
  assert.equal(ins.body.pace.correctAvgSec, 55);
  const rb = await f.call('POST', '/tests', { mode: 'tutor', by: 'qids', qids: ins.body.pace.rushed, label: 'rushed' });
  assert.equal(rb.status, 201);
  assert.deepEqual([rb.body.total, rb.body.label], [1, 'Review: rushed misses']);
  assert.equal((await f.call('POST', '/tests', { mode: 'tutor', by: 'qids', qids: ['S1-REN-0010'] })).body.reason, 'empty', 'only questions already answered');
});

test('notebook: runner notes, saved tables and objectives, search, filters, open link and removal', async (t) => {
  const f = await seeded(t);
  const tb = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['amino-acids-and-urea-cycle-disorders', 'heart-failure'], count: 4 });
  const id = tb.body.id;
  const [a, b] = tb.body.items;
  assert.equal((await f.call('PUT', `/notebook/${a.qid}`, { objectiveSaved: true })).status, 409, 'answer first');
  await f.call('PUT', `/tests/${id}/items/0`, { answer: 3 });
  await f.call('PUT', `/tests/${id}/items/0`, { note: 'Low citrulline + high orotic acid = OTC' });
  await f.call('PUT', `/tests/${id}/items/1`, { answer: 2 });
  assert.equal((await f.call('PUT', `/notebook/${a.qid}`, { tableSaved: true })).body.saved.table, true);
  await f.call('PUT', `/notebook/${b.qid}`, { objectiveSaved: true });
  const blk = await f.call('GET', `/tests/${id}`);
  assert.deepEqual(blk.body.items[0].reveal.saved, { table: true, objective: false });
  assert.equal(blk.body.items[0].note, 'Low citrulline + high orotic acid = OTC');
  const nb = await f.call('GET', '/notebook');
  assert.deepEqual(nb.body.counts, { all: 2, notes: 1, tables: 1, objectives: 1, highlights: 0 });
  const first = nb.body.entries.find((e) => e.qid === a.qid);
  assert.equal(first.table.columns[0], 'Urea cycle defect');
  assert.deepEqual(first.open, { testId: id, index: 0 });
  assert.match(nb.body.entries.find((e) => e.qid === b.qid).objective, /OTC deficiency/);
  assert.equal((await f.call('GET', '/notebook?q=argininosuccinate')).body.entries.length, 1, 'searches inside saved tables');
  assert.equal((await f.call('GET', '/notebook?q=orotic%20citrulline&type=notes')).body.entries.length, 1);
  assert.equal((await f.call('GET', '/notebook?q=zzz')).body.entries.length, 0);
  const sysName = nb.body.bySystem.map((s) => s.id).sort();
  assert.ok(sysName.length >= 1);
  assert.equal((await f.call('GET', `/notebook?system=${a.system}`)).body.entries.every((e) => e.system === a.system), true);
  assert.equal((await f.call('GET', '/overview')).body.notebook, 2);
  // clearing everything removes the entry
  await f.call('PUT', `/notebook/${b.qid}`, { objectiveSaved: false });
  assert.equal((await f.call('GET', '/notebook')).body.counts.all, 1);
  await f.call('PUT', `/notebook/${a.qid}`, { note: '', tableSaved: false });
  assert.equal((await f.call('GET', '/notebook')).body.counts.all, 0);
  // notes written in a block before the notebook existed are picked up
  const d = f.M.UsmleTest.docs.find((x) => x._id === id);
  d.items[2].note = 'Old note from the runner';
  const back = await f.call('GET', '/notebook');
  assert.equal(back.body.entries[0].note, 'Old note from the runner');
  assert.equal((await f.call('PUT', `/notebook/S1-BIO-0001`, { tableSaved: true })).status, 409);
});

test('why your pick was tempting, and a twin question that returns to the block', async (t) => {
  const f = await seeded(t);
  const tb = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['heart-failure'], count: 1 });
  const id = tb.body.id;
  const src = tb.body.items[0];
  const wrong = await f.call('PUT', `/tests/${id}/items/0`, { answer: 2 });
  const tm = wrong.body.item.reveal.tempting;
  assert.equal(tm.fits, 'True of hyperammonemia with low citrulline.');
  assert.equal(tm.pull, 'Tempting because it is the other proximal urea cycle block.');

  // a right answer has no tempting box
  const tb2 = await f.call('POST', '/tests', { mode: 'tutor', by: 'topic', topics: ['hypertension'], count: 1 });
  const right = await f.call('PUT', `/tests/${tb2.body.id}/items/0`, { answer: 3 });
  assert.equal(right.body.item.reveal.tempting, null);

  // only for questions the student has answered
  const unseen = f.M.UsmleQuestion.docs.find((q) => q.topic === 'acid-base-disorders');
  assert.equal((await f.call('POST', '/tests', { by: 'twin', qid: unseen.qid })).status, 409);
  assert.equal((await f.call('POST', '/tests', { by: 'twin', qid: 'S1-XXX-9999' })).status, 404);

  // first twin: the other unseen heart-failure question, in tutor mode, pointing back
  const tw = await f.call('POST', '/tests', { by: 'twin', qid: src.qid, back: { testId: id, index: 0 } });
  assert.equal(tw.status, 201);
  assert.equal(tw.body.total, 1);
  assert.equal(tw.body.mode, 'tutor');
  assert.equal(tw.body.items[0].topic, 'heart-failure');
  assert.notEqual(tw.body.items[0].qid, src.qid);
  assert.equal(tw.body.label, 'Twin question · Heart failure');
  assert.deepEqual(tw.body.filters.back, { testId: id, index: 0 });
  assert.equal(tw.body.filters.of, src.qid);

  // topic used up: falls back to the same system and subject; a stranger's block is not a valid way back
  const tw2 = await f.call('POST', '/tests', { by: 'twin', qid: src.qid, back: { testId: 'f'.repeat(24), index: 0 } });
  assert.equal(tw2.status, 201);
  assert.equal(tw2.body.items[0].system, 'cardiovascular');
  assert.equal(tw2.body.filters.back, null);
  const none = await f.call('POST', '/tests', { by: 'twin', qid: src.qid });
  assert.equal(none.status, 400);
  assert.equal(none.body.reason, 'no_twin');
});

test('Co-Block: share by code, friends get the same block, answers stay hidden until each finishes, then compare', async (t) => {
  const f = await seeded(t);
  const mk = await f.call('POST', '/tests', { mode: 'timed', by: 'system', systems: ['cardiovascular'], count: 3 });
  const ownTest = mk.body.id;
  assert.equal((await f.call('POST', '/co', { testId: ownTest }, 'u2')).status, 404, 'only your own block');
  const shared = await f.call('POST', '/co', { testId: ownTest });
  assert.equal(shared.status, 201);
  const code = shared.body.code;
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(shared.body.total, 3);
  assert.equal(shared.body.open, true);
  assert.equal(shared.body.ownerIsYou, true);
  assert.equal((await f.call('POST', '/co', { testId: ownTest })).body.code, code, 'sharing again keeps the same code');
  assert.equal((await f.call('GET', `/tests/${ownTest}`)).body.coCode, code);

  // a friend sees the invite, joins and gets the same questions in the same order and clock
  const lobby = await f.call('GET', `/co/${code.toLowerCase()}`, null, 'u2');
  assert.equal(lobby.body.ownerName, 'Ada');
  assert.equal(lobby.body.you, null);
  assert.equal(lobby.body.compare, null);
  const join = await f.call('POST', `/co/${code}/join`, null, 'u2');
  assert.equal(join.status, 201);
  const friendTest = (await f.call('GET', `/tests/${join.body.testId}`, null, 'u2')).body;
  assert.deepEqual(friendTest.items.map((x) => x.qid), mk.body.items.map((x) => x.qid));
  assert.equal(friendTest.mode, 'timed');
  assert.equal(friendTest.timeLimitMs, mk.body.timeLimitMs);
  assert.equal(friendTest.coCode, code);
  assert.equal((await f.call('POST', `/co/${code}/join`, null, 'u2')).body.testId, join.body.testId, 'joining twice opens the same block');
  assert.equal((await f.call('GET', '/overview', null, 'u2')).body.coToDo, 1);

  // the owner finishes first: no one else's answers yet
  await f.call('PUT', `/tests/${ownTest}/items/0`, { answer: 3, timeMs: 50000 });
  await f.call('PUT', `/tests/${ownTest}/items/1`, { answer: 2, timeMs: 70000 });
  await f.call('POST', `/tests/${ownTest}/finish`);
  const friendWaiting = await f.call('GET', `/co/${code}`, null, 'u2');
  assert.equal(friendWaiting.body.compare, null, 'the friend has not finished, so sees nothing');
  assert.equal(friendWaiting.body.people[0].status, 'finished');
  assert.equal('pct' in friendWaiting.body.people[0], false, "no scores before you finish");
  const ownerAlone = await f.call('GET', `/co/${code}`);
  assert.equal(ownerAlone.body.compare.finished, 1);
  assert.equal(ownerAlone.body.people[1].status, 'not_started');

  // the friend finishes: both see a side-by-side comparison
  await f.call('PUT', `/tests/${join.body.testId}/items/0`, { answer: 3, timeMs: 40000 }, 'u2');
  await f.call('PUT', `/tests/${join.body.testId}/items/1`, { answer: 3, timeMs: 60000 }, 'u2');
  await f.call('PUT', `/tests/${join.body.testId}/items/2`, { answer: 1, timeMs: 30000 }, 'u2');
  await f.call('POST', `/tests/${join.body.testId}/finish`, null, 'u2');
  const cmp = (await f.call('GET', `/co/${code}`)).body;
  assert.equal(cmp.compare.finished, 2);
  assert.deepEqual(cmp.people.map((p) => [p.name, p.correct, p.pct]), [['You', 1, 33], ['Tolu', 2, 67]]);
  assert.deepEqual(cmp.compare.items.map((x) => x.group), ['all_right', 'you_missed', 'all_missed']);
  assert.deepEqual(cmp.compare.counts, { all: 3, all_missed: 1, you_missed: 1, split: 0, all_right: 1 });
  assert.deepEqual(cmp.compare.items[1].answers.map((a) => [a.key, a.answer, a.correct]), [['p0', 2, false], ['p1', 3, true]]);
  assert.equal(cmp.compare.items[2].answers[0].answer, null, 'omitted');
  assert.ok(cmp.compare.items[0].stem.length > 20 && cmp.compare.items[0].stem.length <= 151);
  const tolusView = (await f.call('GET', `/co/${code}`, null, 'u2')).body;
  assert.equal(tolusView.compare.items[1].group, 'split', 'from Tolu’s side she was right and Ada was not');
  assert.equal(tolusView.people[0].name, 'Ada');

  // my list, the 24-hour window and bad codes
  const mine = (await f.call('GET', '/co')).body.coblocks;
  assert.deepEqual(mine.map((c) => [c.code, c.people, c.owner, c.finished]), [[code, 2, true, true]]);
  f.tick(25 * 3600 * 1000);
  const late = await f.call('POST', `/co/${code}/join`, null, 'u3');
  assert.equal(late.status, 410);
  assert.equal(late.body.reason, 'expired');
  assert.equal((await f.call('GET', `/co/${code}`, null, 'u3')).body.open, false);
  assert.equal((await f.call('GET', '/co/ABC'))?.status, 404);
  assert.equal((await f.call('GET', '/co/ZZZZZZ')).status, 404);
  const asmt = f.M.UsmleTest.docs.find((d) => d._id === ownTest);
  asmt.kind = 'assessment'; asmt.coCode = null;
  assert.equal((await f.call('POST', '/co', { testId: ownTest })).status, 400, 'assessment blocks are not shared');
});

test('read by system: contents, topic links, highlights saved to the notebook, and progress', async (t) => {
  const { build } = require('../usmle/reading');
  const reading = build({
    cardiovascular: [
      '# Cardiovascular',
      '> The heart is a **pump**.',
      '## Heart failure {heart-failure} [phys, pharm]',
      'Low output turns on [[renin|hypertension]] and the sympathetic system.',
      '- Loop diuretics relieve congestion.',
      '| Drug | Effect |',
      '| Spironolactone | Fewer deaths |',
      '## Hypertension {hypertension} [path]',
      'Most is primary. Check the [[acid-base|acid-base-disorders]] picture.',
      '! Exam trap: ACE inhibitors raise potassium.',
    ].join('\n'),
    renal: '# Renal\n## Acid-base disorders {acid-base-disorders}\nBicarbonate falls in metabolic acidosis.',
    general: '# General\n## Broken\nA link to [[nowhere|not-a-topic]].',
  });
  assert.equal(reading.errors.length, 1, 'a broken file is left out, not fatal');
  assert.match(reading.errors[0], /unknown topic "not-a-topic"/);
  const f = await seeded(t, { reading });

  const list = (await f.call('GET', '/reading')).body;
  assert.deepEqual(list.systems.map((s) => [s.id, s.sections, s.done, s.highlights]), [['cardiovascular', 2, 0, 0], ['renal', 1, 0, 0]]);
  assert.equal(list.resume, null);
  assert.equal((await f.call('GET', '/reading/general')).status, 404);

  const cvs = (await f.call('GET', '/reading/cardiovascular')).body;
  assert.deepEqual(cvs.sections.map((s) => [s.id, s.topic, s.subjects]), [['heart-failure', 'heart-failure', ['Physiology', 'Pharmacology']], ['hypertension', 'hypertension', ['Pathology']]]);
  assert.equal(cvs.intro[0].x[1].b, true);
  assert.deepEqual(cvs.topics['heart-failure'], { id: 'heart-failure', name: cvs.topics['heart-failure'].name, system: 'cardiovascular', systemName: 'Cardiovascular', total: 2, unused: 2, home: { system: 'cardiovascular', section: 'heart-failure' } });
  assert.deepEqual(cvs.topics['acid-base-disorders'].home, { system: 'renal', section: 'acid-base-disorders' }, 'a link into another system knows where to read it');
  assert.equal(cvs.topics['acid-base-disorders'].total, 2);
  assert.deepEqual(cvs.next, { id: 'renal', name: 'Renal and urinary' });
  assert.equal(cvs.sections[1].blocks[1].type, 'note');

  // highlights: trimmed, joined when they touch, checked against the real text
  const hl = (items, who) => f.call('POST', '/reading/cardiovascular/highlights', { items }, who);
  let r = await hl([{ leaf: 'heart-failure/0', start: 0, end: 11 }]);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.highlights.map((h) => [h.leaf, h.start, h.end]), [['heart-failure/0', 0, 10]], 'trailing space trimmed');
  r = await hl([{ leaf: 'heart-failure/0', start: 4, end: 25 }, { leaf: 'heart-failure/2.1.0', start: 0, end: 14 }]);
  assert.deepEqual(r.body.highlights.map((h) => [h.leaf, h.start, h.end]).sort(), [['heart-failure/0', 0, 25], ['heart-failure/2.1.0', 0, 14]]);
  assert.equal((await hl([{ leaf: 'heart-failure/0', start: 3, end: 4 }])).status, 400, 'a space alone is not a highlight');
  const partWord = await hl([{ leaf: 'heart-failure/0', start: 36, end: 40 }], 'u3');
  assert.deepEqual(partWord.body.highlights.map((h) => [h.start, h.end]), [[34, 45]], '"mpat" grows to the whole word "sympathetic"');
  assert.equal((await hl([{ leaf: 'nope/0', start: 0, end: 5 }])).status, 400);
  assert.equal((await hl([{ leaf: 'heart-failure/0', start: 0, end: 4 }], 'u2')).status, 201, 'another student has their own');
  assert.equal(f.M.UsmleReading.docs.find((d) => d.user === 'b'.repeat(24)).highlights.find((h) => h.leaf === 'heart-failure/0').text, 'Low output turns on renin');

  // progress
  assert.equal((await f.call('PUT', '/reading/cardiovascular/progress', { section: 'nope', done: true })).status, 400);
  const p = (await f.call('PUT', '/reading/cardiovascular/progress', { section: 'heart-failure', done: true })).body;
  assert.deepEqual([p.done, p.last], [['heart-failure'], 'heart-failure']);
  const after = (await f.call('GET', '/reading')).body;
  assert.deepEqual([after.systems[0].done, after.systems[0].highlights], [1, 2]);
  assert.deepEqual(after.resume, { id: 'cardiovascular', name: 'Cardiovascular', done: 1, sections: 2, last: 'heart-failure' });
  const ov = (await f.call('GET', '/overview')).body;
  assert.deepEqual(ov.reading, { systems: 2, sections: 3, done: 1, resume: after.resume });
  assert.equal(ov.notebook, 1, 'one section with highlights is one notebook entry');

  // notebook
  const nb = (await f.call('GET', '/notebook?type=highlights')).body;
  assert.equal(nb.counts.highlights, 1);
  assert.equal(nb.entries.length, 1);
  assert.deepEqual(nb.entries[0].highlights.map((h) => h.text), ['Low output turns on renin', 'Spironolactone'], 'in reading order');
  assert.deepEqual(nb.entries[0].open, { system: 'cardiovascular', section: 'heart-failure' });
  assert.equal((await f.call('GET', '/notebook?q=spironolactone')).body.entries.length, 1, 'highlights are searchable');
  assert.equal((await f.call('GET', '/notebook?type=notes')).body.entries.length, 0);

  // a highlight whose text has since changed is not shown
  const doc = f.M.UsmleReading.docs.find((d) => d.user === 'b'.repeat(24));
  const drifted = doc.highlights.find((h) => h.leaf === 'heart-failure/2.1.0');
  drifted.text = 'Eplerenone';
  assert.equal((await f.call('GET', '/reading/cardiovascular')).body.highlights.length, 1);
  drifted.text = 'Spironolactone';

  const del = await f.call('DELETE', `/reading/cardiovascular/highlights/${drifted.hid}`);
  assert.deepEqual(del.body.highlights.map((h) => h.leaf), ['heart-failure/0']);
  assert.equal((await f.call('PUT', '/reading/cardiovascular/progress', { section: 'heart-failure', done: false })).body.done.length, 0);
});
