// The consultant hears the presentation and marks it against the case checklist.
// The AI suggests marks per item; the server clamps them and adds up the total, so the
// score can't exceed the checklist and the personality never changes the marks.
const { CONSULTANTS, SHARED_RULES } = require("./consultants");
const { SECTIONS, SYSTEM_LABELS } = require("./format");

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function markerInstructions(c, consultant) {
  return [
    `You are ${consultant.name} ("${consultant.nickname}"), ${consultant.title} in a Nigerian teaching hospital, marking a medical student's clerking and long-case presentation.`,
    `Who you are: ${consultant.bio}`,
    `Your style: ${consultant.style.join(" ")}`,
    `Things you might say: ${consultant.catchphrases.map((p) => `"${p}"`).join(" ")}`,
    "Rules you always follow:",
    ...SHARED_RULES.map((r, i) => `${i + 1}. ${r}`),
    "How to mark each checklist item (whole numbers from 0 to its points, partial credit allowed):",
    "- History items: earned only if the student's own questions covered it. What the patient said without being asked doesn't count.",
    "- Examination items: earned only if the student examined that part AND reported the finding in the presentation.",
    "- Summary, differentials, investigations and management: judge the presentation. Tests the student requested during the clerking also count for investigations.",
    "- Mark the same way whatever your personality. Be fair; don't give marks for vague answers.",
    `Then write your feedback in your own voice (at most 170 words), speaking to the student. End with the key teaching point: ${c.teaching}`,
    "List up to 5 of the most important things they missed, as short phrases. Ask one viva question, in your voice.",
    "Reply as JSON: {\"items\": [{\"id\": checklist id, \"awarded\": number}], \"feedback\": text, \"missed\": [phrases], \"viva\": one question}.",
  ].join("\n");
}

function markingContext(c, session, presentation) {
  return {
    case: {
      patient: `${c.patient.name}, ${c.patient.age}, ${c.patient.sex}`,
      correctDiagnosis: c.answer.diagnosis,
      expectedDifferentials: c.answer.differentials,
      expectedManagement: c.answer.management,
    },
    checklist: c.checklist.map(({ id, section, item, points }) => ({ id, section, item, points })),
    studentQuestions: session.turns.filter((t) => t.role === "student").map((t) => t.text),
    examined: (session.examined || []).map((k) => ({ part: SYSTEM_LABELS[k], findingsShown: c.examination[k] })),
    testsRequested: session.requested || [],
    presentation,
  };
}

// Server-side scoring: unknown ids ignored, marks clamped, sections and total added up here.
function scoreMarking(c, raw) {
  const given = new Map();
  for (const it of Array.isArray(raw?.items) ? raw.items : []) {
    if (typeof it?.id === "string" && Number.isFinite(Number(it.awarded))) given.set(it.id, Number(it.awarded));
  }
  const items = c.checklist.map((i) => ({
    id: i.id, section: i.section, item: i.item, points: i.points,
    awarded: Math.max(0, Math.min(i.points, Math.round(given.get(i.id) ?? 0))),
  }));
  const sections = Object.entries(SECTIONS).map(([key, outOf]) => ({
    key, outOf, score: items.filter((i) => i.section === key).reduce((s, i) => s + i.awarded, 0),
  }));
  const total = sections.reduce((s, x) => s + x.score, 0);
  const clip = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : "");
  return {
    items, sections, total,
    feedback: clip(raw?.feedback, 1600) || "Marked.",
    missed: (Array.isArray(raw?.missed) ? raw.missed : []).map((m) => clip(m, 160)).filter(Boolean).slice(0, 5),
    viva: clip(raw?.viva, 300) || c.viva[0],
  };
}

