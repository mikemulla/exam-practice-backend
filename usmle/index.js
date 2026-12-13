// USMLE question bank: the shared taxonomy and lab table, and the question rules.
// taxonomy.json, labs.json and validate.cjs are copies of the files the question pipeline uses
// (test-updated\usmle-shared). Keep them identical.
const taxonomy = require("./taxonomy.json");
const labs = require("./labs.json");
const { validateQuestion, validateBatch } = require("./validate.cjs");

const SYSTEMS = new Map(taxonomy.systems.map((s) => [s.id, s]));
const TOPICS = new Map();
for (const s of taxonomy.systems) for (const t of s.topics) TOPICS.set(t.id, { ...t, system: s.id });
const SUBJECTS = new Map(taxonomy.subjects.map((s) => [s.id, s]));
const STEPS = ["step1"];

const ctx = { taxonomy, labs };
const check = (q) => validateQuestion(q, ctx);
const checkBatch = (list) => validateBatch(list, ctx);

module.exports = { taxonomy, labs, SYSTEMS, TOPICS, SUBJECTS, STEPS, check, checkBatch };
