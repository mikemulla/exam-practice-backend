const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gen = require('../scripts/generate-clerking-cases');
const { validateCase } = require('../clerking/validate');

const PLAN = [
  { id: 'sur-01', posting: 'surgery', levels: [400, 600], difficulty: 'core', ward: 'Surgical emergency', diagnosis: 'BPH with acute urinary retention', patient: '68, male', speaker: 'patient' },
  { id: 'paed-01', posting: 'paediatrics', levels: [500], difficulty: 'core', ward: 'CHER', diagnosis: 'Severe malaria', patient: '3-year-old boy', speaker: 'mother' },
  { id: 'sur-02', posting: 'surgery', levels: [400, 600], difficulty: 'core', ward: 'Surgical clinic', diagnosis: 'Breast cancer', patient: '47, female', speaker: 'patient' },
];

function dirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'casegen-'));
  const casesDir = path.join(base, 'cases'); const draftsDir = path.join(base, 'drafts');
  fs.mkdirSync(casesDir);
  for (const f of ['med-01.js', 'med-03.js']) fs.copyFileSync(path.join(__dirname, '..', 'clerking', 'cases', f), path.join(casesDir, f));
  return { casesDir, draftsDir };
}

// A fake Message Batches API. The handler answers each request; batches end straight away.
function fakeApi(handler, { failStatusOf } = {}) {
  const store = { batches: {}, n: 0, posts: [] };
  const make = (s) => async (url, init = {}) => {
    const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
    if (url.endsWith('/v1/messages/batches') && init.method === 'POST') {
      const body = JSON.parse(init.body); const id = `b${++s.n}`;
      s.posts.push({ id, body, headers: init.headers });
      s.batches[id] = body.requests.map((r) => ({ custom_id: r.custom_id, result: handler(r) }));
      return json({ id, processing_status: 'in_progress' });
    }
    let m = url.match(/batches\/(b\d+)$/);
    if (m) {
      if (failStatusOf && failStatusOf.has(m[1])) { failStatusOf.delete(m[1]); throw new Error('network down'); }
      return json({ id: m[1], processing_status: 'ended', results_url: `https://fake.test/results/${m[1]}`, request_counts: {} });
    }
    m = url.match(/results\/(b\d+)$/);
    if (m) { const text = s.batches[m[1]].map((r) => JSON.stringify(r)).join('\n'); return { ok: true, status: 200, text: async () => text }; }
    throw new Error(`unexpected ${url}`);
  };
  return { store, fetchImpl: make(store) };
}

const reply = (model, text, stop = 'end_turn') => ({ type: 'succeeded', message: { model, stop_reason: stop, content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text }], usage: { input_tokens: 10000, output_tokens: 5000 } } });
const sample = require('../clerking/cases/med-01.js');

function handler() {
  const reviews = {};
  return (r) => {
    const { model } = r.params; const prompt = r.params.messages[0].content;
    let m = prompt.match(/^Write case (\S+)\./);
    if (m) return m[1] === 'sur-02' ? reply(model, 'Sorry, I cannot.') : reply(model, '```json\n' + JSON.stringify({ ...sample, id: 'WRONG', posting: 'medicine' }) + '\n```');
    m = prompt.match(/^Fix case (\S+)\./);
    if (m) { const current = JSON.parse(prompt.split('CURRENT CASE:\n')[1]); return reply(model, JSON.stringify({ ...current, teaching: 'Fixed teaching point.' })); }
    m = prompt.match(/^Review case (\S+) /);
    if (m) {
      reviews[m[1]] = (reviews[m[1]] || 0) + 1;
      const issues = m[1] === 'sur-01' && reviews[m[1]] === 1 ? [{ severity: 'error', where: 'vitals', problem: 'BP too low', fix: 'Use 160/95' }] : [{ severity: 'note', where: 'viva', problem: 'Could add one' }];
      return reply(model, JSON.stringify({ verdict: 'ok', issues }));
    }
    throw new Error(`unexpected prompt ${prompt.slice(0, 40)}`);
  };
}

