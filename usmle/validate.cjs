'use strict';
// Rules every USMLE question must pass before it reaches the site.
// Used by the question pipeline (via validate.mjs) and by the backend upload route.
// validateQuestion(q, ctx) -> { errors: [], warnings: [] }
// validateBatch(list, ctx) -> { results: {id: {errors, warnings}}, batch: {errors, warnings, stats} }
// ctx = { taxonomy, labs } (the shared usmle_taxonomy.json and usmle_labs.json)

const LETTERS = 'ABCDE';
const STOP = new Set(('the a an of and or in on at to for with from by is are was were be been this that these those which what who whom whose most likely following patient his her their its he she they it as into after before during than then has have had not no but if also because about over under between both each other there here such only very more less'.split(' ')));
const BANNED_SOURCES = /\b(first aid|uworld|u-world|kaplan|amboss|nbme|boards and beyond|pathoma|sketchy)\b/i;
const UK_SPELLING = [
  [/\banaemi/i, 'anemia'], [/[a-z]aemi(a|c)/i, '-emia / -emic'], [/\bhaem(?!ophilus)/i, 'hem-'], [/oesophag/i, 'esophag-'], [/paediatr/i, 'pediatr-'],
  [/tumour/i, 'tumor'], [/ischaem/i, 'ischem-'], [/\bfoet/i, 'fet-'], [/oedema/i, 'edema'], [/leukaem/i, 'leukem-'],
  [/colour/i, 'color'], [/\bfibre/i, 'fiber'], [/centre/i, 'center'], [/\boestr/i, 'estr-'], [/gynaec/i, 'gynec-'],
  [/behaviour/i, 'behavior'], [/\bparacetamol/i, 'acetaminophen'], [/\badrenaline/i, 'epinephrine'],
  [/noradrenaline/i, 'norepinephrine'], [/\bsalbutamol/i, 'albuterol'], [/frusemide/i, 'furosemide'],
  [/glyceryl trinitrate/i, 'nitroglycerin'], [/\bpethidine/i, 'meperidine'], [/\bhaemophilia/i, 'hemophilia'],
];
const ABSOLUTE = /\b(always|never|all|none|only|completely|entirely)\b/i;
// Hard plausibility bounds for common tests (anything else: 0 to 50x the reference limit).
const BOUNDS = {
  ph: [6.8, 7.8], sodium: [100, 185], potassium: [1.5, 9.5], chloride: [65, 135], bicarbonate: [3, 50],
  pco2: [8, 130], po2: [20, 600], 'glucose-fasting': [15, 1500], 'glucose-random': [15, 1500], calcium: [3.5, 18],
  'hemoglobin-male': [2.5, 25], 'hemoglobin-female': [2.5, 25], 'platelet-count': [1000, 2500000],
  'leukocyte-count': [100, 400000], creatinine: [0.1, 25], 'urea-nitrogen': [1, 250],
  // Tests that can rise far above 50 times normal in real disease:
  'creatine-kinase-male': [5, 500000], 'creatine-kinase-female': [5, 500000],
  'alanine-aminotransferase-alt': [1, 20000], 'aspartate-aminotransferase-ast': [1, 20000],
  'lactate-dehydrogenase': [10, 50000], 'troponin-i': [0, 1000], 'd-dimer': [0, 100000],
  'ferritin-male': [1, 200000], 'ferritin-female': [1, 200000], 'prolactin-male': [0, 50000], 'prolactin-female': [0, 50000],
  'bilirubin-total': [0, 80], 'bilirubin-direct': [0, 60], amylase: [1, 30000], triglycerides: [10, 20000],
  'csf-cell-count': [0, 100000], 'csf-total-protein': [1, 3000], tsh: [0, 1000], 'erythrocyte-sedimentation-rate-male': [0, 160],
  'erythrocyte-sedimentation-rate-female': [0, 160], 'urine-total-protein': [0, 40000], 'intact-pth': [0, 5000],
};

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean);
const wc = (s) => words(s).length;
const norm = (s) => String(s || '').trim().toLowerCase();
const parseNum = (s) => {
  const m = String(s).trim().match(/^[<>≤≥~]?\s*(-?\d[\d,]*(?:\.\d+)?)/);
  return m ? Number(m[1].replace(/,/g, '')) : null;
};
const allText = (q) => [q.questionText, ...(q.options || []), q.explanation && q.explanation.correct,
  ...Object.values((q.explanation && q.explanation.wrong) || {}), q.educationalObjective,
  q.smartCard && q.smartCard.front, q.smartCard && q.smartCard.back, q.coverageConcept, ...(Array.isArray(q.distractorNotes) ? q.distractorNotes : []),
  ...(q.explanation && q.explanation.table ? [...(q.explanation.table.columns || []), ...[].concat(...(q.explanation.table.rows || []))] : [])].filter(Boolean).join('\n');

