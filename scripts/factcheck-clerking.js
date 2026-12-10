#!/usr/bin/env node
// AI fact-check for clerking cases: flags medical errors and places where the case
// contradicts itself (history vs examination vs results vs answer vs checklist).
//
//   node scripts/factcheck-clerking.js            # every case
//   node scripts/factcheck-clerking.js med-02     # one case
//
// Uses GEMINI_API_KEY (free tier) by default. If ANTHROPIC_API_KEY is set, uses Claude instead
// (FACTCHECK_PROVIDER=gemini|claude forces one). Writes clerking/factcheck-report.md.
const fs = require("fs");
const path = require("path");

const INSTRUCTIONS = [
  "You are a senior Nigerian physician and medical examiner checking a simulated clerking case written for medical students.",
  "Read the whole case and list real problems only. Check:",
  "1. Medical accuracy: wrong facts, doses, drug choices, normal ranges or units; outdated management.",
  "2. Internal consistency: history, examination, investigation results, diagnosis, differentials and teaching must agree (e.g. a sign in the examination that the diagnosis can't explain, a result that contradicts the history, a vital sign that doesn't fit the story).",
  "3. Plausibility: numbers and findings a real patient with this condition in Nigeria could have.",
  "4. Checklist: every item must be something a student could earn from this case (the fact or finding exists), and the points must be sensible.",
  "5. Nigerian context: drugs, tests and costs realistic for a Nigerian teaching hospital.",
  "Don't flag style or wording unless it's medically misleading. If the case is sound, return no issues.",
  "Severity: \"error\" = wrong or contradictory, must fix; \"warning\" = questionable, a doctor should look; \"note\" = small improvement.",
  "Reply only with JSON: {\"verdict\": \"ok\" | \"fix\", \"issues\": [{\"severity\": \"error\" | \"warning\" | \"note\", \"where\": the part of the case, \"problem\": what is wrong, \"fix\": the suggested correction}]}",
].join("\n");

function caseForReview(c) {
  const { id, title, posting, levels, patient, speaker, history, examination, investigations, answer, checklist, viva, teaching } = c;
  return { id, title, posting, levels, patient, speaker: { role: speaker.role, manner: speaker.manner }, history, examination, investigations, answer: { ...answer, hiddenWords: undefined }, checklist, viva, teaching };
}

function parseReview(text) {
  const raw = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
  const severities = ["error", "warning", "note"];
  const issues = (Array.isArray(raw.issues) ? raw.issues : [])
    .filter((i) => i && typeof i.problem === "string")
    .map((i) => ({ severity: severities.includes(i.severity) ? i.severity : "warning", where: String(i.where || "case"), problem: i.problem, fix: String(i.fix || "") }))
    .sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity));
  return { verdict: issues.some((i) => i.severity === "error") ? "fix" : "ok", issues };
}

function pickProvider(env = process.env) {
  if (env.FACTCHECK_PROVIDER === "claude" || (!env.FACTCHECK_PROVIDER && env.ANTHROPIC_API_KEY)) {
    if (!env.ANTHROPIC_API_KEY) throw new Error("FACTCHECK_PROVIDER=claude needs ANTHROPIC_API_KEY in .env");
    return { name: "claude", model: env.FACTCHECK_CLAUDE_MODEL || "claude-sonnet-5-5" };
  }
  if (!env.GEMINI_API_KEY) throw new Error("Set GEMINI_API_KEY (or ANTHROPIC_API_KEY) in exam-practice-backend/.env");
  return { name: "gemini", model: env.FACTCHECK_GEMINI_MODEL || env.GEMINI_TUTOR_MODEL || "gemini-3.1-flash-lite" };
}

async function factCheckCase(c, { provider = pickProvider(), fetchImpl = fetch, env = process.env } = {}) {
  const body = JSON.stringify(caseForReview(c));
  let text;
  if (provider.name === "claude") {
    const r = await fetchImpl("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: provider.model, max_tokens: 4000, system: INSTRUCTIONS, messages: [{ role: "user", content: body }] }),
    });
    if (!r.ok) throw new Error(`Claude API ${r.status}`);
    const j = await r.json();
    text = (j.content || []).filter((p) => p.type === "text").map((p) => p.text).join("");
  } else {
    const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${provider.model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
        contents: [{ role: "user", parts: [{ text: body }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 4000, responseMimeType: "application/json" },
      }),
    });
    if (!r.ok) throw new Error(`Gemini API ${r.status}`);
    const j = await r.json();
    text = (j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
  }
  return parseReview(text);
}

function report(results, provider, when = new Date()) {
  const icon = { error: "❌", warning: "⚠️", note: "💡" };
  const lines = [`# Clerking cases: AI fact-check`, ``, `Checked ${when.toISOString().slice(0, 16).replace("T", " ")} UTC with ${provider.name} (${provider.model}). An AI check is a second pair of eyes, not a sign-off.`, ``];
  for (const r of results) {
    const errors = r.issues?.filter((i) => i.severity === "error").length || 0;
    lines.push(`## ${r.id}: ${r.title}`, "");
    if (r.failed) { lines.push(`Couldn't check: ${r.failed}`, ""); continue; }
    lines.push(r.issues.length ? `${errors ? `**${errors} to fix.** ` : ""}${r.issues.length} issue${r.issues.length === 1 ? "" : "s"}.` : "No problems found.", "");
    for (const i of r.issues) lines.push(`- ${icon[i.severity]} **${i.where}**: ${i.problem}${i.fix ? `\n  - Fix: ${i.fix}` : ""}`);
    lines.push("");
  }
  return lines.join("\n");
}

async function main() {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
  const { CASES } = require("../clerking");
  const only = process.argv[2];
  const list = only ? CASES.filter((c) => c.id === only) : CASES;
  if (!list.length) throw new Error(`No case "${only}". Cases: ${CASES.map((c) => c.id).join(", ")}`);
  const provider = pickProvider();
  const results = [];
  for (const c of list) {
    process.stdout.write(`Checking ${c.id}… `);
    try {
      const r = await factCheckCase(c, { provider });
      results.push({ id: c.id, title: c.title, ...r });
      console.log(r.issues.length ? `${r.issues.filter((i) => i.severity === "error").length} errors, ${r.issues.length} issues` : "ok");
    } catch (error) {
      results.push({ id: c.id, title: c.title, failed: error.message });
      console.log(`failed (${error.message})`);
    }
  }
  const out = path.join(__dirname, "..", "clerking", "factcheck-report.md");
  fs.writeFileSync(out, report(results, provider));
  console.log(`\nReport: ${path.relative(process.cwd(), out)}`);
  if (results.some((r) => r.verdict === "fix")) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { INSTRUCTIONS, caseForReview, parseReview, pickProvider, factCheckCase, report };
