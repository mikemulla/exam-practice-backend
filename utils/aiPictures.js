// Dr. Bo's teaching pictures: Claude writes a drawing brief, OpenAI draws it, Claude checks the
// picture against the brief, and a picture that fails the check is redrawn once with the
// mistakes listed. Tested in December 2026: the checker caught all 3 wrong pictures out of 8.
//
// Render environment:
//   ANTHROPIC_API_KEY   brief + check (required)
//   OPENAI_API_KEY      drawing (required; already set for the help chat)
//   PICTURE_MODEL       default gpt-image-2.5-flare
//   PICTURE_QUALITY     default medium (as good as high for these flat diagrams, 1/3 of the cost)
//   PICTURE_BRIEF_MODEL default claude-sonnet-5-5
//   PICTURES_OFF=1      turns the feature off

const PICTURE_NEW_CREDITS = 25;
const PICTURE_SAVED_CREDITS = 5;
const SIZE = "1024x1536";

// US dollars per 1M tokens, for the cost shown in admin.
const PRICE = { claudeIn: 3, claudeOut: 15, imgTextIn: 5, imgImageIn: 8, imgOut: 30 };

function problem(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function picturesEnabled(env = process.env) {
  return env.PICTURES_OFF !== "1" && Boolean(String(env.ANTHROPIC_API_KEY || "").trim()) && Boolean(String(env.OPENAI_API_KEY || "").trim());
}

const BRIEF_SYSTEM = `You design one teaching picture for Bambo, an exam-practice site for Nigerian medical and health students.
The student is stuck on the material below: a quick review, or a test question they got wrong with its explanation. The picture must make the core idea click at a glance on a phone.

Rules:
- One portrait infographic. Pick the layout that teaches best: side-by-side comparison panels, a labelled cross-section, or a top-to-bottom flow.
- Show the 2 to 4 ideas that matter most for exams. Leave the rest out.
- Accuracy first: anatomy, arrows, colours and relationships must be correct. Say exactly where each structure sits relative to the others, and where every arrow starts and ends.
- Only show mechanisms and relationships the material states or that are standard textbook fact. Never invent one; for example, do not draw overproduction as a blockage.
- Text on the picture: a title plus at most 22 short labels, each at most 6 words. British spelling. No sentence longer than 8 words.
- Style: clean flat textbook illustration, white background, large bold sans-serif text, consistent colour coding, generous spacing. No photos, no realistic faces, no logos, no brand names, no watermark, no signature.
- Groin, pelvis, perineum, breast and genital topics: the image model refuses anything that could look like nudity. Draw a schematic of the structures only (for example the abdominal wall seen from inside, or simple coloured shapes and tubes), never a body surface, skin, external genitals or nipples. Name such parts only in a label, never draw them, and say so in the prompt.
- If the student added a request, draw what they asked as long as it is about this material or another medical or health-science topic. If it is about anything else, or asks for a real person, a patient photo, or anything harmful, reply {"refuse": "one short, kind sentence telling the student what Dr. Bo can draw instead"} and nothing else.

Otherwise reply with JSON only, no code fences:
{"title": "...", "layout": "one sentence", "prompt": "a detailed drawing instruction for an image model, 120-250 words, that names every structure, its position, colours and every arrow", "labels": ["every piece of text that must appear on the picture, title first, spelled exactly"]}`;

const CHECK_SYSTEM = `You check teaching pictures for Bambo, an exam-practice site for Nigerian medical and health students, before a student sees them.
You get: the material the picture is meant to explain, the drawing brief the picture model was given, and the picture.
Look hard at the picture itself. Picture models often get these wrong while the text looks perfect:
- positions and relations (medial/lateral, above/below, inside/outside, left/right),
- where an arrow starts and ends, and what a label line actually points at,
- a structure drawn on the wrong side of another,
- a process step shown in the wrong place or order,
- spelling, missing labels, extra words.
Judge each against the material and the brief. Ignore style, colour choices and simplification that does not change a fact.
A picture fails if a student could learn something wrong from it.

Reply with JSON only:
{"verdict": "pass" or "fail", "problems": ["each specific mistake, one short sentence each; empty if pass"], "minor": ["small issues that would not mislead; may be empty"]}`;

function parseJson(text) {
  const s = String(text || "");
  return JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1));
}

async function claude({ system, content, maxTokens, env, fetchImpl }) {
  const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": String(env.ANTHROPIC_API_KEY).trim(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: env.PICTURE_BRIEF_MODEL || "claude-sonnet-5-5", max_tokens: maxTokens, system, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(120000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Claude ${res.status}: ${body?.error?.message || "request failed"}`);
  const u = body.usage || {};
  const cost = ((u.input_tokens || 0) * PRICE.claudeIn + (u.output_tokens || 0) * PRICE.claudeOut) / 1e6;
  const text = (body.content || []).map((c) => c.text || "").join("");
  return { text, cost, stop: body.stop_reason };
}

function materialText({ title, text, request }) {
  return `Material: ${title}\n\n${text}${request ? `\n\nThe student asked Dr. Bo: "${request}"` : ""}`;
}

async function writeBrief(material, { env = process.env, fetchImpl = fetch } = {}) {
  const out = await claude({ system: BRIEF_SYSTEM, content: materialText(material), maxTokens: 3000, env, fetchImpl });
  let brief;
  try { brief = parseJson(out.text); } catch { throw Object.assign(new Error(`Brief was not valid JSON (${out.stop || "?"})`), { cost: out.cost }); }
  if (brief.refuse) return { refuse: String(brief.refuse).slice(0, 300), cost: out.cost };
  if (typeof brief.prompt !== "string" || !Array.isArray(brief.labels) || !brief.labels.length) {
    throw Object.assign(new Error("Brief is missing prompt or labels"), { cost: out.cost });
  }
  brief.labels = brief.labels.map((l) => String(l)).slice(0, 30);
  return { brief, cost: out.cost };
}