function sexOf(stem) {
  const t = ' ' + norm(stem) + ' ';
  const f = /\b(woman|girl|female|she|her|mother|pregnant)\b/.test(t);
  const m = /\b(man|boy|male|he|his|father)\b/.test(t);
  return f && !m ? 'female' : m && !f ? 'male' : null;
}
function valueForms(v) {
  const s = String(v);
  const out = new Set([s]);
  if (Math.abs(v) >= 1000 && Number.isInteger(v)) out.add(v.toLocaleString('en-US'));
  return [...out];
}
const unitKey = (u) => String(u || '').toLowerCase().replace(/\s+/g, '').replace(/mcg|ug/g, 'µg').replace(/^sec(ond)?s?$/, 'seconds');

function formatResult(r, fmt) {
  switch (fmt) {
    case 'percent0': return Math.round(r * 100) + '%';
    case 'percent1': return (Math.round(r * 1000) / 10).toFixed(1) + '%';
    case 'decimal1': return r.toFixed(1);
    case 'decimal2': return r.toFixed(2);
    case 'integer': return String(Math.round(r));
    default: return null;
  }
}
function evalFormula(formula, inputs) {
  if (!/^[\sA-Za-z0-9_+\-*/().]+$/.test(formula)) throw new Error('formula has characters other than names, numbers and + - * / ( )');
  const names = Object.keys(inputs);
  const unknown = (formula.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []).filter((n) => !names.includes(n));
  if (unknown.length) throw new Error('formula uses names not in inputs: ' + unknown.join(', '));
  // eslint-disable-next-line no-new-func
  return Function(...names, '"use strict"; return (' + formula + ');')(...names.map((n) => Number(inputs[n])));
}

