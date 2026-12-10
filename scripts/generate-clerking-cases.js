#!/usr/bin/env node
// Writes the clerking cases in clerking/plan.js in one run, using Claude's Batch API (half price):
//
//   1. Sonnet writes every case            (one batch)
//   2. The validator checks each one       (free, local)
//   3. Opus reviews every valid case       (one batch)
//   4. Sonnet fixes what Opus or the validator flagged, Opus re-checks  (up to 2 rounds)
//   5. Cases that pass go straight into clerking/cases/; the rest wait in clerking/drafts/held/
//
//   npm run cases:generate                      # everything in the plan that isn't written yet
//   npm run cases:generate -- --only sur-01,obg-03
//   npm run cases:generate -- --dry-run         # shows what would run and the most it could cost
//
// Key: ANTHROPIC_API_KEY in .env, or ANTHROPIC_API_KEY_FILE=<path to a text file with the key>.
// Budget: stops before any step that could take spending past CASES_BUDGET_USD (default $20).
// Safe to stop and re-run: progress is saved in clerking/drafts/state.json, and a batch that was
// already sent is picked up again instead of being paid for twice.
const fs = require("fs");
const path = require("path");
const { validateCase } = require("../clerking/validate");
const { SECTIONS, SYSTEM_LABELS, HISTORY_SECTIONS, POSTINGS } = require("../clerking/format");
const { INSTRUCTIONS: REVIEW_RULES, caseForReview } = require("./factcheck-clerking");

const WRITER = process.env.CASES_WRITER_MODEL || "claude-sonnet-5-5";
const CHECKER = process.env.CASES_CHECKER_MODEL || "claude-opus-5-5";
// Batch API prices, US$ per million tokens.
const RATES = { "claude-sonnet-5-5": { in: 1, out: 5 }, "claude-opus-5-5": { in: 2, out: 10 } };
const rate = (model) => RATES[model] || { in: 2, out: 10 };
const ROOT = path.join(__dirname, "..", "clerking");

// ---------- prompts ----------

const STANDARD_TESTS = [
  "Full blood count", "Electrolytes, urea and creatinine", "Urinalysis", "Fasting blood sugar", "Random blood sugar",
  "Lipid profile", "ECG", "Chest X-ray", "Echocardiogram", "Abdominal ultrasound (or Pelvic ultrasound, Obstetric ultrasound)",
  "Liver function tests", "PT/INR", "Viral screening (HBsAg, anti-HCV, HIV)", "CT brain",
];

