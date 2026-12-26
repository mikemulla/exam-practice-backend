const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { createFlashcardRouter } = require("../routes/flashcardRoutes");
const F = require("../utils/flashcards");
process.env.JWT_SECRET = "flashcard-test-secret";

const id = (n) => String(n).padStart(24, "0");
const UID = id(1), OTHER = id(2), SESSION = id(9);
const Q = {
  _id: id(50), subjectId: id(60), topicId: id(70),
  questionText: "What is the commonest cause of vulval itching in women of reproductive age?",
  options: ["Oestrogen deficiency", "Candidiasis", "Contact dermatitis", "Bacterial vaginosis", "Trichomoniasis"],
  correctAnswer: "Candidiasis",
  explanation: "In women of reproductive age, vulval itching is most often due to candidal (yeast) infection. Pregnancy, diabetes, antibiotic use and a warm, moist environment favour it. Oestrogen deficiency affects postmenopausal women. Bacterial vaginosis usually causes an offensive discharge with little itching. Trichomoniasis is less common and typically presents with a frothy discharge.",
};
const PEEL = { title: "What usually causes vulval itching?", text: "In women of reproductive age it is usually [[candidiasis]]. It is more likely with [[pregnancy]], [[diabetes]] and [[antibiotic use]]." };
const TRAP = { clues: [
  { text: "Frothy discharge", belongsTo: "picked" }, { text: "Favoured by pregnancy", belongsTo: "correct" },
  { text: "Less common of the two", belongsTo: "picked" }, { text: "A warm, moist environment favours it", belongsTo: "correct" },
], tip: "Itching in a woman of reproductive age: think yeast infection. Frothy discharge is the other one." };

// Small stand-ins for the database.
const val = (doc, path) => path.split(".").reduce((v, k) => (Array.isArray(v) ? v.map((x) => x?.[k]) : v?.[k]), doc);
const num = (v) => (v instanceof Date ? v.getTime() : v);
function match(doc, q) {
  return Object.entries(q).every(([k, want]) => {
    if (k === "$or") return want.some((w) => match(doc, w));
    const have = val(doc, k);
    if (want && typeof want === "object" && !(want instanceof Date)) {
      return Object.entries(want).every(([op, w]) => op === "$in" ? w.map(String).includes(String(have)) : op === "$lte" ? num(have) <= num(w) : op === "$lt" ? num(have ?? null) < num(w) : assert.fail(op));
    }
    if (Array.isArray(have)) return have.map(String).includes(String(want));
    return want === null ? have == null : String(num(have)) === String(num(want));
  });
}
function model(rows = [], key = null) {
  const chain = (get) => {
    const c = { sort: (s) => { const [[k, d]] = Object.entries(s); const g = get; get = () => { const v = g(); return Array.isArray(v) ? v.sort((a, b) => (num(a[k]) - num(b[k])) * d) : v; }; return c; },
      select: () => c, limit: (n) => { const g = get; get = () => g().slice(0, n); return c; }, lean: async () => structuredClone(get()) };
    return c;
  };
  const apply = (doc, u) => { Object.assign(doc, u.$set || {}); for (const [k, v] of Object.entries(u.$inc || {})) doc[k] = (doc[k] || 0) + v; };
  return {
    rows,
    find: (q) => chain(() => rows.filter((r) => match(r, q))),
    findOne: (q) => chain(() => rows.find((r) => match(r, q)) || null),
    findById: (i) => chain(() => rows.find((r) => String(r._id) === String(i)) || null),
    countDocuments: async (q) => rows.filter((r) => match(r, q)).length,
    create: async (d) => { if (key && rows.some((r) => key.every((k) => String(r[k]) === String(d[k])))) throw Object.assign(new Error("dup"), { code: 11000 }); rows.push({ step: 0, reviews: 0, ...d }); },
    updateOne: async (q, u) => { const d = rows.find((r) => match(r, q)); if (d) apply(d, u); },
    deleteMany: async (q) => { for (let i = rows.length - 1; i >= 0; i -= 1) if (match(rows[i], q)) rows.splice(i, 1); },
    findOneAndUpdate: async (q, u) => {
      let d = rows.find((r) => match(r, q));
      if (!d) {
        if (rows.some((r) => r._id === q._id)) throw Object.assign(new Error("dup"), { code: 11000 });
        d = { _id: q._id, status: q.status, ...u.$setOnInsert }; rows.push(d);
      }
      apply(d, u); return structuredClone(d);
    },
  };
}
async function site(t, { session, results = [], questions = [Q], write, reserve } = {}) {
  let at = new Date("2026-12-26T12:00:00Z");
  const calls = [];
  const db = {
    Flashcard: model([], ["userId", "questionId"]), FlashcardContent: model(), Question: model(structuredClone(questions)),
    Subject: model([{ _id: id(60), name: "PQ - OBGYN" }]), Topic: model([{ _id: id(70), name: "MB 2018 - 2" }]),
    TestSession: model(session ? [session] : []), TestResult: model(results),
  };
  const router = createFlashcardRouter({ ...db, now: () => at, ...(reserve ? { reserve } : {}),
    write: async (a) => { calls.push(a.pick || "peel"); return write ? write(a) : a.pick ? F.checkTrap(TRAP, a.question, a.pick) : F.checkPeel(PEEL, a.question); } });
  const app = express(); app.use(express.json()); app.use("/f", router);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const call = async (method, path = "", body, user = UID) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/f${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ userId: user, role: "user" }, process.env.JWT_SECRET)}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const out = { status: r.status, body: await r.json() };
    await router.settled();
    return out;
  };
  return { call, db, calls, days: (n) => { at = new Date(at.getTime() + n * F.DAY); } };
}
const tutorSession = (over = {}) => ({ _id: SESSION, userId: UID, study: "tutor", checked: [Q._id], submittedAt: null, questions: [{ questionId: Q._id }], progress: { answers: [{ questionId: Q._id, selectedAnswer: "Trichomoniasis" }] }, ...over });

