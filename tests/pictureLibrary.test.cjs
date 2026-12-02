const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'isolated-picture-library-secret';
const { normalizeImageName, isValidImageName, hasImageSignature } = require('../utils/imageFiles');
const { createQuestionImageRouter } = require('../routes/questionImageRoutes');
const { createTestRouter } = require('../routes/testRoutes');

const oid = n => String(n).padStart(24, '0');
const admin = () => 'Bearer ' + jwt.sign({ role: 'admin' }, process.env.JWT_SECRET);
const student = id => 'Bearer ' + jwt.sign({ userId: id, role: 'user' }, process.env.JWT_SECRET);
const PNG = (seed) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from(`picture-${seed}`)]);
const JPG = (seed) => Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.from(`jpeg-${seed}`)]);
// A query that can be chained (.select().lean()...) and awaited.
const q = (fn) => { const p = { then: (a, b) => Promise.resolve().then(fn).then(a, b) }; for (const m of ['select', 'lean', 'sort', 'skip', 'limit', 'populate']) p[m] = () => p; return p; };
// Like q(), but .select('a b') keeps only those fields, as the database would.
const qs = (fn) => {
  let fields = null;
  const pick = v => (!fields || v == null ? v : Array.isArray(v) ? v.map(pick) : Object.fromEntries(Object.entries(v).filter(([k]) => k === '_id' || fields.includes(k))));
  const p = { then: (a, b) => Promise.resolve().then(fn).then(pick).then(a, b), select: f => { fields = f.split(/\s+/).map(x => x.replace(/^\+/, '')); return p; } };
  for (const m of ['lean', 'sort', 'skip', 'limit']) p[m] = () => p;
  return p;
};
async function listen(t, app) {
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => new Promise(r => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('picture names are cleaned from file names', () => {
  assert.equal(normalizeImageName('Spinal Cord (H&E) 02.JPG'), 'spinal-cord-h-e-02');
  assert.equal(normalizeImageName('  anat_b3__histo-07.png '), 'anat_b3__histo-07');
  assert.equal(normalizeImageName('../../etc/passwd'), 'etc-passwd');
  assert.equal(isValidImageName('anat-b3-histo-07'), true);
  assert.equal(isValidImageName(''), false);
  assert.equal(isValidImageName('-starts-with-dash'), false);
  assert.equal(hasImageSignature({ mimetype: 'image/png', buffer: PNG(1) }), true);
  assert.equal(hasImageSignature({ mimetype: 'image/png', buffer: JPG(1) }), false);
  assert.equal(hasImageSignature({ mimetype: 'image/gif', buffer: PNG(1) }), false);
});

// ---------- the library itself ----------
function library(t, { used = {} } = {}) {
  const images = [];
  const match = (img, f) => Object.entries(f).every(([k, v]) => (v && v.$regex) ? new RegExp(v.$regex).test(img[k]) : (v && v.$in) ? v.$in.includes(img[k]) : img[k] === v);
  const QuestionImage = {
    findOne: f => qs(() => images.find(i => match(i, f)) || null),
    find: f => qs(() => images.filter(i => match(i, f))),
    countDocuments: async f => images.filter(i => match(i, f)).length,
    create: async doc => { images.push({ _id: oid(images.length + 1), ...doc }); },
    updateOne: async (f, ch) => { Object.assign(images.find(i => i._id === f._id), ch.$set); },
    deleteOne: async f => { const i = images.findIndex(x => x.name === f.name); if (i < 0) return { deletedCount: 0 }; images.splice(i, 1); return { deletedCount: 1 }; },
  };
  const Question = {
    aggregate: async ([m]) => m.$match.imageName.$in.filter(n => used[n]).map(n => ({ _id: n, count: used[n] })),
    countDocuments: async f => used[f.imageName] || 0,
  };
  const app = express(); app.use(express.json());
  app.use('/api/question-images', createQuestionImageRouter({ QuestionImage, Question, limiter: (_q, _r, n) => n() }));
  return { images, base: listen(t, app) };
}
async function send(base, files, extra = {}, auth = admin()) {
  const fd = new FormData();
  for (const [name, buf, type] of files) fd.append('images', new Blob([buf], { type }), name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const res = await fetch(`${base}/api/question-images/admin/batch`, { method: 'POST', body: fd, headers: auth ? { Authorization: auth } : {} });
  return { status: res.status, body: await res.json() };
}

test('a batch upload saves each picture once under its file name', async t => {
  const lib = library(t); const base = await lib.base;
  const r = await send(base, [['Spinal Cord.png', PNG(1), 'image/png'], ['thyroid.jpg', JPG(2), 'image/jpeg']]);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.results.map(x => [x.name, x.status]), [['spinal-cord', 'added'], ['thyroid', 'added']]);
  assert.equal(lib.images.length, 2);
  // The same file again, even under another name, is not stored twice.
  const again = await send(base, [['copy-of-cord.png', PNG(1), 'image/png']]);
  assert.equal(again.body.results[0].status, 'duplicate');
  assert.equal(again.body.results[0].name, 'spinal-cord');
  assert.equal(lib.images.length, 2);
});

test('a name used by a different picture is refused unless Replace is ticked', async t => {
  const lib = library(t); const base = await lib.base;
  await send(base, [['cerebellum.png', PNG(1), 'image/png']]);
  const clash = await send(base, [['cerebellum.png', PNG(2), 'image/png']]);
  assert.equal(clash.body.results[0].status, 'error');
  assert.match(clash.body.results[0].message, /already used/);
  const replaced = await send(base, [['cerebellum.png', PNG(2), 'image/png']], { overwrite: 'true' });
  assert.equal(replaced.body.results[0].status, 'replaced');
  assert.equal(lib.images.length, 1);
});

test('names can be given per file, and fake pictures are rejected', async t => {
  const lib = library(t); const base = await lib.base;
  const r = await send(base, [['IMG_0001.png', PNG(1), 'image/png'], ['notes.png', Buffer.from('this is text, not a picture'), 'image/png']], { names: JSON.stringify(['Anat B3 Histo 01']) });
  assert.deepEqual(r.body.results.map(x => [x.name, x.status]), [['anat-b3-histo-01', 'added'], ['notes', 'error']]);
  assert.equal(r.body.added, 1); assert.equal(r.body.errors, 1);
});

test('only admins can use the library', async t => {
  const lib = library(t); const base = await lib.base;
  assert.equal((await send(base, [['a.png', PNG(1), 'image/png']], {}, student(oid(1)))).status, 403);
  assert.equal((await send(base, [['a.png', PNG(1), 'image/png']], {}, null)).status, 401);
  assert.equal((await fetch(`${base}/api/question-images/admin`)).status, 401);
});

test('the list shows usage, the check finds missing names, and used pictures cannot be deleted', async t => {
  const lib = library(t, { used: { 'spinal-cord': 3 } }); const base = await lib.base;
  await send(base, [['spinal-cord.png', PNG(1), 'image/png'], ['thyroid.png', PNG(2), 'image/png']]);
  const h = { Authorization: admin(), 'Content-Type': 'application/json' };
  const list = await (await fetch(`${base}/api/question-images/admin`, { headers: h })).json();
  assert.equal(list.total, 2);
  assert.equal(list.images.find(i => i.name === 'spinal-cord').questions, 3);
  assert.equal(list.images[0].data, undefined);
  const check = await (await fetch(`${base}/api/question-images/admin/check`, { method: 'POST', headers: h, body: JSON.stringify({ names: ['Spinal Cord', 'tongue'] }) })).json();
  assert.deepEqual(check, { found: ['spinal-cord'], missing: ['tongue'] });
  const blocked = await fetch(`${base}/api/question-images/admin/spinal-cord`, { method: 'DELETE', headers: h });
  assert.equal(blocked.status, 409);
  assert.equal((await fetch(`${base}/api/question-images/admin/thyroid`, { method: 'DELETE', headers: h })).status, 200);
  assert.equal(lib.images.length, 1);
});

// ---------- tests that use library pictures ----------
test('questions sharing a library picture get one opaque key, never the picture name', async t => {
  const uid = oid(1), course = oid(2), subjectId = oid(3);
  const mk = (i, extra) => ({ _id: oid(100 + i), subjectId, questionText: `Q${i}?`, options: ['A', 'B', 'C', 'D'], correctAnswer: 'A', explanation: 'x', ...extra });
  const questions = [
    mk(1, { imageName: 'spinal-cord' }), mk(2, { imageName: 'spinal-cord' }), mk(3, { imageName: 'removed-picture' }),
    mk(4, { imageSize: 10, imageContentType: 'image/png' }), mk(5, {}),
  ];
  const app = express(); app.use(express.json());
  app.use('/api/tests', createTestRouter({
    User: { findById: async () => ({ _id: uid, courseId: course, level: 300 }) },
    Subject: { findById: async () => ({ _id: subjectId, courseId: course, level: 300, duration: 600 }) },
    Topic: { findById: async () => null },
    Question: { find: () => q(() => structuredClone(questions)) },
    QuestionImage: { find: f => q(() => [{ _id: oid(900), name: 'spinal-cord' }].filter(i => f.name.$in.includes(i.name))) },
    TestSession: { create: async doc => ({ _id: oid(700), ...doc }) },
    TestResult: {}, unlockBadges: async () => [],
  }));
  const base = await listen(t, app);
  const res = await fetch(`${base}/api/tests/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: student(uid) }, body: JSON.stringify({ subjectId }) });
  const body = await res.json();
  assert.equal(res.status, 201);
  const byText = Object.fromEntries(body.questions.map(x => [x.questionText, x]));
  assert.equal(byText['Q1?'].hasImage, true);
  assert.equal(byText['Q1?'].imageKey, oid(900));
  assert.equal(byText['Q2?'].imageKey, oid(900));
  assert.equal(byText['Q3?'].hasImage, false); // its picture is no longer in the library
  assert.equal(byText['Q4?'].hasImage, true);
  assert.equal(byText['Q4?'].imageKey, undefined); // its own picture, loaded per question as before
  assert.equal(byText['Q5?'].hasImage, false);
  assert.ok(!JSON.stringify(body).includes('spinal-cord'));
});

// ---------- importing questions that point to library pictures ----------
test('bulk import accepts library picture names and rejects unknown ones', async t => {
  const Subject = require('../models/Subject');
  const Topic = require('../models/Topic');
  const Question = require('../models/Question');
  const QuestionImage = require('../models/QuestionImage');
  const User = require('../models/User');
  const subjectId = oid(3), topicId = oid(4), course = oid(2);
  const saved = [];
  const stubs = [
    [Subject, 'findById', async () => ({ _id: subjectId })],
    [Topic, 'find', () => q(() => [{ _id: topicId }])],
    [QuestionImage, 'find', f => q(() => ['spinal-cord'].filter(n => f.name.$in.includes(n)).map(name => ({ name })))],
    [Question, 'insertMany', async docs => { saved.push(...docs); return docs; }],
  ];
  const originals = stubs.map(([m, k, fn]) => { const o = m[k]; m[k] = fn; return [m, k, o]; });
  t.after(() => originals.forEach(([m, k, o]) => { m[k] = o; }));
  const app = express(); app.use(express.json());
  app.use('/api/questions', require('../routes/questionRoutes'));
  const base = await listen(t, app);
  const post = body => fetch(`${base}/api/questions/bulk`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: admin() }, body: JSON.stringify(body) });
  const item = (text, imageName) => ({ topicId, questionText: text, options: ['Spinal cord', 'Cerebellum', 'Cerebrum', 'Thyroid'], correctAnswer: 'Spinal cord', explanation: 'Central canal with grey matter in an H shape.', ...(imageName ? { imageName } : {}) });

  const bad = await post({ subjectId, questions: [item('Identify this slide.', 'spinal-cord'), item('What surrounds the central canal?', 'tongue')] });
  assert.equal(bad.status, 400);
  assert.deepEqual((await bad.json()).missing, ['tongue']);
  assert.equal(saved.length, 0);

  const ok = await post({ subjectId, questions: [item('Identify this slide.', 'Spinal Cord'), item('What surrounds the central canal?', 'spinal-cord'), item('No picture here.')] });
  assert.equal(ok.status, 201);
  assert.deepEqual(saved.map(s => s.imageName), ['spinal-cord', 'spinal-cord', '']);

  // A student who may see the question gets the library picture through the question.
  const picture = { name: 'spinal-cord', data: PNG(1).toString('base64'), contentType: 'image/png' };
  const more = [
    [User, 'findById', async () => ({ _id: oid(1), courseId: course, level: 300 })],
    [Question, 'findById', () => q(() => ({ subjectId: { _id: subjectId, courseId: course, level: 200 }, imageData: '', imageContentType: '', imageName: 'spinal-cord' }))],
    [QuestionImage, 'findOne', f => q(() => (f.name === 'spinal-cord' ? picture : null))],
  ];
  more.forEach(([m, k, fn]) => { originals.push([m, k, m[k]]); m[k] = fn; });
  const img = await fetch(`${base}/api/questions/${oid(500)}/image`, { headers: { Authorization: student(oid(1)) } });
  assert.equal(img.status, 200);
  assert.deepEqual(await img.json(), { imageData: picture.data, imageContentType: 'image/png' });
});
