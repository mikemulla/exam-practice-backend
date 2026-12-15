// Essay past questions: every rule an uploaded paper must pass.
// The website runs this file on every upload, and the paper pipeline (test-updated\essay-shared,
// essay_validate.cjs) runs the same copy before uploading. Keep the two identical.
//
// One paper = { id, course, level, subject, exam, year, credit?, questions: [...] }.
// One question = { label, text, marks, topic, parts, answerSource, answer }.
// A part can have sub-parts one level down: (a) with (i), (ii)… or (i) with (a), (b)…
// Their full label joins the two, "(a)(i)", and that is how an answer section points at one.
// The answer is written to the marks: about 30 to 100 words a mark (see wordRange).

const LEVELS = [100, 200, 300, 400, 500, 600];
const SOURCES = ["uploaded", "written"];
const ID_RE = /^[A-Z0-9][A-Z0-9-]{3,79}$/;
const LABEL_RE = /^[0-9]{1,2}[a-z]?$/;
const PART_RE = /^\((?:[a-z]{1,2}|[ivx]{1,5})\)$/;
const HTML_RE = /<\/?[a-z][^>]*>/i;
const BANNED_RE = /\b(as an ai|language model|chatgpt|claude|gemini|openai|anthropic)\b/i;
const LIMITS = { questions: 40, parts: 12, subparts: 10, sections: 30, blocks: 40, listItems: 20, tableRows: 20 };

const isStr = (v, min, max) => typeof v === "string" && v.trim().length >= min && v.length <= max;
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const words = (s) => String(s || "").split(/\s+/).filter(Boolean).length;

// Plain text of a block, for word counts and for the explanation prompt.
function blockText(b) {
  if (!b || typeof b !== "object") return "";
  if (b.type === "p") return b.text || "";
  if (b.type === "note") return `${b.label}: ${b.text}`;
  if (b.type === "list") return (b.items || []).map((x, i) => `${b.ordered ? `${i + 1}.` : "-"} ${x}`).join("\n");
  if (b.type === "table") return [b.columns || [], ...(b.rows || [])].map((r) => r.join(" | ")).join("\n");
  return "";
}
function answerText(answer) {
  if (!answer) return "";
  const out = [];
  if (answer.intro) out.push(answer.intro);
  for (const s of answer.sections || []) {
    out.push(`${s.heading}${s.marks ? ` (${s.marks} marks)` : ""}`);
    for (const b of s.body || []) out.push(blockText(b));
  }
  return out.join("\n\n").replace(/\*\*/g, "");
}
const answerWords = (answer) => words(answerText(answer));

// A part's marks: its own, or the sum of its sub-parts' when the paper only marks those.
function partMarks(p) {
  if (!p) return null;
  if (p.marks) return p.marks;
  const kids = Array.isArray(p.parts) ? p.parts : [];
  return kids.length && kids.every((c) => c && c.marks) ? kids.reduce((s, c) => s + c.marks, 0) : null;
}
// What an answer is marked by, for Bo's check: each sub-part when the paper marks every one of
// them (or marks none of the part), otherwise the part as a whole.
function markUnits(q) {
  const out = [];
  for (const p of (q && Array.isArray(q.parts) ? q.parts : [])) {
    const kids = Array.isArray(p.parts) ? p.parts : [];
    if (kids.length && (kids.every((c) => c.marks) || !p.marks)) {
      for (const c of kids) out.push({ label: `${p.label}${c.label}`, title: c.title, marks: c.marks ?? null });
    } else {
      out.push({ label: p.label, title: p.title, marks: partMarks(p) });
    }
  }
  return out;
}

// How long an answer should be: [error below, warn below, warn above, error above], in words.
function wordRange(marks) {
  if (!marks) return [150, 300, 1500, 2500];
  return [15 * marks, 30 * marks, 100 * marks, 160 * marks];
}

