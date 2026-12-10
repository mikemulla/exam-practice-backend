const { test } = require('node:test');
const assert = require('node:assert/strict');
const clerking = require('../clerking');
const { validateCase } = require('../clerking/validate');
const { postingsForLevel, canSee, SECTIONS } = require('../clerking/format');

test('every clerking case is complete and marks add up to 100', () => {
  assert.ok(clerking.CASES.length >= 3);
  for (const c of clerking.CASES) {
    assert.deepEqual(validateCase(c), [], c.id);
    const total = c.checklist.reduce((s, i) => s + i.points, 0);
    assert.equal(total, 100, c.id);
  }
  assert.equal(Object.values(SECTIONS).reduce((a, b) => a + b, 0), 100);
});

test('the validator catches broken cases', () => {
  const good = clerking.CASES[0];
  const broken = { ...good, checklist: good.checklist.slice(1), title: 'Man with heart failure' };
  const problems = validateCase(broken).join(' | ');
  assert.match(problems, /history checklist adds up to 23, should be 25/);
  assert.match(problems, /gives away "heart"/);
  assert.ok(validateCase({ ...good, posting: 'dermatology' }).some((p) => /posting/.test(p)));
});

test('postings follow the student level, with earlier postings as extras', () => {
  assert.deepEqual(postingsForLevel(300), { main: [], other: [] });
  assert.deepEqual(postingsForLevel(400), { main: ['medicine', 'surgery'], other: [] });
  assert.deepEqual(postingsForLevel(500), { main: ['paediatrics', 'obgyn'], other: ['medicine', 'surgery'] });
  assert.deepEqual(postingsForLevel(600), { main: ['medicine', 'surgery'], other: ['paediatrics', 'obgyn'] });
  const finalOnly = clerking.CASES.find((c) => c.difficulty === 'final');
  assert.equal(canSee(finalOnly, 400), false);
  assert.equal(canSee(finalOnly, 500), false);
  assert.equal(canSee(finalOnly, 600), true);
});

test('the case picker never shows answers, findings or the checklist', () => {
  for (const level of [400, 500, 600]) {
    const json = JSON.stringify(clerking.casesForLevel(level));
    for (const key of ['"answer"', '"checklist"', '"examination"', '"investigations"', '"history"', '"viva"', '"teaching"']) {
      assert.equal(json.includes(key), false, `${key} leaked at ${level}`);
    }
    // Each case card (title, complaint, opening line…) must not give away that case's own diagnosis.
    const out = clerking.casesForLevel(level);
    for (const card of [...out.main, ...out.other].flatMap((p) => p.cases)) {
      const text = JSON.stringify(card).toLowerCase();
      for (const word of clerking.getCase(card.id).answer.hiddenWords) {
        const w = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.equal(new RegExp(`(^|[^a-z0-9])${w}($|[^a-z0-9])`).test(text), false, `${card.id} shows "${word}" at ${level}`);
      }
    }
  }
});

test('the two consultants are ready, with the same safety rules', () => {
  const list = clerking.consultants();
  assert.deepEqual(list.map((c) => c.nickname), ['Thunder', 'Aunty Ngozi']);
  assert.equal(list[0].strict, true);
  assert.equal('catchphrases' in list[0], false, 'character notes stay on the server');
  for (const c of Object.values(clerking.CONSULTANTS)) assert.ok(c.catchphrases.length >= 4 && c.opening && c.closing);
  assert.ok(clerking.SHARED_RULES.some((r) => /tribe, religion, gender/.test(r)));
  assert.ok(clerking.SHARED_RULES.some((r) => /score/.test(r)));
});