function drawingPrompt(brief, fixes = []) {
  return `${brief.prompt}

Text rules: the only text on the picture is the following, each spelled exactly as written, in large readable letters:
${brief.labels.map((l) => `"${l}"`).join("\n")}
Do not add any other words, letters, numbers, captions, logos or watermarks.${fixes.length ? `

A checker found these mistakes in the last attempt. Do not repeat them:
${fixes.map((f) => `- ${f}`).join("\n")}` : ""}`;
}

async function draw(prompt, { env = process.env, fetchImpl = fetch } = {}) {
  const base = { model: env.PICTURE_MODEL || "gpt-image-2.5-flare", prompt, size: SIZE, quality: env.PICTURE_QUALITY || "medium", n: 1 };
  // webp keeps each picture to roughly 150-250 KB, which matters on the free database plan.
  const attempts = [{ ...base, moderation: "low", output_format: "webp", output_compression: 75 }, base];
  for (let i = 0; i < attempts.length; i++) {
    const res = await fetchImpl("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { authorization: `Bearer ${String(env.OPENAI_API_KEY).trim()}`, "content-type": "application/json" },
      body: JSON.stringify(attempts[i]),
      signal: AbortSignal.timeout(240000),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      const b64 = body?.data?.[0]?.b64_json;
      if (!b64) throw new Error("No picture in the reply");
      const u = body.usage || {};
      const d = u.input_tokens_details || {};
      const cost = ((d.text_tokens ?? u.input_tokens ?? 0) * PRICE.imgTextIn + (d.image_tokens ?? 0) * PRICE.imgImageIn + (u.output_tokens || 0) * PRICE.imgOut) / 1e6;
      const format = attempts[i].output_format || "png";
      return { b64, contentType: `image/${format}`, cost };
    }
    const msg = body?.error?.message || "request failed";
    if (/safety|rejected/i.test(msg)) throw Object.assign(new Error(msg), { blocked: true });
    // The model may not take the webp/moderation settings: try once more without them.
    if (i === 0 && res.status === 400 && /output_format|output_compression|moderation|unknown parameter|unsupported/i.test(msg)) continue;
    throw new Error(`OpenAI ${res.status}: ${msg}`);
  }
  throw new Error("OpenAI: no picture");
}

async function checkPicture(material, brief, picture, { env = process.env, fetchImpl = fetch } = {}) {
  const out = await claude({
    system: CHECK_SYSTEM,
    maxTokens: 4000,
    env,
    fetchImpl,
    content: [
      { type: "text", text: `${materialText(material)}\n\nDrawing brief:\n${brief.prompt}\n\nLabels it was told to use:\n${brief.labels.join("\n")}\n\nThe picture:` },
      { type: "image", source: { type: "base64", media_type: picture.contentType, data: picture.b64 } },
    ],
  });
  let result;
  try { result = parseJson(out.text); } catch { throw Object.assign(new Error(`Check was not valid JSON (${out.stop || "?"})`), { cost: out.cost }); }
  return {
    verdict: result.verdict === "pass" ? "pass" : "fail",
    problems: (result.problems || []).map(String).slice(0, 10),
    minor: (result.minor || []).map(String).slice(0, 10),
    cost: out.cost,
  };
}

// The whole job. Never throws: returns { ok, ...picture } or { ok: false, reason, message }.
// `tally.cost` adds up what was spent even when something fails halfway.
async function makePicture(material, { env = process.env, fetchImpl = fetch, onStage = async () => {}, tally = { cost: 0 } } = {}) {
  const deps = { env, fetchImpl };
  try {
    await onStage("planning");
    const b = await writeBrief(material, deps);
    tally.cost += b.cost;
    if (b.refuse) return { ok: false, reason: "refused", message: b.refuse };
    let fixes = [];
    let lastCheck = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      await onStage(attempt === 1 ? "drawing" : "redrawing");
      const picture = await draw(drawingPrompt(b.brief, fixes), deps);
      tally.cost += picture.cost;
      await onStage("checking");
      const check = await checkPicture(material, b.brief, picture, deps);
      tally.cost += check.cost;
      lastCheck = check;
      if (check.verdict === "pass") {
        return { ok: true, b64: picture.b64, contentType: picture.contentType, brief: b.brief, check, attempts: attempt };
      }
      fixes = check.problems;
    }
    return {
      ok: false, reason: "inaccurate", check: lastCheck, brief: b.brief,
      message: "Dr. Bo couldn't draw this one accurately enough, so he didn't show it. Your credits are back.",
    };
  } catch (error) {
    if (error.cost) tally.cost += error.cost;
    if (error.blocked) {
      return { ok: false, reason: "blocked", message: "This topic can't be drawn by Dr. Bo's picture tool. Your credits are back." };
    }
    return { ok: false, reason: "error", message: "Dr. Bo couldn't finish the picture. Your credits are back; please try again later.", error: error.message };
  }
}

module.exports = {
  PICTURE_NEW_CREDITS, PICTURE_SAVED_CREDITS, picturesEnabled, makePicture, writeBrief, draw, checkPicture, drawingPrompt, problem,
};