function checkText(label, v, min, max, errors) {
  if (!isStr(v, min, max)) { errors.push(`${label} must be ${min} to ${max} characters`); return; }
  if (HTML_RE.test(v)) errors.push(`${label} contains HTML; use plain text with **bold** only`);
  if (BANNED_RE.test(v)) errors.push(`${label} mentions an AI or a company: "${v.match(BANNED_RE)[0]}"`);
  if ((v.match(/\*\*/g) || []).length % 2) errors.push(`${label} has an unclosed **`);
}

function checkBlock(where, b, errors) {
  if (!b || typeof b !== "object") return errors.push(`${where} is not a block`);
  if (b.type === "p") return checkText(`${where} text`, b.text, 1, 1500, errors);
  if (b.type === "note") {
    checkText(`${where} label`, b.label, 2, 30, errors);
    return checkText(`${where} text`, b.text, 1, 600, errors);
  }
  if (b.type === "list") {
    if (typeof b.ordered !== "boolean") errors.push(`${where} needs ordered: true or false`);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > LIMITS.listItems) return errors.push(`${where} needs 1 to ${LIMITS.listItems} items`);
    b.items.forEach((x, i) => checkText(`${where} item ${i + 1}`, x, 1, 600, errors));
    return;
  }
  if (b.type === "table") {
    if (!Array.isArray(b.columns) || b.columns.length < 2 || b.columns.length > 5) return errors.push(`${where} needs 2 to 5 columns`);
    b.columns.forEach((c, i) => checkText(`${where} column ${i + 1}`, c, 1, 80, errors));
    if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > LIMITS.tableRows) return errors.push(`${where} needs 1 to ${LIMITS.tableRows} rows`);
    b.rows.forEach((r, i) => {
      if (!Array.isArray(r) || r.length !== b.columns.length) return errors.push(`${where} row ${i + 1} needs ${b.columns.length} cells`);
      r.forEach((c, j) => checkText(`${where} row ${i + 1} cell ${j + 1}`, c, 1, 300, errors));
    });
    return;
  }
  errors.push(`${where} has an unknown type "${b.type}" (use p, list, table or note)`);
}

