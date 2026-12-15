const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createEssayRouter } = require('../routes/essayRoutes');

process.env.JWT_SECRET = 'isolated-essay-test-secret';
// ObjectIds become hex strings, as they read back from the database.
const plain = (v) => (v instanceof Uint8Array ? Buffer.from(v) : v && typeof v === 'object' && v._bsontype === 'ObjectId' ? v.toHexString()
  : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);
const clone = (v) => { const p = plain(v); return p instanceof Uint8Array ? Buffer.from(p) : structuredClone(p); };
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


const example = require('./fixtures/essay-example-paper.json').papers[0];
const copy = (v) => JSON.parse(JSON.stringify(v));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1]);
const PDF = Buffer.from('%PDF-1.4\n% a tiny test file\n');

async function fixture(t) {
  const M = {
    EssayPaper: model(() => ({ status: 'draft', credit: '', publishedAt: null })),
    EssayQuestion: model(() => ({ reviewed: false, hidden: false, bo: {} })),
    EssayProgress: model(() => ({ read: false, saved: false, points: '', opened: [], followups: [], check: null })),
    EssaySubmission: model(() => ({ status: 'new', files: [] })),
    EssaySubmissionFile: model(),
    Course: model(),
    User: model(() => ({ tutorBonus: 0 })),
  };
  M.Course.docs.push({ _id: 'c'.repeat(24), name: 'MBBS' }, { _id: 'd'.repeat(24), name: 'Nursing' });
  M.User.docs.push(
    { _id: '1'.repeat(24), fullName: 'Ada Okafor', email: 'ada@example.com', courseId: 'c'.repeat(24), level: 300, tutorBonus: 0 },
    { _id: '2'.repeat(24), fullName: 'Tolu Bello', email: 'tolu@example.com', courseId: 'c'.repeat(24), level: 200, tutorBonus: 0 },
    { _id: '3'.repeat(24), fullName: 'Ngozi Eze', email: 'ngozi@example.com', courseId: 'd'.repeat(24), level: 200, tutorBonus: 0 },
  );
  const calls = { explain: [], followup: 0, check: 0, reserve: [] };
  const left = new Map(); // user id -> credits left
  const bo = {
    explain: async (q, kind) => { calls.explain.push([q.label, kind]); return kind === 'simple' ? { text: 'Think of it as a slanted tunnel.' } : kind === 'exam' ? { points: ['All four walls', 'Both sexes'], tip: 'Use headings.' } : { question: 'Which?', options: ['A', 'B', 'C', 'D'], answer: 0, explanation: 'Because.' }; },
    followup: async (_q, history, text) => { calls.followup++; return `Reply ${history.length + 1} to: ${text}`; },
    check: async (q) => { calls.check++; return { parts: q.parts.map((p) => ({ label: p.label, title: p.title, max: p.marks, got: Math.floor(p.marks / 2), feedback: 'Add more.' })), got: 7, total: 15, summary: 'Half way.' }; },
  };
  const app = express(); app.use(express.json({ limit: '8mb' }));
  app.use('/api/essays', createEssayRouter({
    ...M, bo,
    reserve: async (userId) => { const n = left.has(String(userId)) ? left.get(String(userId)) : 20; if (n < 1) throw Object.assign(new Error('used up'), { status: 429 }); left.set(String(userId), n - 1); calls.reserve.push(String(userId)); },
    allowance: async (userId) => ({ dailyLimit: 20, leftToday: left.has(String(userId)) ? left.get(String(userId)) : 20, bonus: 0 }),
  }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/essays`;
  const token = (who) => 'Bearer ' + jwt.sign(who === 'admin' ? { role: 'admin' } : { role: 'user', userId: { ada: '1', tolu: '2', ngozi: '3' }[who].repeat(24) }, process.env.JWT_SECRET);
  const call = async (method, path, body, who = 'ada') => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: token(who) }, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get('content-type') || '';
    return { status: r.status, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), type };
  };
  const send = async (fields, files, who = 'ada') => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    for (const f of files) fd.append('files', new Blob([f.data], { type: f.type }), f.name);
    const r = await fetch(base + '/submissions', { method: 'POST', headers: { Authorization: token(who) }, body: fd });
    return { status: r.status, body: await r.json() };
  };
  return { call, send, M, calls, left };
}
async function published(t) {
  const f = await fixture(t);
  const up = await f.call('POST', '/admin/papers/bulk', { papers: [example] }, 'admin');
  assert.deepEqual([up.status, up.body.inserted, up.body.rejected.length], [200, 1, 0]);
  const paperId = f.M.EssayPaper.docs[0]._id;
  assert.equal((await f.call('PUT', `/admin/papers/${paperId}`, { status: 'published' }, 'admin')).status, 200);
  return { ...f, paperId };
}

test('admin upload: checks every paper, needs a known course, upserts by id and keeps Bo text only when nothing changed', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call('POST', '/admin/papers/bulk', { papers: [example] })).status, 403, 'students cannot upload');
  const bad = copy(example); bad.id = 'NURSING-BAD'; bad.questions[1].parts[0].marks = 5;
  const elsewhere = copy(example); elsewhere.id = 'PHARMACY-200-X'; elsewhere.course = 'Pharmacy';
  const up = await f.call('POST', '/admin/papers/bulk', { papers: [example, bad, elsewhere] }, 'admin');
  assert.equal(up.body.inserted, 1);
  assert.deepEqual(up.body.rejected.map((r) => r.id), ['NURSING-BAD', 'PHARMACY-200-X']);
  assert.match(up.body.rejected[0].errors.join(' '), /add up to 14/);
  assert.match(up.body.rejected[1].errors.join(' '), /"Pharmacy" is not on Bambo. Use one of: MBBS, Nursing/);
  const paper = f.M.EssayPaper.docs[0];
  assert.deepEqual([paper.status, paper.questionCount, paper.totalMarks, paper.courseId], ['draft', 3, 35, 'c'.repeat(24)]);
  assert.deepEqual(f.M.EssayQuestion.docs.map((q) => [q.label, q.answerSource, q.words > 300]), [['2', 'written', true], ['3', 'uploaded', true], ['4', 'written', true]]);
  const nested = f.M.EssayQuestion.docs.find((q) => q.label === '4').parts;
  assert.deepEqual(nested.map((p) => [p.label, p.marks, p.parts.map((c) => `${c.label} ${c.marks}`)]), [['(a)', 6, ['(i) 3', '(ii) 3']], ['(b)', 4, []]], 'sub-parts are kept');

  const q3 = f.M.EssayQuestion.docs.find((q) => q.label === '3');
  q3.bo = { simple: { text: 'kept' } }; q3.reviewed = true;
  const again = await f.call('POST', '/admin/papers/bulk', { papers: [example] }, 'admin');
  assert.deepEqual([again.body.inserted, again.body.updated], [0, 1]);
  assert.equal(f.M.EssayQuestion.docs.find((q) => q.label === '3').bo.simple.text, 'kept', 'unchanged question keeps its Bo text');

  const changed = copy(example);
  changed.questions[1].answer.intro += ' It is shorter in children.';
  changed.questions = [changed.questions[1]];
  await f.call('POST', '/admin/papers/bulk', { papers: [changed] }, 'admin');
  const after = f.M.EssayQuestion.docs;
  assert.deepEqual(after.map((q) => q.label), ['3'], 'a question left out of the new upload is removed');
  assert.deepEqual([after[0].bo, after[0].reviewed], [{}, false], 'a changed answer is written again by Bo and checked again');
  assert.equal(f.M.EssayPaper.docs[0].questionCount, 1);
  assert.equal((await f.call('POST', '/admin/papers/bulk', { papers: new Array(11).fill(example) }, 'admin')).status, 400);
});

test('students see published papers of their own course, from their level, and only checked answers', async (t) => {
  const f = await fixture(t);
  await f.call('POST', '/admin/papers/bulk', { papers: [example] }, 'admin');
  const paperId = f.M.EssayPaper.docs[0]._id;
  assert.equal((await f.call('GET', '/papers')).body.papers.length, 0, 'a draft is not shown');
  await f.call('PUT', `/admin/papers/${paperId}`, { status: 'published' }, 'admin');

  const ada = (await f.call('GET', '/papers')).body;
  assert.deepEqual([ada.level, ada.levels, ada.myLevel, ada.subjects, ada.years], [200, [200], 300, ['Anatomy'], [2023]], 'no 300L papers yet, so it opens on 200L');
  assert.equal(ada.papers.length, 1);
  assert.deepEqual(ada.papers[0].preview.map((q) => q.label), ['3'], 'the answer written without one from the paper waits for an admin');
  assert.deepEqual(ada.credits, { left: 20, leftToday: 20, dailyLimit: 20, bonus: 0 });
  assert.equal((await f.call('GET', '/papers', null, 'ngozi')).body.papers.length, 0, 'another course sees nothing');

  const q2 = f.M.EssayQuestion.docs.find((q) => q.label === '2');
  assert.equal((await f.call('GET', `/questions/${q2._id}`)).status, 404);
  const rev = await f.call('PUT', `/admin/questions/${q2._id}`, { reviewed: true }, 'admin');
  assert.equal(rev.status, 200);
  const list = (await f.call('GET', '/papers')).body.papers[0];
  assert.deepEqual([list.questions, list.preview.map((q) => q.label)], [2, ['2', '3']]);
  assert.equal((await f.call('GET', '/papers?q=snuffbox')).body.papers[0].preview.length, 1, 'search finds the question');
  assert.equal((await f.call('GET', '/papers?q=kidney')).body.papers.length, 0);

  const summary = (await f.call('GET', '/admin/summary', null, 'admin')).body;
  assert.deepEqual(summary, { drafts: 0, toCheck: 1, newSubmissions: 0 }, 'question 4 still waits for a check');
  await f.call('PUT', `/admin/questions/${q2._id}`, { hidden: true }, 'admin');
  assert.equal((await f.call('GET', `/papers/${paperId}`)).body.questions.length, 1, 'hidden questions are left out');
  const admin = (await f.call('GET', `/admin/papers/${paperId}`, null, 'admin')).body;
  assert.deepEqual(admin.questions.map((q) => [q.label, q.live, q.hidden]), [['2', false, true], ['3', true, false], ['4', false, false]]);
});

test('reading a question: answer, moving between questions, progress and continue-where-you-stopped', async (t) => {
  const f = await published(t);
  const q2 = f.M.EssayQuestion.docs.find((q) => q.label === '2');
  const q3 = f.M.EssayQuestion.docs.find((q) => q.label === '3');
  await f.call('PUT', `/admin/questions/${q2._id}`, { reviewed: true }, 'admin');
  const r = (await f.call('GET', `/questions/${q3._id}`)).body;
  assert.deepEqual([r.position, r.total, r.prev, r.next], [2, 2, q2._id, null]);
  assert.equal(r.question.answer.sections.length, 3);
  assert.deepEqual(r.question.parts.map((p) => p.marks), [6, 4, 5]);
  assert.deepEqual(r.progress, { read: false, saved: false, points: '', bo: {}, followups: [], check: null });
  const p = await f.call('PUT', `/questions/${q3._id}/progress`, { read: true, saved: true, points: 'Walls and hernias' });
  assert.deepEqual(p.body, { read: true, saved: true, points: 'Walls and hernias' });
  assert.equal((await f.call('PUT', `/questions/${q3._id}/progress`, {})).status, 400);
  const lib = (await f.call('GET', '/papers')).body;
  assert.equal(lib.papers[0].read, 1);
  assert.deepEqual([lib.resume.questionId, lib.resume.position, lib.resume.total, lib.resume.subject], [q3._id, 2, 2, 'Anatomy']);
  assert.equal((await f.call('GET', '/papers?filter=saved')).body.papers[0].preview[0].id, q3._id);
  assert.equal((await f.call('GET', '/papers?filter=unread')).body.papers.length, 0);
  assert.equal((await f.call('GET', `/questions/${q3._id}`, null, 'ngozi')).status, 404, 'another course cannot open it');
});

test("Bo: explanations are written once and shared, each student pays one credit the first time; follow-ups and checks use a credit each", async (t) => {
  const f = await published(t);
  const q3 = f.M.EssayQuestion.docs.find((q) => q.label === '3');
  assert.equal((await f.call('POST', `/questions/${q3._id}/bo`, { kind: 'story' })).status, 400);
  const first = await f.call('POST', `/questions/${q3._id}/bo`, { kind: 'simple' });
  assert.equal(first.status, 200);
  assert.equal(first.body.content.text, 'Think of it as a slanted tunnel.');
  assert.equal(first.body.credits.left, 19);
  await f.call('POST', `/questions/${q3._id}/bo`, { kind: 'simple' });
  assert.equal(f.calls.reserve.length, 1, 'opening it again is free');
  const tolu = await f.call('POST', `/questions/${q3._id}/bo`, { kind: 'simple' }, 'tolu');
  assert.equal(tolu.body.content.text, 'Think of it as a slanted tunnel.');
  assert.deepEqual(f.calls.explain, [['3', 'simple']], 'written once, then shared');
  assert.equal(f.calls.reserve.length, 2, 'the second student still uses a credit');
  const read = (await f.call('GET', `/questions/${q3._id}`)).body.progress.bo;
  assert.deepEqual(Object.keys(read), ['simple']);

  f.left.set('2'.repeat(24), 0);
  const out = await f.call('POST', `/questions/${q3._id}/bo`, { kind: 'exam' }, 'tolu');
  assert.equal(out.status, 429);
  assert.equal(out.body.reason, 'no_credits');
  assert.deepEqual(f.calls.explain.length, 1, 'nothing is written when the student has no credits');

  assert.equal((await f.call('POST', `/questions/${q3._id}/ask`, { text: ' ' })).status, 400);
  const a1 = await f.call('POST', `/questions/${q3._id}/ask`, { text: 'Where is the deep ring?' });
  const a2 = await f.call('POST', `/questions/${q3._id}/ask`, { text: 'And the superficial ring?' });
  assert.deepEqual(a2.body.followups.map((x) => x.a), ['Reply 1 to: Where is the deep ring?', 'Reply 2 to: And the superficial ring?']);
  assert.equal(a1.body.credits.left, 18);

  assert.equal((await f.call('POST', `/questions/${q3._id}/check`, { answer: 'walls' })).status, 400);
  const c = await f.call('POST', `/questions/${q3._id}/check`, { answer: 'Anterior wall external oblique, posterior wall transversalis fascia, contents spermatic cord, indirect hernia.' });
  assert.equal(c.status, 200);
  assert.deepEqual([c.body.check.got, c.body.check.total, c.body.check.parts.length], [7, 15, 3]);
  assert.equal(c.body.credits.left, 16, '20 - 1 explanation - 2 follow-ups - 1 check');
  const back = (await f.call('GET', `/questions/${q3._id}`)).body.progress;
  assert.equal(back.check.summary, 'Half way.');
  assert.match(back.points, /^Anterior wall/);
});

test('send a paper: photos or a PDF, kept for admins, who can open the files and mark them', async (t) => {
  const f = await published(t);
  assert.equal((await f.send({ subject: 'Physiology' }, [])).status, 400);
  assert.equal((await f.send({ subject: 'Physiology' }, [{ data: Buffer.from('not a picture'), type: 'image/png', name: 'x.png' }])).status, 400);
  assert.equal((await f.send({ subject: '' }, [{ data: JPEG, type: 'image/jpeg', name: 'p1.jpg' }])).status, 400);
  const ok = await f.send({ subject: 'Physiology', exam: '2nd MB', year: '2022', note: 'Page 2 is faint' }, [{ data: JPEG, type: 'image/jpeg', name: 'p1.jpg' }, { data: PDF, type: 'application/pdf', name: 'paper.pdf' }]);
  assert.equal(ok.status, 201);
  assert.equal(ok.body.files, 2);
  const mine = (await f.call('GET', '/submissions/mine')).body.submissions;
  assert.deepEqual(mine.map((s) => [s.subject, s.status, s.files, s.year]), [['Physiology', 'new', 2, 2022]]);
  const list = (await f.call('GET', '/admin/submissions', null, 'admin')).body.submissions;
  assert.deepEqual([list[0].student.name, list[0].course, list[0].level, list[0].note], ['Ada Okafor', 'MBBS', 300, 'Page 2 is faint']);
  const pdf = await f.call('GET', `/admin/submissions/${list[0].id}/files/1`, null, 'admin');
  assert.equal(pdf.type, 'application/pdf');
  assert.ok(pdf.body.equals(PDF), 'the same bytes come back');
  assert.equal((await f.call('GET', `/admin/submissions/${list[0].id}/files/1`)).status, 403, 'students cannot open sent papers');
  assert.equal((await f.call('GET', '/admin/summary', null, 'admin')).body.newSubmissions, 1);
  assert.equal((await f.call('PUT', `/admin/submissions/${list[0].id}`, { status: 'used' }, 'admin')).body.status, 'used');
  for (let i = 0; i < 4; i++) await f.send({ subject: 'Biochemistry' }, [{ data: JPEG, type: 'image/jpeg', name: 'p.jpg' }]);
  assert.equal((await f.send({ subject: 'Biochemistry' }, [{ data: JPEG, type: 'image/jpeg', name: 'p.jpg' }])).status, 429, 'five a day');
});

test('admin: paper list counts, hiding a paper and deleting it with its questions and progress', async (t) => {
  const f = await published(t);
  const list = (await f.call('GET', '/admin/papers', null, 'admin')).body.papers;
  assert.deepEqual(list.map((p) => [p.pid, p.course, p.status, p.questions, p.toCheck, p.live]), [['MBBS-200-ANATOMY-2MB-2023-EXAMPLE', 'MBBS', 'published', 3, 2, 1]]);
  const q3 = f.M.EssayQuestion.docs.find((q) => q.label === '3');
  await f.call('PUT', `/questions/${q3._id}/progress`, { read: true });
  await f.call('PUT', `/admin/papers/${f.paperId}`, { status: 'hidden' }, 'admin');
  assert.equal((await f.call('GET', `/questions/${q3._id}`)).status, 404);
  assert.equal((await f.call('PUT', `/admin/papers/${f.paperId}`, { status: 'gone' }, 'admin')).status, 400);
  assert.equal((await f.call('DELETE', `/admin/papers/${f.paperId}`, null, 'admin')).status, 200);
  assert.deepEqual([f.M.EssayPaper.docs.length, f.M.EssayQuestion.docs.length, f.M.EssayProgress.docs.length], [0, 0, 0]);
});