test('case generator: writes, checks, fixes and holds in one run', async () => {
  const d = dirs(); const api = fakeApi(handler()); const logs = [];
  const r = await gen.run({ plan: PLAN, ...d, key: 'test-key', fetchImpl: api.fetchImpl, pollMs: 0, log: (m) => logs.push(m) });
  assert.deepEqual(r.ready.map((x) => x.id), ['sur-01', 'paed-01']);
  assert.deepEqual(r.held.map((x) => x.id), ['sur-02']);
  const sur = require(path.join(d.casesDir, 'sur-01.js'));
  assert.equal(sur.id, 'sur-01', 'id comes from the plan, not the model');
  assert.equal(sur.posting, 'surgery');
  assert.equal(sur.teaching, 'Fixed teaching point.', 'the flagged case was fixed');
  assert.deepEqual(validateCase(sur), []);
  assert.deepEqual(require(path.join(d.casesDir, 'paed-01.js')).levels, [500]);
  assert.ok(fs.existsSync(path.join(d.draftsDir, 'held', 'sur-02.json')));
  assert.match(fs.readFileSync(path.join(d.draftsDir, 'report.md'), 'utf8'), /2 ready.*1 held/s);
  assert.equal(fs.readFileSync(path.join(d.draftsDir, '.gitignore'), 'utf8'), '*\n');
  // One batch per step: write, write-retry (sur-02), review-1, fix-1 (sur-01), review-2 (sur-01).
  assert.deepEqual(api.store.posts.map((p) => p.body.requests.length), [3, 1, 2, 1, 1]);
  const first = api.store.posts[0];
  assert.equal(first.headers['x-api-key'], 'test-key');
  assert.equal(first.body.requests[0].params.model, 'claude-sonnet-5-5');
  assert.equal(first.body.requests[0].params.system[0].cache_control.type, 'ephemeral');
  assert.match(first.body.requests[0].params.system[0].text, /EXAMPLE 2/);
  assert.equal(api.store.posts[2].body.requests[0].params.model, 'claude-opus-5-5');
  assert.equal(api.store.posts[1].body.requests[0].params.max_tokens, 36000, 'retry gets more room');
  assert.ok(r.spent > 0);
  assert.ok(!logs.join('\n').includes('test-key'), 'the key is never logged');
});

test('case generator: picks up a sent batch after a crash instead of paying twice', async () => {
  const d = dirs();
  const fail = new Set(['b3']);
  const api = fakeApi(handler(), { failStatusOf: fail });
  const opts = { plan: PLAN, ...d, key: 'k', fetchImpl: api.fetchImpl, pollMs: 0, log: () => {} };
  await assert.rejects(gen.run(opts), /network down/);
  assert.equal(api.store.posts.length, 3, 'write, write-retry and review-1 were sent');
  const r = await gen.run(opts);
  assert.equal(r.ready.length, 2);
  assert.equal(api.store.posts.length, 5, 'review-1 was picked up, not sent again');
  const again = await gen.run(opts);
  assert.equal(again.ready.length, 0, 'sur-01 and paed-01 now exist');
  assert.equal(api.store.posts.length, 7, 'a new run only retries the held case');
});

test('case generator: budget stop, dry run and key file', async () => {
  const d = dirs(); const api = fakeApi(handler());
  await assert.rejects(gen.run({ plan: PLAN, ...d, key: 'k', budget: 0.05, fetchImpl: api.fetchImpl, pollMs: 0, log: () => {} }), /Stopped before "write"/);
  assert.equal(api.store.posts.length, 0, 'nothing sent over budget');
  const dry = await gen.run({ plan: PLAN, ...dirs(), dryRun: true, log: () => {} });
  assert.deepEqual(dry.ids, ['sur-01', 'paed-01', 'sur-02']);
  assert.ok(dry.worst > 0);
  const keyFile = path.join(d.draftsDir, 'k.txt'); fs.writeFileSync(keyFile, '  secret-from-file\n');
  assert.equal(gen.readKey({ ANTHROPIC_API_KEY_FILE: keyFile }), 'secret-from-file');
  assert.equal(gen.readKey({ ANTHROPIC_API_KEY: 'a', ANTHROPIC_API_KEY_FILE: keyFile }), 'a');
  assert.equal(gen.readKey({}), null);
  await assert.rejects(gen.run({ plan: PLAN, ...dirs(), only: ['nope-01'], key: 'k', log: () => {} }), /isn't in clerking\/plan.js/);
});

test('case generator: the plan is valid and unique', () => {
  const plan = require('../clerking/plan');
  assert.equal(plan.length, 40);
  assert.equal(new Set(plan.map((s) => s.id)).size, 40);
  const existing = fs.readdirSync(path.join(__dirname, '..', 'clerking', 'cases')).map((f) => f.slice(0, -3));
  for (const s of plan) {
    assert.match(s.id, /^(med|sur|paed|obg)-\d{2}$/);
    if (existing.includes(s.id)) assert.equal(require(`../clerking/cases/${s.id}.js`).posting, s.posting, `${s.id} was written for the wrong posting`);
    assert.ok(['medicine', 'surgery', 'paediatrics', 'obgyn'].includes(s.posting) && s.diagnosis && s.patient && s.ward && s.speaker && ['core', 'final'].includes(s.difficulty));
    assert.ok(s.levels.every((l) => [400, 500, 600].includes(l)));
  }
  const by = (p) => plan.filter((s) => s.posting === p).length;
  assert.deepEqual([by('medicine'), by('surgery'), by('paediatrics'), by('obgyn')], [7, 11, 11, 11]);
});