async function markPresentation({ c, session, consultantId, presentation, fetchImpl = fetch }) {
  const consultant = CONSULTANTS[consultantId];
  if (!consultant) throw problem(400, "Choose a consultant.");
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw problem(503, "Marking isn't available yet.");
  const model = process.env.GEMINI_MARKING_MODEL || process.env.GEMINI_CLERKING_MODEL || process.env.GEMINI_TUTOR_MODEL || "gemini-3.1-flash-lite";
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) throw problem(503, "Marking is temporarily unavailable.");
  let response;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: AbortSignal.timeout(40000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: markerInstructions(c, consultant) }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(markingContext(c, session, presentation)) }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 2500,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              items: { type: "ARRAY", items: { type: "OBJECT", properties: { id: { type: "STRING" }, awarded: { type: "INTEGER" } }, required: ["id", "awarded"] } },
              feedback: { type: "STRING" },
              missed: { type: "ARRAY", items: { type: "STRING" } },
              viva: { type: "STRING" },
            },
            required: ["items", "feedback", "missed", "viva"],
          },
        },
      }),
    });
  } catch {
    throw problem(503, "The consultant took too long. Your presentation is saved; please try again.");
  }
  if (response.status === 429) throw problem(429, "The consultant is busy right now. Please try again in a minute.");
  if (!response.ok) throw problem(503, "Marking is temporarily unavailable. Please try again later.");
  try {
    const payload = await response.json();
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason !== "STOP") throw new Error("incomplete");
    const text = candidate.content.parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
    return scoreMarking(c, JSON.parse(text));
  } catch (error) {
    if (error.status) throw error;
    throw problem(502, "The consultant couldn't finish marking. Please try again.");
  }
}

// The viva after marking: a short ward-round conversation. Each time the student replies, the
// consultant reacts, teaches one point and asks the next question; the student may also ask
// questions. It never changes the score.
const VIVA_GRADES = ["correct", "partly", "wrong", "question"];

function vivaInstructions(c, consultant) {
  return [
    `You are ${consultant.name} ("${consultant.nickname}"), ${consultant.title} in a Nigerian teaching hospital. You have just marked a medical student's long-case presentation and are now giving them a short viva at the bedside.`,
    `Your style: ${consultant.style.join(" ")}`,
    `Things you might say: ${consultant.catchphrases.map((p) => `"${p}"`).join(" ")}`,
    "Rules you always follow:",
    ...SHARED_RULES.map((r, i) => `${i + 1}. ${r}`),
    `The case: ${c.patient.name}, ${c.patient.age}, ${c.patient.sex}. Diagnosis: ${c.answer.diagnosis}.`,
    `Differentials: ${c.answer.differentials.join("; ")}. Management: ${c.answer.management.join("; ")}.`,
    `Key teaching: ${c.teaching}`,
    `Viva questions you can draw on: ${c.viva.map((q) => `"${q}"`).join(" ")}`,
    "How the viva works:",
    "- You get the conversation so far, what the student just said, and whether this is your final turn.",
    "- Reply in your own voice in at most 80 words. Stay fully in character on every turn, exactly as in your marking feedback. Don't get softer as the viva goes on.",
    ...(consultant.strict ? [
      "- You are strict and harsh. Praise is rare and short even when they're right (\"Hmm. Correct. Next.\"). Press vague or half answers: \"Define it.\" \"Why?\" \"Be specific.\" If they ask you a question, answer it, but in character.",
    ] : []),
    `- If what they say is strange, absurd or dangerous for this patient, react with shock first, in your own voice, for example: ${(consultant.shocked || []).map((p) => `"${p}"`).join(" ")} Then say plainly why it's wrong or would harm the patient, give the right answer, and grade it "wrong". Be shocked at the answer, never insult the student as a person.`,
    "- If they answered your question: grade it \"correct\", \"partly\" or \"wrong\", judged the same way whatever your personality. If they weren't fully right, give the right answer briefly. Add one teaching point.",
    "- If they asked you something instead: grade \"question\" and answer it plainly and correctly, at the level of a final-year medical student.",
    "- Then, unless it's your final turn, ask exactly one new question about this patient in \"ask\": a step harder, like a real viva. Use the viva questions above or what they missed. Never repeat a question already asked.",
    `- On your final turn, leave "ask" empty and close the viva in your voice with one thing for them to read up on, the way you usually end: "${consultant.closing}"`,
    "- Stay on this patient and medicine. If they go off topic, bring them back to the case.",
    "- This conversation never changes their score.",
    "Reply as JSON: {\"reply\": text, \"grade\": \"correct\" | \"partly\" | \"wrong\" | \"question\", \"ask\": next question or \"\"}.",
  ].join("\n");
}