function writerRules() {
  return [
    "You write realistic long cases for Bambo, a clerking simulator used by Nigerian medical students (400L to 600L).",
    "An AI plays the patient (or a relative) and reveals only the facts in your case, one at a time, when the student asks. The student examines body systems one by one, requests tests by name, then presents to a consultant who marks them against your checklist. So the case must be complete, internally consistent and fair to mark.",
    "",
    "Write as an experienced Nigerian consultant and examiner. The case must feel like a real patient in a Nigerian teaching hospital: names, tribe, religion, occupation, town, money worries, delays, patent medicine stores, herbal remedies, NHIA/HMO or out-of-pocket costs, family and social context, where relevant. Results must use the units Nigerian labs report (e.g. mmol/L, g/dL, µmol/L), with values that fit the story. Management must match current practice and drugs available in Nigeria.",
    "",
    "Reply with ONE JSON object and nothing else. Fields:",
    "- id, posting, levels, difficulty: copy exactly from the brief.",
    "- ward, minutes (20–35), avatar (one emoji of a person with a medium-dark or dark skin tone modifier, matching age and sex), title (e.g. \"58-year-old retired civil servant\"), complaint (the main complaint in the speaker's words, in quotes style, without naming the diagnosis).",
    "- patient: {name, firstName, age (number; for a child under 2 use a number of years like 0.8 only if needed, otherwise write the age in the history), sex: \"male\"|\"female\", occupation, tribe, religion, marital, lives}.",
    "- speaker: {role: \"patient\" or the relative (mother, husband, brother...), name (if a relative), manner: how they talk and behave, what they worry about, how they react to the doctor, opening: {english, pidgin}}. The opening is the first thing they say; Pidgin must be natural Nigerian Pidgin.",
    `- history.facts: 14 to 24 facts, each {section, topic (optional short word), says}. section is one of: ${HISTORY_SECTIONS.map(([k]) => k).join(", ")}, or "negatives". Write "says" in the speaker's own voice as they would answer. Cover: complaint, onset/duration/progression of each symptom, associated symptoms, treatment so far, past medical/surgical history, drugs/herbal/allergies, family history, social history (alcohol, smoking, diet, income, housing, water), systems review, and one "negatives" fact listing the important negatives. For children include birth, feeding/nutrition, immunisation and development facts (use section past/social/systems as fits). For O&G include menstrual/obstetric/contraceptive/sexual history and LMP/EDD where relevant.`,
    `- examination: findings by system, as plain text. Keys must come from: ${Object.entries(SYSTEM_LABELS).map(([k, v]) => `${k} (${v})`).join(", ")}. Always include general and vitals; include every system an examiner would expect for this case, with normal findings stated where relevant.`,
    `- investigations: 6 to 10 results {test name: result}. Use these standard names when the test is one of them: ${STANDARD_TESTS.join("; ")}. Results only, no interpretation the student should make themselves.`,
    "- testAliases: {test name: [short names students type]} for every test that isn't one of the standard names above, e.g. \"Blood film for malaria parasites\": [\"MP\", \"malaria parasite\", \"blood film\", \"RDT\"]; \"Serum bilirubin\": [\"SBR\", \"bilirubin\"]. Don't use an alias that could mean another test.",
    "- answer: {diagnosis (full, examiner-style), hiddenWords (3–6 words that would give the diagnosis away; none may appear in title or complaint), differentials (3–5, most likely first), management (6–10 specific points: immediate, definitive, long-term, counselling and follow-up)}.",
    `- checklist: items {id (short kebab-case, unique), section, points (whole number), item (what earns the marks)}. Sections and their totals must be exactly: ${Object.entries(SECTIONS).map(([k, v]) => `${k} ${v}`).join(", ")} (total 100). History items must match facts in the case; examination items must match findings in the case; investigations items must match tests in the case.`,
    "- viva: 5 questions a Nigerian examiner would ask about this case.",
    "- teaching: the take-home point in 2–4 sentences.",
    "",
    "Two finished cases follow as examples of the exact format and level of detail. Write a NEW patient; don't copy their wording.",
  ].join("\n");
}

function loadExamples(casesDir) {
  return ["med-01", "med-03"]
    .map((id) => path.resolve(casesDir, `${id}.js`))
    .filter((f) => fs.existsSync(f))
    .map((f) => { delete require.cache[require.resolve(f)]; return JSON.stringify(require(f)); });
}

function writerSystem(casesDir) {
  return [writerRules(), ...loadExamples(casesDir).map((e, i) => `\nEXAMPLE ${i + 1}:\n${e}`)].join("\n");
}

function briefFor(spec) {
  const { id, posting, levels, difficulty, ward, diagnosis, patient, speaker } = spec;
  return { id, posting, postingName: POSTINGS[posting], levels, difficulty, ward, intendedDiagnosis: diagnosis, patientHint: patient, speaker };
}

const writePrompt = (spec) => `Write case ${spec.id}. Brief:\n${JSON.stringify(briefFor(spec), null, 2)}`;

function fixPrompt(spec, c, problems, issues) {
  const list = [
    ...problems.map((p) => `- [validator] ${p}`),
    ...issues.filter((i) => i.severity !== "note").map((i) => `- [${i.severity}] ${i.where}: ${i.problem}${i.fix ? ` (suggested fix: ${i.fix})` : ""}`),
  ];
  return [
    `Fix case ${spec.id}. Brief:\n${JSON.stringify(briefFor(spec), null, 2)}`,
    `\nA senior examiner and the format validator found these problems:\n${list.join("\n")}`,
    "\nCorrect every problem, and anything that depends on it (e.g. a changed finding must still match the checklist and diagnosis). Keep everything that was right. Keep id, posting, levels and difficulty exactly as in the brief.",
    "Reply with the complete corrected case as ONE JSON object and nothing else.",
    `\nCURRENT CASE:\n${JSON.stringify(c)}`,
  ].join("\n");
}