function validateQuestion(q, where = "question") {
  const errors = [], warnings = [];
  if (!q || typeof q !== "object") return { errors: [`${where} is not an object`], warnings };
  if (typeof q.label !== "string" || !LABEL_RE.test(q.label)) errors.push(`${where}: label must look like "3" or "3b"`);
  checkText(`${where} text`, q.text, 10, 2000, errors);
  if (q.marks !== null && !isInt(q.marks, 1, 100)) errors.push(`${where}: marks must be a whole number from 1 to 100, or null if the paper gives none`);
  checkText(`${where} topic`, q.topic, 2, 60, errors);
  if (!SOURCES.includes(q.answerSource)) errors.push(`${where}: answerSource must be "uploaded" (based on an answer that came with the paper) or "written" (no answer came with it)`);

  const parts = Array.isArray(q.parts) ? q.parts : null;
  if (!parts || parts.length > LIMITS.parts) errors.push(`${where}: parts must be a list of 0 to ${LIMITS.parts}`);
  // Every label an answer section may point at: "(a)" and, for sub-parts, "(a)(i)".
  const targets = new Map();
  const checkPart = (p, w, label) => {
    checkText(`${w} title`, p?.title, 2, 120, errors);
    if (p?.marks !== null && !isInt(p?.marks, 1, 100)) errors.push(`${w}: marks must be a whole number or null`);
    if (p?.marks && !q.marks) errors.push(`${w} has marks but the question has none`);
    return label;
  };
  for (const [i, p] of (parts || []).entries()) {
    const w = `${where} part ${i + 1}`;
    if (!p || typeof p.label !== "string" || !PART_RE.test(p.label)) { errors.push(`${w}: label must look like "(a)" or "(ii)"`); continue; }
    if (targets.has(p.label)) errors.push(`${w}: label ${p.label} is used twice`);
    checkPart(p, `${w} ${p.label}`, p.label);
    targets.set(p.label, { part: p, parent: null });
    if (p.parts === undefined) continue;
    if (!Array.isArray(p.parts) || p.parts.length > LIMITS.subparts) { errors.push(`${w} ${p.label}: sub-parts must be a list of 0 to ${LIMITS.subparts}`); continue; }
    const seen = new Set();
    for (const [j, c] of p.parts.entries()) {
      const cw = `${w} ${p.label} sub-part ${j + 1}`;
      if (!c || typeof c.label !== "string" || !PART_RE.test(c.label)) { errors.push(`${cw}: label must look like "(i)" or "(a)"`); continue; }
      if (seen.has(c.label)) errors.push(`${cw}: label ${c.label} is used twice in ${p.label}`);
      seen.add(c.label);
      if (c.parts !== undefined && !(Array.isArray(c.parts) && !c.parts.length)) errors.push(`${cw}: sub-parts can't have parts of their own`);
      checkPart(c, `${where} part ${p.label}${c.label}`, `${p.label}${c.label}`);
      targets.set(`${p.label}${c.label}`, { part: c, parent: p.label });
    }
    if (p.marks && p.parts.length && p.parts.every((c) => isInt(c?.marks, 1, 100))) {
      const sum = p.parts.reduce((s, c) => s + c.marks, 0);
      if (sum !== p.marks) errors.push(`${where} part ${p.label}: sub-part marks add up to ${sum}, but ${p.label} is worth ${p.marks}`);
    }
  }
  if (parts && parts.length && q.marks && parts.every((p) => partMarks(p))) {
    const sum = parts.reduce((s, p) => s + partMarks(p), 0);
    if (sum !== q.marks) errors.push(`${where}: part marks add up to ${sum}, but the question is worth ${q.marks}`);
  }

  const a = q.answer;
  if (!a || typeof a !== "object") { errors.push(`${where}: answer is missing`); return { errors, warnings }; }
  if (a.intro !== undefined && a.intro !== "") checkText(`${where} intro`, a.intro, 1, 1500, errors);
  if (!Array.isArray(a.sections) || !a.sections.length || a.sections.length > LIMITS.sections) {
    errors.push(`${where}: answer needs 1 to ${LIMITS.sections} sections`);
    return { errors, warnings };
  }
  const covered = new Set();
  a.sections.forEach((s, i) => {
    const w = `${where} section ${i + 1}`;
    checkText(`${w} heading`, s?.heading, 2, 120, errors);
    const target = s?.part !== null && s?.part !== undefined ? targets.get(s.part) : null;
    if (s?.part !== null && s?.part !== undefined) {
      if (!target) errors.push(`${w}: part ${s.part} is not one of the question's parts${targets.size ? ` (use one of ${[...targets.keys()].join(", ")})` : ""}`);
      else if (covered.has(s.part)) errors.push(`${w}: part ${s.part} already has a section`);
      else covered.add(s.part);
    }
    if (s?.marks !== null && s?.marks !== undefined && !isInt(s.marks, 1, 100)) errors.push(`${w}: marks must be a whole number or null`);
    const due = target ? (target.parent ? target.part.marks : partMarks(target.part)) : null;
    if (due && s.marks !== due) errors.push(`${w}: marks ${s.marks ?? "missing"} should be ${due}, the marks for ${s.part}`);
    if (!Array.isArray(s?.body) || !s.body.length || s.body.length > LIMITS.blocks) errors.push(`${w}: body needs 1 to ${LIMITS.blocks} blocks`);
    else s.body.forEach((b, j) => checkBlock(`${w} block ${j + 1}`, b, errors));
    if (s?.marks && Array.isArray(s.body)) {
      const sw = words(s.body.map(blockText).join(" "));
      if (sw < 10 * s.marks || sw > 200 * s.marks) warnings.push(`${w}: ${sw} words for ${s.marks} marks looks out of proportion`);
    }
  });
  // Each part needs a section: one for the whole part, or one for each of its sub-parts, not both.
  for (const p of parts || []) {
    if (!p || !targets.has(p.label)) continue;
    const kids = (Array.isArray(p.parts) ? p.parts : []).map((c) => `${p.label}${c?.label}`).filter((l) => targets.has(l));
    const kidSections = kids.filter((l) => covered.has(l));
    if (covered.has(p.label) && kidSections.length) errors.push(`${where}: part ${p.label} has a section of its own and sections for ${kidSections.join(", ")}; use one or the other`);
    else if (!covered.has(p.label) && !kidSections.length) errors.push(`${where}: the answer has no section for part ${p.label}${kids.length ? ` (or for each of ${kids.join(", ")})` : ""}`);
    else if (!covered.has(p.label)) for (const l of kids) if (!covered.has(l)) errors.push(`${where}: the answer has sections for some sub-parts of ${p.label} but none for ${l}`);
  }

  const n = answerWords(a);
  const [lo, warnLo, warnHi, hi] = wordRange(q.marks);
  const span = q.marks ? `for ${q.marks} marks` : "without marks";
  if (n < lo) errors.push(`${where}: answer is ${n} words, too short ${span} (at least ${lo})`);
  else if (n > hi) errors.push(`${where}: answer is ${n} words, too long ${span} (at most ${hi})`);
  else if (n < warnLo || n > warnHi) warnings.push(`${where}: answer is ${n} words; aim for ${warnLo} to ${warnHi} ${span}`);
  return { errors, warnings };
}