function validateQuestion(q, ctx) {
  const E = [], W = [];
  const err = (m) => E.push(m), warn = (m) => W.push(m);
  const { taxonomy, labs } = ctx;
  if (!q || typeof q !== 'object') return { errors: ['not an object'], warnings: [] };

  // identity and taxonomy
  if (!/^S1-[A-Z]{3}-\d{4}$/.test(q.id || '')) err('id must look like S1-GEN-0001');
  if (q.step !== 'step1') err('step must be "step1"');
  const sys = (taxonomy.systems || []).find((s) => s.id === q.system);
  if (!sys) err('system "' + q.system + '" is not in the taxonomy');
  else if (!sys.topics.some((t) => t.id === q.topic)) err('topic "' + q.topic + '" is not a topic of system "' + q.system + '"');
  if (!(taxonomy.subjects || []).some((s) => s.id === q.subject)) err('subject "' + q.subject + '" is not in the taxonomy');
  if (!['easy', 'medium', 'hard'].includes(q.difficulty)) err('difficulty must be easy, medium or hard');
  if (!q.coverageConcept || wc(q.coverageConcept) > 14) err('coverageConcept is required, at most 14 words');
  if ('images' in q || 'image' in q) err('no images in this bank');

  // stem
  const stem = String(q.questionText || '');
  const short = q.system === 'biostatistics' || q.system === 'ethics';
  const n = wc(stem);
  if (n < (short ? 35 : 50) || n > 230) err('questionText must be ' + (short ? 35 : 50) + '-230 words (has ' + n + ')');
  if (!/\?\s*$/.test(stem)) err('questionText must end with the lead-in question and a "?"');
  const sentences = stem.split(/(?<=[.?!])\s+/);
  const leadIn = sentences[sentences.length - 1] || '';
  if (/\b(EXCEPT|NOT|LEAST)\b/.test(leadIn) || /\bnot\b/i.test(leadIn)) err('lead-in must not be negative (NOT / EXCEPT / LEAST)');

  // options
  const opts = Array.isArray(q.options) ? q.options.map(String) : [];
  if (opts.length !== 5) err('exactly 5 options required (has ' + opts.length + ')');
  if (new Set(opts.map(norm)).size !== opts.length) err('options must be different from each other');
  opts.forEach((o, i) => {
    if (!o.trim()) err('option ' + LETTERS[i] + ' is empty');
    if (wc(o) > 20) err('option ' + LETTERS[i] + ' is over 20 words');
    if (/\b(all|none) of the above\b|\bboth\b.*\band\b/i.test(o)) err('option ' + LETTERS[i] + ': no "all/none of the above" or "both A and B"');
    if (/^[A-E][.)]\s/.test(o)) err('option ' + LETTERS[i] + ' must not start with a letter label');
  });
  const ci = opts.indexOf(String(q.correctAnswer));
  if (ci < 0) err('correctAnswer must match one option exactly');
  const nums = opts.map(parseNum);
  const numeric = opts.length === 5 && nums.every((x) => x !== null);
  if (numeric) {
    for (let i = 1; i < nums.length; i++) if (!(nums[i] > nums[i - 1])) { err('number options must be in ascending order'); break; }
  } else if (opts.length === 5 && opts.every((o) => wc(o) <= 5)) {
    const sorted = [...opts].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    if (sorted.join('|') !== opts.join('|')) err('short options must be in alphabetical order: ' + sorted.join(' / '));
  }
  if (ci >= 0) {
    const wrong = opts.filter((_, i) => i !== ci);
    const longestWrong = Math.max(...wrong.map((o) => o.length));
    if (!numeric && opts[ci].length > 1.2 * longestWrong) err('correct answer is more than 120% of the longest wrong option');
    // clang: a distinctive stem word that only the correct option repeats
    const stemWords = new Set(words(norm(stem).replace(/[^a-z0-9 ]/g, ' ')).filter((w) => w.length >= 5 && !STOP.has(w)));
    const ow = (o) => new Set(words(norm(o).replace(/[^a-z0-9 ]/g, ' ')).filter((w) => w.length >= 5 && !STOP.has(w)));
    const clang = [...ow(opts[ci])].filter((w) => stemWords.has(w) && !wrong.some((o) => ow(o).has(w)));
    if (clang.length) warn('give-away: only the correct option repeats stem word(s): ' + clang.join(', '));
    if (wrong.some((o) => ABSOLUTE.test(o)) && !ABSOLUTE.test(opts[ci])) warn('absolute words (always/never/only...) appear only in wrong options');
  }

  // explanations
  const ex = q.explanation || {};
  const nc = wc(ex.correct);
  if (nc < 50 || nc > 150) err('explanation.correct must be 50-150 words (has ' + nc + ')');
  const wrongKeys = Object.keys(ex.wrong || {});
  const expected = opts.filter((o) => o !== String(q.correctAnswer));
  if (wrongKeys.length !== 4 || !expected.every((o) => wrongKeys.includes(o))) err('explanation.wrong needs one entry per wrong option, keyed by the exact option text');
  for (const [k, v] of Object.entries(ex.wrong || {})) {
    const m = wc(v);
    if (m < 12 || m > 60) err('explanation.wrong["' + k + '"] must be 12-60 words (has ' + m + ')');
  }
  if (ex.table != null) {
    const tb = ex.table;
    if (!Array.isArray(tb.columns) || tb.columns.length < 2 || tb.columns.length > 5) err('explanation.table needs 2-5 columns');
    else if (!Array.isArray(tb.rows) || tb.rows.length < 2 || tb.rows.length > 6 || !tb.rows.every((r) => Array.isArray(r) && r.length === tb.columns.length)) err('explanation.table needs 2-6 rows with one cell per column');
    else if ([...tb.columns, ...tb.rows.flat()].some((c) => wc(c) > 12)) err('explanation.table cells must be 12 words or fewer');
  }
  const eo = wc(q.educationalObjective);
  if (eo < 15 || eo > 50) err('educationalObjective must be 15-50 words (has ' + eo + ')');
  const sc = q.smartCard || {};
  if (!sc.front || wc(sc.front) > 30) err('smartCard.front is required, at most 30 words');
  if (!sc.back || wc(sc.back) > 45) err('smartCard.back is required, at most 45 words');
  const dn = Array.isArray(q.distractorNotes) ? q.distractorNotes : [];
  if (dn.length !== 4 || !expected.every((o) => dn.some((d) => String(d).startsWith(o + ' - ')))) err('distractorNotes: 4 entries, each "<wrong option> - true of ... / tempting because ..."');

  // sources and spelling
  const text = allText(q);
  if (BANNED_SOURCES.test(text)) err('mentions a commercial or exam source (First Aid, UWorld, NBME, ...); remove it');
  for (const [re, us] of UK_SPELLING) {
    const m = text.match(new RegExp('[A-Za-z-]*(?:' + re.source + ')[A-Za-z-]*', 'i'));
    if (m) err('use US spelling and US drug names as on the exam: "' + m[0] + '" -> ' + us);
  }

  // labs
  const labList = Array.isArray(q.labs) ? q.labs : [];
  const byId = Object.fromEntries((labs.tests || []).map((t) => [t.id, t]));
  const val = {};
  const sex = sexOf(stem);
  const markers = (stem.match(/\[LABS\]/g) || []).length;
  const hasMarker = markers === 1;
  if (markers > 1) err('questionText may contain the [LABS] marker only once');
  if (markers && !labList.length) err('questionText has a [LABS] marker but the labs list is empty');
  if (hasMarker && /\[LABS\][^?]*$/.test(stem) && !/\[LABS\][\s\S]*\?\s*$/.test(stem)) err('[LABS] must come before the lead-in question');
  for (const l of labList) {
    const t = byId[l && l.test];
    if (!t) { err('labs: "' + (l && l.test) + '" is not in usmle_labs.json'); continue; }
    if (typeof l.value !== 'number' || !isFinite(l.value)) { err('labs: ' + t.id + ' value must be a number'); continue; }
    val[t.id.replace(/-(male|female)$/, '')] = l.value;
    if (t.sex && sex && t.sex !== sex) err('labs: ' + t.id + ' is the ' + t.sex + ' range but the patient is ' + sex);
    const b = BOUNDS[t.id] || [0, 50 * (t.high || t.low || 1)];
    if (l.value < b[0] || l.value > b[1]) err('labs: ' + t.id + ' = ' + l.value + ' is not physiologically plausible');
    if (hasMarker) continue; // shown as a table where [LABS] sits, so the value is not written in the text
    const forms = valueForms(l.value);
    const at = forms.map((f) => stem.indexOf(f)).find((i) => i >= 0);
    if (at === undefined) { err('labs: value ' + l.value + ' for ' + t.id + ' does not appear in questionText (or put a [LABS] marker where the lab table should go)'); continue; }
    const after = stem.slice(at).match(/^[\d.,]+\s*([^\s,;)]+(?:\s?Hg|\s?H2O)?)/);
    const u = after && after[1];
    if (u && t.unit && /[/%]|hg|h2o|seconds|sec/i.test(u) && unitKey(u).replace(/[.,;]$/, '') !== unitKey(t.unit)) {
      err('labs: ' + t.id + ' is written in "' + u + '" but the reference unit is "' + t.unit + '"');
    }
  }
  if (val.ph != null && val.pco2 != null && val.bicarbonate != null) {
    const hh = 6.1 + Math.log10(val.bicarbonate / (0.03 * val.pco2));
    if (Math.abs(hh - val.ph) > 0.05) err('labs: pH ' + val.ph + ' does not fit PCO2 ' + val.pco2 + ' and HCO3- ' + val.bicarbonate + ' (expected about ' + hh.toFixed(2) + ')');
  }
  const ag = stem.match(/anion gap (?:is |of )?(\d+)/i);
  if (ag && val.sodium != null && val.chloride != null && val.bicarbonate != null) {
    const calc = val.sodium - (val.chloride + val.bicarbonate);
    if (Math.abs(calc - Number(ag[1])) > 1) err('anion gap ' + ag[1] + ' does not match Na - (Cl + HCO3-) = ' + calc);
  }

  // tables and calculations
  if (q.table != null) {
    const t = q.table;
    if (!Array.isArray(t.columns) || !Array.isArray(t.rows) || !t.rows.every((r) => Array.isArray(r) && r.length === t.columns.length)) {
      err('table needs columns[] and rows[][] with one cell per column');
    }
  }
  if (numeric && q.system === 'biostatistics' && !q.calc) err('biostatistics number answers need a calc block so the arithmetic can be rechecked');
  if (q.calc) {
    try {
      const r = evalFormula(String(q.calc.formula), q.calc.inputs || {});
      if (!isFinite(r)) throw new Error('result is not a number');
      if (Math.abs(r - Number(q.calc.result)) > Math.max(1e-6, Math.abs(r) * 0.005)) err('calc: formula gives ' + r + ' but result says ' + q.calc.result);
      const shown = formatResult(r, q.calc.format);
      if (!shown) err('calc.format must be percent0, percent1, decimal1, decimal2 or integer');
      else if (ci >= 0 && !String(q.correctAnswer).startsWith(shown)) err('calc: correct answer should read ' + shown + ' but is "' + q.correctAnswer + '"');
      if (q.table) {
        const cells = new Set(q.table.rows.flat().map((c) => String(c).replace(/,/g, '')));
        const missing = Object.entries(q.calc.inputs || {}).filter(([, v]) => !cells.has(String(v)));
        if (missing.length) warn('calc inputs not found in the table: ' + missing.map(([k]) => k).join(', '));
      }
    } catch (e) { err('calc: ' + e.message); }
  }
  return { errors: E, warnings: W };
}