test("save in Tutor mode, then it comes back tomorrow as tape, later as a trap", async (t) => {
  const s = await site(t, { session: tutorSession() });
  assert.equal((await s.call("POST", "", { questionId: Q._id, sessionId: SESSION })).status, 201);
  assert.deepEqual((await s.call("GET", "/ids")).body.ids, [Q._id]);
  assert.equal((await s.call("GET", "?tz=-60")).body.due, 0, "not due the same day");
  s.days(1);
  assert.deepEqual((await s.call("GET", "?brief=1&tz=-60")).body, { total: 1, due: 1 });
  let [card] = (await s.call("GET", "/sitting?tz=-60")).body.cards;
  assert.equal(card.show, "peel"); assert.equal(card.trap.clues.length, 4); assert.equal(card.gotDays, 4);
  assert.deepEqual([card.subject, card.topic], ["PQ - OBGYN", "MB 2018 - 2"]);
  assert.deepEqual(card.peel.parts.filter((p) => p.hide).map((p) => p.hide), ["candidiasis", "pregnancy", "diabetes", "antibiotic use"]);
  await s.call("POST", `/${Q._id}/review`, { result: "got", tz: -60 });
  await s.call("POST", `/${Q._id}/review`, { result: "got", tz: -60 });
  assert.equal(s.db.Flashcard.rows[0].step, 1, "a double tap counts once");
  s.days(4);
  [card] = (await s.call("GET", "/sitting")).body.cards;
  assert.equal(card.show, "trap"); assert.equal(card.gotDays, 10);
  await s.call("POST", `/${Q._id}/review`, { result: "again" });
  assert.equal(s.db.Flashcard.rows[0].step, 0);
  assert.deepEqual(s.calls, ["peel", "Trichomoniasis"], "each card is written once");
});