const REVIEW_SYSTEM = [
  REVIEW_RULES,
  "",
  "This case is for an AI clerking simulator: the AI patient reveals only the history facts listed, findings come only from the examination text, and results only from the investigations listed. Also flag as errors: a checklist item the student cannot earn from this case, a finding or result the checklist or diagnosis depends on that is missing, a title or complaint that gives the diagnosis away, Pidgin that isn't natural Nigerian Pidgin, and anything unsafe in management.",
].join("\n");

const reviewPrompt = (spec, c) => `Review case ${spec.id} (intended diagnosis: ${spec.diagnosis}).\n${JSON.stringify({ ...caseForReview(c), testAliases: c.testAliases || {} })}`;

// ---------- parsing ----------

function parseJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON in reply");
  return JSON.parse(s.slice(start, end + 1));
}

function readCase(spec, text) {
  const c = parseJson(text);
  // The brief decides these, whatever the model wrote.
  Object.assign(c, { id: spec.id, posting: spec.posting, levels: spec.levels, difficulty: spec.difficulty });
  if (!c.testAliases || typeof c.testAliases !== "object" || Array.isArray(c.testAliases)) delete c.testAliases;
  return c;
}

function readReview(text) {
  const raw = parseJson(text);
  const severities = ["error", "warning", "note"];
  const issues = (Array.isArray(raw.issues) ? raw.issues : [])
    .filter((i) => i && typeof i.problem === "string")
    .map((i) => ({ severity: severities.includes(i.severity) ? i.severity : "warning", where: String(i.where || "case"), problem: i.problem, fix: String(i.fix || "") }));
  return { issues };
}

// ---------- Batch API ----------