// The next question if the AI leaves "ask" empty: the first case viva question not asked yet.
function nextBankQuestion(c, turns) {
  const asked = new Set(turns.map((t) => (t.ask || "").trim().toLowerCase()).filter(Boolean));
  return c.viva.find((q) => !asked.has(q.trim().toLowerCase())) || "";
}

// One consultant turn. turns: the conversation so far, starting with the opening question
// ({ role: "consultant", ask }), then student and consultant turns.
async function vivaTurn({ c, consultantId, turns, message, final, missed = [], presentation = null, fetchImpl = fetch }) {
  const consultant = CONSULTANTS[consultantId];
  if (!consultant) throw problem(409, "This case wasn't marked by a consultant.");
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw problem(503, "The viva isn't available yet.");
  const model = process.env.GEMINI_MARKING_MODEL || process.env.GEMINI_CLERKING_MODEL || process.env.GEMINI_TUTOR_MODEL || "gemini-3.1-flash-lite";
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) throw problem(503, "The viva is temporarily unavailable.");
  const context = {
    studentPresentation: presentation ? { summary: presentation.summary, differentials: presentation.differentials } : null,
    whatTheyMissed: missed,
    conversation: turns.map((t) => (t.role === "student"
      ? { from: "student", text: t.text }
      : { from: "you", text: [t.text, t.ask].filter(Boolean).join(" ") })),
    studentSays: message,
    final,
  };
  let response;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: vivaInstructions(c, consultant) }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(context) }] }],
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 600,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              reply: { type: "STRING" },
              grade: { type: "STRING", enum: VIVA_GRADES },
              ask: { type: "STRING" },
            },
            required: ["reply", "grade", "ask"],
          },
        },
      }),
    });
  } catch {
    throw problem(503, "The consultant took too long. Please try again.");
  }
  if (response.status === 429) throw problem(429, "The consultant is busy right now. Please try again in a minute.");
  if (!response.ok) throw problem(503, "The viva is temporarily unavailable. Please try again later.");
  let raw;
  try {
    const payload = await response.json();
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason !== "STOP") throw new Error("incomplete");
    raw = JSON.parse(candidate.content.parts.filter((p) => !p.thought).map((p) => p.text || "").join(""));
  } catch {
    throw problem(502, "The consultant couldn't reply. Please try again.");
  }
  return cleanVivaTurn(c, turns, raw, final);
}

// Server-side checks on the consultant's turn: lengths, a known grade, no new question on the
// final turn, and a question from the case if the AI forgot to ask one.
function cleanVivaTurn(c, turns, raw, final) {
  const reply = typeof raw?.reply === "string" ? raw.reply.trim().slice(0, 700) : "";
  if (!reply) throw problem(502, "The consultant couldn't reply. Please try again.");
  const grade = VIVA_GRADES.includes(raw?.grade) ? raw.grade : "partly";
  let ask = final ? "" : (typeof raw?.ask === "string" ? raw.ask.trim().slice(0, 300) : "");
  if (!final && !ask) ask = nextBankQuestion(c, turns);
  return { reply, grade, ask };
}

module.exports = { markerInstructions, markingContext, scoreMarking, markPresentation, vivaInstructions, vivaTurn, cleanVivaTurn, VIVA_GRADES };