test("a card can't be used to peek at an answer", async (t) => {
  for (const session of [tutorSession({ checked: [] }), tutorSession({ study: "blind", checked: [] }), tutorSession({ userId: OTHER }), tutorSession({ checked: [], submittedAt: new Date(), stopped: true, score: null })]) {
    const s = await site(t, { session });
    const r = await s.call("POST", "", { questionId: Q._id, sessionId: SESSION });
    assert.equal(r.status, 409); assert.equal(s.db.Flashcard.rows.length, 0); assert.deepEqual(s.calls, []);
  }
});

test("saving after a finished test works, right answers get no trap, and one writing serves everyone", async (t) => {
  const done = (userId, selectedAnswer) => ({ userId, createdAt: new Date(), answers: [{ questionId: Q._id, selectedAnswer }] });
  const s = await site(t, { results: [done(UID, "Candidiasis"), done(OTHER, null)] });
  await s.call("POST", "", { questionId: Q._id });
  await s.call("POST", "", { questionId: Q._id }, OTHER);
  assert.deepEqual(s.calls, ["peel"]);
  s.days(1);
  const [card] = (await s.call("GET", "/sitting")).body.cards;
  assert.equal(card.show, "peel"); assert.equal(card.trap, null);
  await s.call("DELETE", `/${Q._id}`);
  assert.equal(s.db.Flashcard.rows.length, 1, "removing mine leaves my classmate's");
});

test("no AI, a failed AI or a used-up allowance still gives a working card, and it is tried again", async (t) => {
  const results = [{ userId: UID, createdAt: new Date(), answers: [{ questionId: Q._id, selectedAnswer: "Candidiasis" }] }];
  let ok = false;
  const s = await site(t, { results, reserve: async () => ok });
  await s.call("POST", "", { questionId: Q._id });
  s.days(1);
  let [card] = (await s.call("GET", "/sitting")).body.cards;
  assert.deepEqual(card.peel.parts, [{ text: "Answer: " }, { hide: "Candidiasis" }]); assert.deepEqual(s.calls, []);
  ok = true; s.days(1);
  await s.call("GET", "/sitting");
  [card] = (await s.call("GET", "/sitting")).body.cards;
  assert.equal(card.peel.title, PEEL.title);
  const bad = await site(t, { results, write: async () => { throw new Error("down"); } });
  assert.equal((await bad.call("POST", "", { questionId: Q._id })).status, 201);
  for (let i = 0; i < 6; i += 1) { bad.days(1); assert.equal((await bad.call("GET", "/sitting")).body.cards.length, 1); }
  assert.equal(bad.calls.length, F.MAX_TRIES, "it gives up, so a stubborn question can't run up a bill");
});

test("an edited question gets a new card and a deleted one disappears", async (t) => {
  const s = await site(t, { results: [{ userId: UID, createdAt: new Date(), answers: [{ questionId: Q._id, selectedAnswer: null }] }] });
  await s.call("POST", "", { questionId: Q._id });
  s.db.Question.rows[0].explanation += " Corrected.";
  await s.call("GET", "/sitting?which=all");
  assert.equal(s.calls.length, 2);
  s.db.Question.rows.length = 0;
  assert.equal((await s.call("GET", "")).body.total, 0); assert.equal(s.db.Flashcard.rows.length, 0);
});

test("looking ahead of time doesn't push a card away", async (t) => {
  const s = await site(t, { results: [{ userId: UID, createdAt: new Date(), answers: [{ questionId: Q._id, selectedAnswer: null }] }] });
  await s.call("POST", "", { questionId: Q._id });
  const [card] = (await s.call("GET", "/sitting?which=all")).body.cards;
  assert.equal(card.gotDays, null);
  const before = s.db.Flashcard.rows[0].dueAt;
  await s.call("POST", `/${Q._id}/review`, { result: "got" });
  assert.equal(s.db.Flashcard.rows[0].dueAt, before); assert.equal(s.db.Flashcard.rows[0].step, 0);
});