function validatePaper(p) {
  const errors = [], warnings = [];
  if (!p || typeof p !== "object") return { errors: ["paper is not an object"], warnings };
  if (typeof p.id !== "string" || !ID_RE.test(p.id)) errors.push('id must be capitals, digits and dashes, e.g. "MBBS-200-ANATOMY-2MB-2023"');
  checkText("course", p.course, 2, 80, errors);
  if (!LEVELS.includes(p.level)) errors.push(`level must be one of ${LEVELS.join(", ")}`);
  checkText("subject", p.subject, 2, 80, errors);
  checkText("exam", p.exam, 2, 100, errors);
  if (!isInt(p.year, 1980, new Date().getFullYear())) errors.push("year must be a past or current year");
  if (p.credit !== undefined && p.credit !== null && p.credit !== "") checkText("credit", p.credit, 2, 120, errors);
  if (!Array.isArray(p.questions) || !p.questions.length || p.questions.length > LIMITS.questions) {
    errors.push(`questions must be a list of 1 to ${LIMITS.questions}`);
    return { errors, warnings };
  }
  const seen = new Set();
  p.questions.forEach((q, i) => {
    const where = `question ${q?.label || i + 1}`;
    if (q && seen.has(q.label)) errors.push(`${where}: label is used twice in this paper`);
    if (q) seen.add(q.label);
    const r = validateQuestion(q, where);
    errors.push(...r.errors);
    warnings.push(...r.warnings);
  });
  return { errors, warnings };
}

function validateBatch(list) {
  const results = {}, batchErrors = [], batchWarnings = [];
  if (!Array.isArray(list)) return { results, batch: { errors: ["expected a list of papers"], warnings: [], stats: {} } };
  const ids = new Set();
  let questions = 0, marked = 0, written = 0;
  list.forEach((p, i) => {
    let key = (p && typeof p.id === "string" && p.id) || `#${i + 1}`;
    if (ids.has(key)) { batchErrors.push(`paper id ${key} appears twice`); key = `${key} (#${i + 1})`; }
    ids.add(key);
    results[key] = validatePaper(p);
    for (const q of (p && Array.isArray(p.questions) ? p.questions : [])) {
      questions++;
      if (q && q.marks) marked++;
      if (q && q.answerSource === "written") written++;
    }
  });
  return { results, batch: { errors: batchErrors, warnings: batchWarnings, stats: { papers: list.length, questions, withMarks: marked, writtenWithoutAnswer: written } } };
}

module.exports = { validatePaper, validateQuestion, validateBatch, answerText, answerWords, wordRange, partMarks, markUnits, LEVELS };