function makeClient({ key, fetchImpl = fetch, pollMs = 60000, maxWaitMs = 26 * 3600 * 1000, log = console.log }) {
  const headers = { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" };
  const call = async (url, init = {}) => {
    const r = await fetchImpl(url, { ...init, headers });
    if (r.status === 401 || r.status === 403) throw new Error("The Claude API refused the key. Check ANTHROPIC_API_KEY.");
    if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r;
  };
  return {
    async submit(requests) {
      const r = await call("https://api.anthropic.com/v1/messages/batches", { method: "POST", body: JSON.stringify({ requests }) });
      return (await r.json()).id;
    },
    async wait(id, label) {
      const started = Date.now();
      let lastLog = 0;
      for (;;) {
        const b = await (await call(`https://api.anthropic.com/v1/messages/batches/${id}`)).json();
        if (b.processing_status === "ended") return b;
        if (Date.now() - started > maxWaitMs) throw new Error(`Batch ${id} is still running after ${Math.round(maxWaitMs / 3600000)}h. Re-run later to pick it up.`);
        if (Date.now() - lastLog > 5 * 60000) {
          const n = b.request_counts || {};
          const done = (n.succeeded || 0) + (n.errored || 0) + (n.expired || 0) + (n.canceled || 0);
          log(`  [${label}] ${done}/${done + (n.processing || 0)} done, ${Math.round((Date.now() - started) / 60000)} min so far…`);
          lastLog = Date.now();
        }
        await new Promise((res) => setTimeout(res, pollMs));
      }
    },
    async results(batch) {
      const r = await call(batch.results_url);
      return (await r.text()).split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    },
  };
}

// ---------- the run ----------

async function run(opts = {}) {
  const {
    plan = require("../clerking/plan"),
    casesDir = path.join(ROOT, "cases"),
    draftsDir = path.join(ROOT, "drafts"),
    only = null,
    rounds = 2,
    budget = Number(process.env.CASES_BUDGET_USD || 20),
    dryRun = false,
    restart = false,
    key = null,
    fetchImpl = fetch,
    pollMs = 60000,
    log = console.log,
    now = () => new Date(),
  } = opts;

  fs.mkdirSync(path.join(draftsDir, "held"), { recursive: true });
  const ignore = path.join(draftsDir, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");

  const existing = new Set(fs.readdirSync(casesDir).filter((f) => f.endsWith(".js")).map((f) => f.slice(0, -3)));
  const wanted = only ? plan.filter((s) => only.includes(s.id)) : plan;
  if (only) for (const id of only) if (!plan.some((s) => s.id === id)) throw new Error(`${id} isn't in clerking/plan.js`);
  const specs = wanted.filter((s) => !existing.has(s.id));
  const ids = specs.map((s) => s.id);
  const spec = Object.fromEntries(specs.map((s) => [s.id, s]));
  if (!specs.length) { log("Nothing to write: every case in the plan already exists."); return { ready: [], held: [], spent: 0 }; }

  const system = writerSystem(casesDir);
  const estimate = (items) => items.reduce((sum, it) => sum + ((it.system.length + it.prompt.length) / 3 / 1e6) * rate(it.model).in + (it.maxTokens / 1e6) * rate(it.model).out, 0);
  const writeItem = (id) => ({ key: id, model: WRITER, system, prompt: writePrompt(spec[id]), maxTokens: 24000, effort: "medium" });
  const reviewItem = (id, c) => ({ key: id, model: CHECKER, system: REVIEW_SYSTEM, prompt: reviewPrompt(spec[id], c), maxTokens: 8000, effort: "medium" });
  const fixItem = (id, c, problems, issues) => ({ key: id, model: WRITER, system, prompt: fixPrompt(spec[id], c, problems, issues), maxTokens: 24000, effort: "medium" });

  if (dryRun) {
    const w = estimate(ids.map(writeItem));
    const r = ids.length * (((REVIEW_SYSTEM.length + 16000) / 3 / 1e6) * rate(CHECKER).in + (8000 / 1e6) * rate(CHECKER).out);
    const f = w * 1.15;
    const worst = w + (rounds + 1) * r + rounds * f;
    log(`Would write ${ids.length} case${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}`);
    log(`Writer ${WRITER}, checker ${CHECKER}, up to ${rounds} fix round${rounds === 1 ? "" : "s"}, budget $${budget.toFixed(2)}.`);
    log(`Most it could cost if every case used every token and every round: about $${worst.toFixed(2)}. Expected: roughly $${(ids.length * 0.25).toFixed(2)}.`);
    return { dryRun: true, ids, worst };
  }
  if (!key) throw new Error("Set ANTHROPIC_API_KEY (or ANTHROPIC_API_KEY_FILE) in exam-practice-backend/.env");

  // Saved progress. A finished run, or a different set of cases, starts a new state file.
  const statePath = path.join(draftsDir, "state.json");
  let state = !restart && fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : null;
  if (state && (state.finished || state.ids.join() !== ids.join())) {
    if (!state.finished) throw new Error(`An unfinished run for ${state.ids.join(", ")} is saved. Re-run with the same cases to finish it, or add --restart.`);
    state = null;
  }
  state ||= { startedAt: now().toISOString(), ids, spent: 0, stages: {} };
  const save = () => { fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 1)); fs.renameSync(`${statePath}.tmp`, statePath); };
  save();

  const client = makeClient({ key, fetchImpl, pollMs, log });

  // One batch for all the items. Results are saved, so re-running never pays twice.
  async function stage(name, items) {
    const saved = state.stages[name];
    if (saved?.done) return saved.results;
    if (!items.length) return {};
    let entry = saved;
    if (!entry?.batchId) {
      const most = estimate(items);
      if (state.spent + most > budget) {
        throw Object.assign(new Error(`Stopped before "${name}": it could cost up to $${most.toFixed(2)}, and $${state.spent.toFixed(2)} of the $${budget.toFixed(2)} budget is spent. Raise CASES_BUDGET_USD and re-run to carry on.`), { budget: true });
      }
      const cid = (k) => k.replace(/[^a-zA-Z0-9_-]/g, "_");
      const requests = items.map((it) => ({
        custom_id: cid(it.key),
        params: {
          model: it.model,
          max_tokens: it.maxTokens,
          output_config: { effort: it.effort },
          system: [{ type: "text", text: it.system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: it.prompt }],
        },
      }));
      log(`${name}: sending ${items.length} request${items.length === 1 ? "" : "s"} (at most $${most.toFixed(2)})…`);
      const batchId = await client.submit(requests);
      entry = state.stages[name] = { batchId, keys: items.map((it) => it.key), done: false };
      save();
    } else {
      log(`${name}: picking up batch ${entry.batchId}…`);
    }
    const batch = await client.wait(entry.batchId, name);
    const byCid = Object.fromEntries(entry.keys.map((k) => [k.replace(/[^a-zA-Z0-9_-]/g, "_"), k]));
    const results = {};
    let cost = 0;
    for (const row of await client.results(batch)) {
      const k = byCid[row.custom_id] || row.custom_id;
      const msg = row.result?.type === "succeeded" ? row.result.message : null;
      if (!msg) { results[k] = { ok: false, error: row.result?.type || "failed" }; continue; }
      const u = msg.usage || {};
      const r = rate(msg.model || items.find((it) => it.key === k)?.model || WRITER);
      const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
      cost += (inTok * r.in + (u.output_tokens || 0) * r.out) / 1e6;
      const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
      results[k] = msg.stop_reason === "max_tokens" ? { ok: false, error: "ran out of tokens", text } : { ok: true, text };
    }
    Object.assign(entry, { done: true, results, cost });
    state.spent += cost;
    save();
    log(`${name}: done, $${cost.toFixed(2)} (total $${state.spent.toFixed(2)}).`);
    return results;
  }

  // Runs a stage, then once more for anything that failed or couldn't be read, with more room.
  async function stageWithRetry(name, items, read) {
    const first = await stage(name, items);
    const out = {};
    const again = [];
    for (const it of items) {
      try { if (!first[it.key]?.ok) throw new Error(first[it.key]?.error || "no reply"); out[it.key] = read(it.key, first[it.key].text); }
      catch { again.push({ ...it, maxTokens: Math.round(it.maxTokens * 1.5) }); }
    }
    if (again.length) {
      const second = await stage(`${name}-retry`, again);
      for (const it of again) {
        try { if (!second[it.key]?.ok) throw new Error(second[it.key]?.error || "no reply"); out[it.key] = read(it.key, second[it.key].text); }
        catch (e) { out[it.key] = { failed: e.message }; }
      }
    }
    return out;
  }

  const cases = {}; // id -> { c, problems, issues, failed }
  const written = await stageWithRetry("write", ids.map(writeItem), (id, text) => readCase(spec[id], text));
  for (const id of ids) {
    if (written[id]?.failed) cases[id] = { failed: `Couldn't write it: ${written[id].failed}` };
    else cases[id] = { c: written[id], problems: validateCase(written[id]), issues: null };
  }

  let pending = ids.filter((id) => !cases[id].failed);
  for (let r = 1; r <= rounds + 1 && pending.length; r++) {
    const toReview = pending.filter((id) => !cases[id].problems.length);
    const reviews = await stageWithRetry(`review-${r}`, toReview.map((id) => reviewItem(id, cases[id].c)), (_, text) => readReview(text));
    for (const id of toReview) {
      if (reviews[id]?.failed) cases[id].reviewFailed = reviews[id].failed;
      else cases[id].issues = reviews[id].issues;
    }
    pending = pending.filter((id) => cases[id].problems.length || (cases[id].issues || []).some((i) => i.severity !== "note"));
    if (r === rounds + 1 || !pending.length) break;
    const fixes = await stageWithRetry(`fix-${r}`, pending.map((id) => fixItem(id, cases[id].c, cases[id].problems, cases[id].issues || [])), (id, text) => readCase(spec[id], text));
    for (const id of pending) {
      if (fixes[id]?.failed) continue; // keep the last version and its problems
      cases[id].c = fixes[id];
      cases[id].problems = validateCase(fixes[id]);
      cases[id].issues = null;
      cases[id].fixed = (cases[id].fixed || 0) + 1;
    }
  }

  // Ready: valid, checked, and no errors left. Warnings are allowed but listed in the report.
  const ready = [];
  const held = [];
  for (const id of ids) {
    const x = cases[id];
    const errors = (x.issues || []).filter((i) => i.severity === "error");
    const reason = x.failed || (x.problems.length && `Still fails the format check: ${x.problems.join("; ")}`) || (!x.issues && `Couldn't be checked: ${x.reviewFailed || "no review"}`) || (errors.length && `Opus still found ${errors.length} error${errors.length === 1 ? "" : "s"}`);
    if (reason) {
      held.push({ id, reason, issues: x.issues || [] });
      fs.writeFileSync(path.join(draftsDir, "held", `${id}.json`), JSON.stringify({ id, reason, problems: x.problems || [], issues: x.issues || [], case: x.c || null }, null, 2));
    } else {
      ready.push({ id, warnings: x.issues.filter((i) => i.severity === "warning"), fixed: x.fixed || 0 });
      const header = `// Written by scripts/generate-clerking-cases.js on ${now().toISOString().slice(0, 10)}: ${WRITER} wrote it, ${CHECKER} checked it.\n`;
      fs.writeFileSync(path.join(casesDir, `${id}.js`), `${header}module.exports = ${JSON.stringify(x.c, null, 2)};\n`);
      fs.rmSync(path.join(draftsDir, "held", `${id}.json`), { force: true });
    }
  }

  const report = [
    "# Clerking case generation",
    "",
    `Run ${state.startedAt.slice(0, 16).replace("T", " ")} UTC. Writer ${WRITER}, checker ${CHECKER}. Spent **$${state.spent.toFixed(2)}** (budget $${budget.toFixed(2)}).`,
    "",
    `**${ready.length} ready** (saved in clerking/cases/), **${held.length} held** (in clerking/drafts/held/).`,
    "",
    "## Ready",
    "",
    ...(ready.length ? ready.map((r) => `- **${r.id}** (${spec[r.id].diagnosis})${r.fixed ? `, fixed ${r.fixed}×` : ""}${r.warnings.length ? `\n${r.warnings.map((w) => `  - ⚠️ ${w.where}: ${w.problem}`).join("\n")}` : ""}`) : ["None."]),
    "",
    "## Held",
    "",
    ...(held.length ? held.map((h) => `- **${h.id}** (${spec[h.id].diagnosis}): ${h.reason}${h.issues.filter((i) => i.severity === "error").map((i) => `\n  - ❌ ${i.where}: ${i.problem}`).join("")}`) : ["None."]),
    "",
    "## Cost by step",
    "",
    "| Step | Requests | Cost |",
    "|---|---:|---:|",
    ...Object.entries(state.stages).map(([n, s]) => `| ${n} | ${s.keys.length} | $${(s.cost || 0).toFixed(2)} |`),
  ].join("\n");
  fs.writeFileSync(path.join(draftsDir, "report.md"), report);
  state.finished = true;
  save();
  log(`\n${ready.length} ready, ${held.length} held. Spent $${state.spent.toFixed(2)}. Report: ${path.relative(process.cwd(), path.join(draftsDir, "report.md"))}`);
  return { ready, held, spent: state.spent };
}