test('fact-check script: picks a provider, hides nothing it needs, parses and reports', async () => {
  const fc = require('../scripts/factcheck-clerking');
  assert.equal(fc.pickProvider({ GEMINI_API_KEY: 'g' }).name, 'gemini');
  assert.equal(fc.pickProvider({ GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' }).name, 'claude');
  assert.equal(fc.pickProvider({ GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', FACTCHECK_PROVIDER: 'gemini' }).name, 'gemini');
  assert.throws(() => fc.pickProvider({}), /GEMINI_API_KEY/);
  const c = require('../clerking').getCase('med-01');
  const shown = fc.caseForReview(c);
  assert.ok(shown.examination && shown.investigations && shown.checklist && shown.answer.diagnosis);
  let sent = null;
  const fake = async (url, opts) => { sent = { url, opts }; return { ok: true, json: async () => ({ content: [{ type: 'text', text: '```json\n{"verdict":"ok","issues":[{"severity":"note","where":"viva","problem":"Add a question on salt."},{"severity":"error","where":"vitals","problem":"BP too low for the story","fix":"Use 190/110"}]}\n```' }] }) }; };
  const r = await fc.factCheckCase(c, { provider: { name: 'claude', model: 'm' }, fetchImpl: fake, env: { ANTHROPIC_API_KEY: 'k' } });
  assert.match(sent.url, /api\.anthropic\.com/);
  assert.equal(sent.opts.headers['x-api-key'], 'k');
  assert.equal(r.verdict, 'fix', 'any error means fix, whatever the model said');
  assert.equal(r.issues[0].severity, 'error');
  const md = fc.report([{ id: c.id, title: c.title, ...r }, { id: 'x', title: 'X', failed: 'Gemini API 429' }], { name: 'claude', model: 'm' }, new Date('2026-12-10T10:00:00Z'));
  assert.match(md, /1 to fix/);
  assert.match(md, /Fix: Use 190\/110/);
  assert.match(md, /Couldn't check: Gemini API 429/);
});

test('short test names: validated and matched as whole words', () => {
  const { validateCase } = require('../clerking/validate');
  const { matchInvestigations } = require('../clerking/investigations');
  const base = require('../clerking/cases/med-01.js');
  const c = { ...base, investigations: { ...base.investigations, 'Blood film for malaria parasites': 'Negative' }, testAliases: { 'Blood film for malaria parasites': ['MP', 'malaria parasite'] } };
  assert.deepEqual(validateCase(c), []);
  assert.deepEqual(matchInvestigations(c, 'MP please'), ['Blood film for malaria parasites']);
  assert.deepEqual(matchInvestigations(c, 'camp'), []);
  const bad = { ...c, testAliases: { 'Thyroid scan': ['TFT'], 'Blood film for malaria parasites': 'MP' } };
  const problems = validateCase(bad).join(' | ');
  assert.match(problems, /lists "Thyroid scan", which isn't an investigation/);
  assert.match(problems, /must be a list of words/);
});

test('1-tap chips and common short names find the right tests in any case', () => {
  const { matchInvestigations } = require('../clerking/investigations');
  const c = { investigations: { 'Full blood count': 'a', 'Packed cell volume': 'b', 'Blood film for malaria parasites': 'c', 'Haemoglobin electrophoresis': 'd', 'Blood culture': 'e', 'Grouping and cross-matching': 'f', 'Urine pregnancy test (beta-hCG)': 'g', 'Plain abdominal X-ray (erect and supine)': 'h', 'Chest X-ray': 'i', 'Serum bilirubin': 'j' } };
  const m = (q) => matchInvestigations(c, q);
  assert.deepEqual(m('MP'), ['Blood film for malaria parasites']);
  assert.deepEqual(m('Genotype'), ['Haemoglobin electrophoresis']);
  assert.deepEqual(m('PCV'), ['Full blood count', 'Packed cell volume']);
  assert.deepEqual(m('Group & crossmatch'), ['Grouping and cross-matching']);
  assert.deepEqual(m('Pregnancy test'), ['Urine pregnancy test (beta-hCG)']);
  assert.deepEqual(m('Abdominal X-ray'), ['Plain abdominal X-ray (erect and supine)']);
  assert.deepEqual(m('Chest X-ray'), ['Chest X-ray'], 'a chest x-ray request does not reveal the abdominal film');
  assert.deepEqual(m('SBR'), ['Serum bilirubin']);
  assert.deepEqual(m('Blood culture'), ['Blood culture']);
  assert.deepEqual(m('ECG'), []);
});