test("anything the explanation doesn't say is thrown away", () => {
  assert.ok(F.checkPeel(PEEL, Q));
  const peel = (text, title = PEEL.title) => F.checkPeel({ title, text }, Q);
  assert.equal(peel("It is usually [[candidiasis]], treated with [[fluconazole]] in women."), null, "a drug it added");
  assert.equal(peel("In women of reproductive age, 75% of itching is [[candidiasis]]."), null, "a number it added");
  assert.equal(peel("Candidiasis causes itching. In women it is usually [[candidiasis]]."), null, "gives the answer away");
  assert.equal(peel("In women of reproductive age it is usually candidiasis."), null, "nothing hidden");
  assert.equal(peel("In women of reproductive age it is usually [[candidiasis]].", "Is candidiasis the cause of itching?"), null);
  const trap = F.checkTrap({ ...TRAP, clues: [...TRAP.clues, { text: "Strawberry cervix on speculum", belongsTo: "picked" }, { text: "Trichomoniasis is frothy", belongsTo: "picked" }] }, Q, "Trichomoniasis");
  assert.equal(trap.clues.length, 4);
  assert.equal(F.checkTrap({ clues: TRAP.clues.filter((c) => c.belongsTo === "correct"), tip: "" }, Q, "Trichomoniasis"), null, "one-sided");
  assert.equal(F.canTrap({ ...Q, options: [...Q.options, "All of the above"] }, "All of the above"), false);
  assert.equal(F.canTrap({ options: ["12", "14"], correctAnswer: "12" }, "14"), false);
});

test("no trap when the options are statements or the question asks for true, false or except", () => {
  const aph = { questionText: "Antepartum haemorrhage", options: ["Is defined as bleeding from the genital tract in pregnancy", "May be caused by cervical carcinoma"], correctAnswer: "May be caused by cervical carcinoma" };
  assert.equal(F.canTrap(aph, aph.options[0]), false, "the card seen live on 26 December");
  const q = (questionText) => ({ questionText, options: ["Placenta praevia", "Placental abruption"], correctAnswer: "Placenta praevia" });
  assert.equal(F.canTrap(q("Painless bleeding at 34 weeks. What is the most likely diagnosis?"), "Placental abruption"), true);
  assert.equal(F.canTrap(q("She does not smoke. What is the diagnosis?"), "Placental abruption"), true);
  for (const ask of ["All cause bleeding EXCEPT", "Which of the following is true?", "Which is NOT a cause?"]) assert.equal(F.canTrap(q(ask), "Placental abruption"), false, ask);
  assert.equal(F.canTrap(Q, "Trichomoniasis"), true);
});

test("the plain card hides the answer inside its own sentence", () => {
  const q = { questionText: "Which vein?", correctAnswer: "Great saphenous vein", explanation: "Two veins matter. The great saphenous vein passes in front of the medial malleolus. The small one runs behind." };
  assert.deepEqual(F.simplePeel(q).parts, [{ text: "The " }, { hide: "great saphenous vein" }, { text: " passes in front of the medial malleolus." }]);
  const twice = { ...q, explanation: "The great saphenous vein is the great saphenous vein of the leg." };
  assert.equal(F.simplePeel(twice).parts[0].text, "Answer: ");
});

test("the request sent to the AI holds the question and asks for the right card", async () => {
  process.env.GEMINI_API_KEY = "not-a-real-key";
  let sent;
  const fetchImpl = async (url, o) => { sent = JSON.parse(o.body); return { ok: true, json: async () => ({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(TRAP) }] } }] }) }; };
  const data = await F.writeCard({ question: Q, pick: "Trichomoniasis", fetchImpl });
  assert.equal(data.clues.length, 4); assert.match(sent.contents[0].parts[0].text, /"picked":"Trichomoniasis"/);
  assert.ok(sent.generationConfig.responseSchema.properties.clues);
  await assert.rejects(F.writeCard({ question: Q, fetchImpl: async () => ({ ok: false, status: 500 }) }));
});
