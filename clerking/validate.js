const { POSTINGS, SECTIONS, SYSTEM_LABELS, HISTORY_SECTIONS } = require("./format");
const { matchInvestigations } = require("./investigations");

// Checks a case is complete before it can be used. Returns a list of problems (empty = fine).
function validateCase(c) {
  const problems = [];
  const need = (cond, msg) => { if (!cond) problems.push(`${c?.id || "case"}: ${msg}`); };
  // Neutral ids (med-01, sur-02, paed-03, obg-04): the id is visible in the app's web address.
  need(c && typeof c.id === "string" && /^(med|sur|paed|obg)-\d{2}$/.test(c.id), "id must look like med-01, sur-01, paed-01 or obg-01");
  if (!c) return problems;
  need(POSTINGS[c.posting], "posting must be medicine, surgery, paediatrics or obgyn");
  need(Array.isArray(c.levels) && c.levels.length && c.levels.every((l) => [400, 500, 600].includes(l)), "levels must be 400, 500 and/or 600");
  need(["core", "final"].includes(c.difficulty), "difficulty must be core or final");
  for (const k of ["title", "complaint", "ward", "avatar"]) need(typeof c[k] === "string" && c[k].trim(), `${k} is missing`);
  need(Number(c.minutes) > 0, "minutes is missing");
  need(c.patient?.name && c.patient?.firstName && c.patient?.age && ["male", "female"].includes(c.patient?.sex), "patient name, age and sex are needed");
  need(c.speaker?.role && c.speaker?.opening?.english && c.speaker?.opening?.pidgin, "speaker role and opening (English and Pidgin) are needed");
  need(Array.isArray(c.history?.facts) && c.history.facts.length >= 8, "history needs at least 8 facts");
  need(c.examination && ["general", "vitals"].every((k) => c.examination[k]), "examination needs at least general and vitals");
  need(c.investigations && Object.keys(c.investigations).length >= 4, "at least 4 investigation results are needed");
  for (const system of Object.keys(c.examination || {})) need(SYSTEM_LABELS[system], `examination system "${system}" isn't one the app knows`);
  const sectionNames = HISTORY_SECTIONS.map(([k]) => k).concat("negatives");
  for (const f of c.history?.facts || []) need(sectionNames.includes(f.section) && f.says, `a history fact has an unknown section "${f.section}" or no text`);
  // Each test must be findable when the student types its name.
  for (const key of Object.keys(c.investigations || {})) need(matchInvestigations(c, key).includes(key), `investigation "${key}" can't be requested by its own name`);
  for (const [key, list] of Object.entries(c.testAliases || {})) {
    need(c.investigations?.[key] !== undefined, `testAliases lists "${key}", which isn't an investigation`);
    need(Array.isArray(list) && list.every((a) => typeof a === "string" && a.trim()), `testAliases for "${key}" must be a list of words`);
  }
  need(c.answer?.diagnosis && c.answer?.differentials?.length >= 2 && c.answer?.management?.length >= 3, "answer needs a diagnosis, 2+ differentials and 3+ management points");
  need(Array.isArray(c.viva) && c.viva.length >= 3, "at least 3 viva questions are needed");

  // Checklist: unique ids, known sections, and each section adds up to its marks.
  const items = Array.isArray(c.checklist) ? c.checklist : [];
  const ids = new Set();
  const totals = Object.fromEntries(Object.keys(SECTIONS).map((s) => [s, 0]));
  for (const item of items) {
    need(item.id && !ids.has(item.id), `checklist id "${item.id}" is missing or repeated`);
    ids.add(item.id);
    need(SECTIONS[item.section] !== undefined, `checklist item "${item.id}" has an unknown section`);
    need(Number.isInteger(item.points) && item.points > 0, `checklist item "${item.id}" needs whole-number points`);
    need(typeof item.item === "string" && item.item.trim(), `checklist item "${item.id}" needs a description`);
    if (totals[item.section] !== undefined) totals[item.section] += item.points;
  }
  for (const [section, marks] of Object.entries(SECTIONS)) {
    need(totals[section] === marks, `${section} checklist adds up to ${totals[section]}, should be ${marks}`);
  }

  // The picker must not give the diagnosis away.
  const shown = `${c.title} ${c.complaint}`.toLowerCase();
  for (const word of c.answer?.hiddenWords || []) {
    need(!shown.includes(word.toLowerCase()), `title or complaint gives away "${word}"`);
  }
  return problems;
}

module.exports = { validateCase };
