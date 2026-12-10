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

// The student's one reply to the viva question. A short answer in the consultant's voice; it doesn't change the score.
function vivaInstructions(c, consultant) {
  return [
    `You are ${consultant.name} ("${consultant.nickname}"), ${consultant.title}, at the end of a long-case viva.`,
    `Your style: ${consultant.style.join(" ")}`,
    "Rules you always follow:",
    ...SHARED_RULES.map((r, i) => `${i + 1}. ${r}`),
    `The case: ${c.patient.name}, ${c.patient.age}, ${c.patient.sex}. Diagnosis: ${c.answer.diagnosis}. Key teaching: ${c.teaching}`,
    "You asked one viva question and the student has answered. Reply to them in your own voice in at most 70 words: say whether they're right, give the correct answer briefly, and finish with one teaching point.",
    "grade: \"correct\", \"partly\" or \"wrong\". Judge it the same way whatever your personality.",
    "Reply as JSON: {\"reply\": text, \"grade\": \"correct\" | \"partly\" | \"wrong\"}.",
  ].join("\n");
}

async function replyToViva({ c, consultantId, question, answer, fetchImpl = fetch }) {
  const consultant = CONSULTANTS[consultantId];
  if (!consultant) throw problem(409, "This case wasn't marked by a consultant.");
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw problem(503, "The viva isn't available yet.");
  const model = process.env.GEMINI_MARKING_MODEL || process.env.GEMINI_CLERKING_MODEL || process.env.GEMINI_TUTOR_MODEL || "gemini-3.1-flash-lite";
  if (!/^[a-zA-Z0-9._-]+$/.test(model)) throw problem(503, "The viva is temporarily unavailable.");
  let response;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: vivaInstructions(c, consultant) }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify({ question, answer }) }] }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 500,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: { reply: { type: "STRING" }, grade: { type: "STRING", enum: ["correct", "partly", "wrong"] } },
            required: ["reply", "grade"],
          },
        },
      }),
    });
  } catch {
    throw problem(503, "The consultant took too long. Please try again.");
  }
  if (response.status === 429) throw problem(429, "The consultant is busy right now. Please try again in a minute.");
  if (!response.ok) throw problem(503, "The viva is temporarily unavailable. Please try again later.");
  try {
    const payload = await response.json();
    const candidate = payload.candidates?.[0];
    if (candidate?.finishReason !== "STOP") throw new Error("incomplete");
    const raw = JSON.parse(candidate.content.parts.filter((p) => !p.thought).map((p) => p.text || "").join(""));
    const reply = typeof raw.reply === "string" ? raw.reply.trim().slice(0, 700) : "";
    if (!reply) throw new Error("empty");
    return { reply, grade: ["correct", "partly", "wrong"].includes(raw.grade) ? raw.grade : "partly" };
  } catch (error) {
    if (error.status) throw error;
    throw problem(502, "The consultant couldn't reply. Please try again.");
  }
}

module.exports = { markerInstructions, markingContext, scoreMarking, markPresentation, vivaInstructions, replyToViva };