function readKey(env = process.env) {
  if (env.ANTHROPIC_API_KEY) return env.ANTHROPIC_API_KEY.trim();
  if (env.ANTHROPIC_API_KEY_FILE) return fs.readFileSync(env.ANTHROPIC_API_KEY_FILE, "utf8").trim();
  return null;
}

async function main() {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
  const args = process.argv.slice(2);
  const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const result = await run({
    only: val("--only") ? val("--only").split(",").map((s) => s.trim()).filter(Boolean) : null,
    rounds: val("--rounds") !== undefined ? Number(val("--rounds")) : 2,
    budget: val("--budget") !== undefined ? Number(val("--budget")) : Number(process.env.CASES_BUDGET_USD || 20),
    dryRun: args.includes("--dry-run"),
    restart: args.includes("--restart"),
    key: args.includes("--dry-run") ? null : readKey(),
  });
  if (!result.dryRun) {
    // The server loads every case at start-up; make sure it still does.
    const check = require("child_process").spawnSync(process.execPath, ["-e", `require(${JSON.stringify(ROOT)}); console.log("ok")`], { encoding: "utf8" });
    if (check.status !== 0) { console.error(`The case library no longer loads:\n${check.stderr}`); process.exit(1); }
    console.log("Case library loads: ok. Run npm test before pushing.");
  }
}

if (require.main === module) main().catch((e) => { console.error(`\n${e.message}`); process.exit(e.budget ? 2 : 1); });
module.exports = { run, makeClient, readCase, readReview, parseJson, writerSystem, writePrompt, fixPrompt, reviewPrompt, readKey, RATES };
