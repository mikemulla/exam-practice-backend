const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEssayBo } = require('../utils/essayBo');
const q = require('./fixtures/essay-example-paper.json').papers[0].questions[1];
const reply = (obj, finish = 'STOP', status = 200) => async (url, init) => { reply.last = { url, body: JSON.parse(init.body), key: init.headers['x-goog-api-key'] }; return { ok: status < 300, status, json: async () => ({ candidates: [{ finishReason: finish, content: { parts: [{ text: JSON.stringify(obj) }] } }] }) }; };
test('essay Bo: explanations, quiz checks, marks kept within each part, follow-ups and errors that keep the credit', async () => {
  const saved = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test';
  try {
  let f = reply({ text: 'The inguinal canal is a slanted tunnel in the lower abdominal wall. A good answer goes wall by wall, then contents.' });
  let bo = createEssayBo({ fetchImpl: f });
  assert.match((await bo.explain(q, 'simple')).text, /slanted/);
  assert.match(reply.last.url, /gemini-3\.1-flash-lite:generateContent$/);
  assert.match(reply.last.body.systemInstruction.parts[0].text, /You are Bo/);
  assert.match(reply.last.body.contents[0].parts[0].text, /detailedAnswer/);
  bo = createEssayBo({ fetchImpl: reply({ points: ['a', 'b', 'c'], tip: 'Use headings' }) });
  assert.deepEqual(await bo.explain(q, 'exam'), { points: ['a', 'b', 'c'], tip: 'Use headings' });
  bo = createEssayBo({ fetchImpl: reply({ question: 'Q?', options: ['A', 'B', 'C', 'D'], answer: 2, explanation: 'x' }) });
  assert.equal((await bo.explain(q, 'quiz')).answer, 2);
  bo = createEssayBo({ fetchImpl: reply({ question: 'Q?', options: ['A', 'A', 'C', 'D'], answer: 2, explanation: 'x' }) });
  await assert.rejects(bo.explain(q, 'quiz'), /quiz/);
  bo = createEssayBo({ fetchImpl: reply({ parts: [{ label: '(a)', got: 9, feedback: 'Good walls' }, { label: '(b)', got: 1.3, feedback: 'More' }, { label: '(c)', got: -2, feedback: 'Missing' }], summary: 'OK' }) });
  const c = await bo.check(q, 'my answer');
  assert.deepEqual(c.parts.map((p) => [p.label, p.max, p.got]), [['(a)', 6, 6], ['(b)', 4, 1.5], ['(c)', 5, 0]]);
  assert.deepEqual([c.got, c.total], [7.5, 15]);
  const q4 = require('./fixtures/essay-example-paper.json').papers[0].questions[2];
  bo = createEssayBo({ fetchImpl: reply({ parts: [{ label: '(a)(i)', got: 3, feedback: 'All six' }, { label: '(a)(ii)', got: 2, feedback: 'Order' }, { label: '(b)', got: 9, feedback: 'Ring' }], summary: 'ok' }) });
  const n = await bo.check(q4, 'my answer');
  assert.deepEqual(n.parts.map((p) => [p.label, p.max, p.got]), [['(a)(i)', 3, 3], ['(a)(ii)', 3, 2], ['(b)', 4, 4]], 'marked by sub-part');
  assert.deepEqual([n.got, n.total], [9, 10]);
  assert.match(reply.last.body.systemInstruction.parts[0].text, /\(a\)\(ii\)/);
  assert.match(reply.last.body.contents[0].parts[0].text, /subParts/);
  const noParts = { ...q, parts: [], marks: 10 };
  bo = createEssayBo({ fetchImpl: reply({ parts: [{ label: 'whole', got: 6, feedback: 'ok' }], summary: 's' }) });
  const w = await bo.check(noParts, 'x');
  assert.deepEqual([w.parts[0].label, w.got, w.total], ['', 6, 10]);
  bo = createEssayBo({ fetchImpl: reply({ reply: 'The deep ring is above the midpoint of the inguinal ligament.' }) });
  assert.match(await bo.followup(q, [{ q: 'hi', a: 'hello' }], 'Where is the deep ring?'), /midpoint/);
  assert.equal(reply.last.body.contents.length, 4);
  bo = createEssayBo({ fetchImpl: reply({}, 'STOP', 429) });
  await assert.rejects(bo.explain(q, 'simple'), (e) => e.status === 429 && /credit wasn't used/.test(e.message));
  bo = createEssayBo({ fetchImpl: reply({ text: 'x' }, 'MAX_TOKENS') });
  await assert.rejects(bo.explain(q, 'simple'), (e) => e.status === 502);
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(createEssayBo({ fetchImpl: reply({}) }).explain(q, 'simple'), (e) => e.status === 503);
  } finally {
    if (saved === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved;
  }
});
