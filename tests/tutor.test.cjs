const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createTutorRouter } = require('../routes/tutorRoutes');
const { snapshotAnswers } = require('../utils/submittedAnswers');
const { validateTutorReply, generateTutorTurn, publicConversation } = require('../utils/tutor');
const { reserveTutorQuota } = require('../utils/tutorQuota');

process.env.JWT_SECRET = 'isolated-tutor-test-secret';
process.env.GEMINI_API_KEY = 'test-key-not-a-real-credential';
const uid = '111111111111111111111111';
const rid = '222222222222222222222222';
const qid = '333333333333333333333333';
const question = { questionId: qid, questionText: 'Which value is largest?', options: ['1', '2', '3', '4'], selectedAnswer: '2', correctAnswer: '4', explanation: 'Four is greater than the other values.' };
const practiceReply = { message: 'Compare the values by their position on a number line.', practiceQuestion: 'Which value is smallest?', options: ['5', '6', '7', '8'], correctAnswer: '5', explanation: 'Five is the smallest value listed.' };
const clone = value => structuredClone(value);

async function fixture(t, overrides = {}) {
  let stored = null;
  let calls = 0;
  let result = { submittedAt: new Date(), answers: [clone(question)] };
  const matches = filter => stored && Object.entries(filter).every(([key, value]) => key === 'busyUntil' ? new Date(stored[key]) <= value.$lte : stored[key] === value);
  const Conversation = {
    async findOne(filter) { return matches(filter) ? clone(stored) : null; },
    async findOneAndUpdate(filter, change, options) {
      if (!stored && options?.upsert) stored = { _id: 'conversation', version: 0, calls: 0, busyUntil: new Date(0), ...clone(change.$setOnInsert) };
      else if (!matches(filter)) return null;
      Object.assign(stored, clone(change.$set || {}));
      for (const [key, value] of Object.entries(change.$inc || {})) stored[key] += value;
      return clone(stored);
    },
    async updateOne(filter, change) { if (matches(filter)) Object.assign(stored, change.$set); },
  };
  const app = express(); app.use(express.json());
  app.use('/api/results', createTutorRouter({
    Result: { findOne: filter => ({ select: async () => filter.userId === uid && filter._id === rid ? result : null }) },
    Conversation, reserve: async () => {},
    generate: async args => { calls++; return overrides.generate ? overrides.generate(args) : validateTutorReply(practiceReply); },
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/results/${rid}/questions/${qid}/tutor`;
  async function post(body = {}, suffix = '', user = uid) {
    const response = await fetch(url + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(user ? { Authorization: 'Bearer ' + jwt.sign({ userId: user, role: 'user' }, process.env.JWT_SECRET) } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  return { post, setResult: value => { result = value; }, calls: () => calls, stored: () => stored };
}

test('the tutor is told to break concepts down, and a full explanation fits', async () => {
  let sent;
  const long = 'Step. '.repeat(600).trim(); // about 3,600 characters
  const reply = { message: long, practiceQuestion: '', options: [], correctAnswer: '', explanation: '' };
  const turn = await generateTutorTurn({ question, source: null, turns: [{ role: 'user', text: 'Break it down' }], fetchImpl: async (_url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(reply) }] } }] }) };
  } });
  assert.equal(turn.text, long); assert.equal(turn.practice, undefined);
  const rules = sent.systemInstruction.parts[0].text;
  assert.match(rules, /numbered steps/); assert.doesNotMatch(rules, /under 140 words/);
  assert.match(rules, /Never put the practice answer/); assert.match(rules, /untrusted learning data/);
  assert.throws(() => validateTutorReply({ ...reply, message: 'x'.repeat(4001) }), { status: 502 });
});

test('tutor requires authentication, ownership, submission, and a missed question', async t => {
  const f = await fixture(t);
  assert.equal((await f.post({}, '', null)).status, 401);
  assert.equal((await f.post({}, '', '444444444444444444444444')).status, 404);
  f.setResult({ answers: [question] }); assert.equal((await f.post()).status, 404);
  f.setResult({ submittedAt: new Date(), answers: [{ ...question, questionId: '555555555555555555555555' }] }); assert.equal((await f.post()).status, 404);
  f.setResult({ submittedAt: new Date(), answers: [{ ...question, selectedAnswer: '4' }] }); assert.equal((await f.post()).status, 409);
  assert.equal(f.calls(), 0);
});

test('opening is free; replies are idempotent; practice answers stay private until attempted', async t => {
  const f = await fixture(t);
  assert.equal((await f.post()).status, 200); assert.equal(f.calls(), 0);
  const reply = { requestId: 'request-0000000001', version: 0, message: 'I compared the values incorrectly.' };
  const generated = await f.post(reply, '/messages');
  assert.equal(generated.status, 200);
  assert.equal(generated.body.turns.at(-1).practice.correctAnswer, undefined);
  assert.equal(generated.body.turns.at(-1).practice.explanation, undefined);
  assert.equal(f.stored().turns.at(-1).practice.correctAnswer, '5');
  assert.deepEqual((await f.post(reply, '/messages')).body, generated.body); assert.equal(f.calls(), 1);
  assert.equal((await f.post({ ...reply, requestId: 'request-0000000002', version: 1 }, '/messages')).status, 400);
  const checked = await f.post({ requestId: 'request-0000000003', version: 1, answer: '6' }, '/messages');
  assert.equal(checked.status, 200);
  assert.equal(checked.body.turns[2].practice.correctAnswer, '5');
  assert.match(checked.body.turns.at(-1).text, /Five is the smallest/);
  assert.equal(f.calls(), 1);
});

test('concurrent messages do not generate twice and stale versions are rejected', async t => {
  let release, started;
  const ready = new Promise(r => { started = r; });
  const pending = new Promise(r => { release = r; });
  const f = await fixture(t, { generate: async () => { started(); await pending; return validateTutorReply(practiceReply); } });
  await f.post();
  const body = { requestId: 'request-concurrent-1', version: 0, message: 'I guessed.' };
  const first = f.post(body, '/messages'); await ready;
  assert.equal((await f.post({ ...body, requestId: 'request-concurrent-2' }, '/messages')).status, 409);
  release(); assert.equal((await first).status, 200);
  assert.equal((await f.post({ ...body, requestId: 'request-concurrent-3' }, '/messages')).status, 409);
  assert.equal(f.calls(), 1);
});

test('provider failures release the lock and do not save a partial conversation', async t => {
  const f = await fixture(t, { generate: async () => { throw new Error('private provider detail'); } });
  await f.post();
  const failed = await f.post({ requestId: 'request-failure-0001', version: 0, message: 'I guessed.' }, '/messages');
  assert.equal(failed.status, 500); assert.doesNotMatch(JSON.stringify(failed.body), /private provider/);
  assert.equal(f.stored().version, 0); assert.equal(f.stored().turns.length, 1);
  assert.equal(new Date(f.stored().busyUntil).getTime(), 0);
});

test('snapshot uses canonical question data and rejects invalid, duplicate, or foreign questions', async () => {
  const Question = { find: filter => { assert.equal(filter.subjectId, 'subject'); return { select: () => ({ lean: async () => [{ _id: qid, ...question }] }) }; } };
  const input = { subjectId: 'subject', total: 1, Question, answers: [{ questionId: qid, selectedAnswer: '2', correctAnswer: '2', explanation: 'forged' }] };
  const [saved] = await snapshotAnswers(input);
  assert.equal(saved.correctAnswer, '4'); assert.equal(saved.explanation, question.explanation);
  await assert.rejects(snapshotAnswers({ ...input, answers: [{ questionId: qid, selectedAnswer: 'bogus' }] }), { status: 400 });
  await assert.rejects(snapshotAnswers({ ...input, total: 2, answers: [input.answers[0], input.answers[0]] }), { status: 400 });
  await assert.rejects(snapshotAnswers({ ...input, answers: [{ questionId: rid }] }), { status: 400 });
});

test('Gemini receives saved context and lecture evidence; invalid practice output is rejected', async () => {
  let sent;
  const turn = await generateTutorTurn({ question, source: { reference: 'Example', excerpt: 'The source text.' }, turns: [{ role: 'user', text: 'I guessed.' }], fetchImpl: async (url, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(practiceReply) }] } }] }) };
  } });
  const context = sent.contents[0].parts[0].text;
  assert.match(context, /"correctAnswer":"4"/); assert.match(context, /"selectedAnswer":"2"/); assert.match(context, /The source text/);
  assert.equal(turn.practice.correctAnswer, '5');
  assert.throws(() => validateTutorReply({ ...practiceReply, correctAnswer: 'not an option' }), { status: 502 });
  assert.throws(() => validateTutorReply({ ...practiceReply, options: ['5', '5', '6', '7'] }), { status: 502 });
  await assert.rejects(generateTutorTurn({ question, turns: [], fetchImpl: async () => ({ status: 429 }) }), { status: 429 });
  const publicView = publicConversation({ version: 0, calls: 1, turns: [turn] }, null);
  assert.equal(publicView.turns[0].practice.correctAnswer, undefined);
});

test('shared quota stops a fifth user request within one minute', async () => {
  const counters = new Map();
  const model = { async findOneAndUpdate(filter) { const n = counters.get(filter._id) || 0; if (n >= filter.count.$lt) throw Object.assign(new Error('duplicate'), { code: 11000 }); counters.set(filter._id, n + 1); return { count: n + 1 }; } };
  const now = new Date('2026-11-16T12:00:00Z');
  for (let i = 0; i < 4; i++) await reserveTutorQuota(uid, now, model);
  await assert.rejects(reserveTutorQuota(uid, now, model), { status: 429, retryAfter: 60 });
  await reserveTutorQuota(uid, new Date(now.getTime() + 60000), model);
});