function validateBatch(list, ctx) {
  const results = {}, BE = [], BW = [];
  const ids = new Set();
  const pos = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  let longest = 0, counted = 0;
  const stems = [];
  for (const q of list) {
    const r = validateQuestion(q, ctx);
    if (ids.has(q.id)) r.errors.push('duplicate id in this batch');
    ids.add(q.id);
    results[q.id || '(no id)'] = r;
    const opts = q.options || [];
    const ci = opts.indexOf(q.correctAnswer);
    if (ci >= 0) {
      pos[LETTERS[ci]]++;
      counted++;
      const len = opts.map((o) => String(o).length);
      if (len[ci] === Math.max(...len) && len.filter((x) => x === len[ci]).length === 1) longest++;
    }
    stems.push({ id: q.id, w: new Set(words(norm(q.questionText).replace(/[^a-z0-9 ]/g, ' '))) });
  }
  if (counted >= 20) {
    for (const [k, v] of Object.entries(pos)) {
      const p = v / counted;
      if (p < 0.1 || p > 0.3) BW.push('answer position ' + k + ' is ' + Math.round(p * 100) + '% of answers (aim for 10-30%)');
    }
    if (longest / counted > 0.35) BE.push('correct answer is the single longest option in ' + Math.round((100 * longest) / counted) + '% of questions (max 35%)');
  }
  for (let i = 0; i < stems.length; i++) for (let j = i + 1; j < stems.length; j++) {
    const a = stems[i].w, b = stems[j].w;
    const inter = [...a].filter((x) => b.has(x)).length;
    const jac = inter / (a.size + b.size - inter || 1);
    if (jac > 0.6) BW.push('stems of ' + stems[i].id + ' and ' + stems[j].id + ' are very similar (' + Math.round(jac * 100) + '% shared words)');
  }
  // The same concept twice is a duplicate even when the wording differs.
  // Biostatistics calculations may repeat with new numbers, so they are left out.
  const seenConcept = new Map();
  for (const q of list) {
    if (!q || q.system === 'biostatistics' || !q.coverageConcept) continue;
    const key = norm(q.coverageConcept).replace(/[^a-z0-9]+/g, ' ').trim();
    if (seenConcept.has(key)) BW.push('same concept in ' + seenConcept.get(key) + ' and ' + q.id + ' ("' + q.coverageConcept + '"): keep one, replace the other');
    else seenConcept.set(key, q.id);
  }
  return { results, batch: { errors: BE, warnings: BW, stats: { questions: list.length, answerPositions: pos, correctIsLongest: longest } } };
}

module.exports = { validateQuestion, validateBatch, formatResult, evalFormula };
