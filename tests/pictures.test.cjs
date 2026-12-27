const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createPictureRouter } = require("../routes/pictureRoutes");
const { makePicture, drawingPrompt } = require("../utils/aiPictures");

const oid = (n) => String(n).padStart(24, "0");
const clone = (v) => (v === undefined ? v : structuredClone(v));
const get = (doc, path) => path.split(".").reduce((v, k) => (v == null ? v : Array.isArray(v) ? v.map((x) => x?.[k]) : v[k]), doc);

// In-memory stand-in for the Mongo calls the picture routes make.
function matches(doc, filter) {
  return Object.entries(filter).every(([key, want]) => {
    const have = get(doc, key);
    const list = Array.isArray(have) ? have.map(String) : null;
    if (want && typeof want === "object" && !Array.isArray(want) && !(want instanceof Date)) {
      if ("$in" in want) return want.$in.map(String).includes(String(have));
      if ("$ne" in want) return list ? !list.includes(String(want.$ne)) : String(have ?? null) !== String(want.$ne ?? null);
      if ("$gte" in want) return Number(have) >= want.$gte;
      if ("$lt" in want) return have != null && Number(new Date(have)) < Number(new Date(want.$lt));
      if ("$gt" in want) return Number(have) > want.$gt;
    }
    if (list) return list.includes(String(want));
    return String(have ?? null) === String(want ?? null);
  });
}
function apply(doc, change) {
  Object.assign(doc, clone(change.$set || {}));
  for (const k of Object.keys(change.$unset || {})) delete doc[k];
  for (const [k, v] of Object.entries(change.$inc || {})) doc[k] = Number(doc[k] || 0) + v;
  for (const [k, v] of Object.entries(change.$push || {})) (doc[k] = doc[k] || []).push(clone(v));
  doc.updatedAt = new Date(clock.t);
}
const clock = { t: Date.parse("2026-12-20T12:00:00Z") };
function collection(docs = [], uniques = [], defaults = {}) {
  let next = 9000;
  const chain = (value) => {
    const p = Promise.resolve(value);
    for (const m of ["select", "lean", "sort", "skip", "limit", "populate"]) p[m] = () => chain(value);
    return p;
  };
  const violates = (doc, self) => uniques.some((u) => {
    if (u.when && !u.when(doc)) return false;
    return docs.some((d) => d !== self && (!u.when || u.when(d)) && u.fields.every((f) => d[f] !== undefined && String(d[f]) === String(doc[f])));
  });
  const dup = () => Object.assign(new Error("dup"), { code: 11000 });
  return {
    docs,
    findById: (id) => chain(clone(docs.find((d) => String(d._id) === String(id)) || null)),
    findOne: (f) => chain(clone(docs.find((d) => matches(d, f)) || null)),
    find: (f) => chain(clone(docs.filter((d) => matches(d, f)))),
    async exists(f) { const d = docs.find((x) => matches(x, f)); return d ? { _id: d._id } : null; },
    async countDocuments(f) { return docs.filter((d) => matches(d, f)).length; },
    async create(doc) {
      const saved = { _id: oid(next++), createdAt: new Date(clock.t), updatedAt: new Date(clock.t), ...clone(defaults), ...clone(doc) };
      if (violates(saved, null)) throw dup();
      docs.push(saved);
      return clone(saved);
    },
    async findOneAndUpdate(f, change, options = {}) {
      const doc = docs.find((d) => matches(d, f));
      if (!doc) return null;
      apply(doc, change);
      return clone(doc);
    },
    async updateMany(f, change) { const hits = docs.filter((d) => matches(d, f)); hits.forEach((d) => apply(d, change)); return { modifiedCount: hits.length }; },
    async updateOne(f, change) { const doc = docs.find((d) => matches(d, f)); if (doc) apply(doc, change); return { modifiedCount: doc ? 1 : 0 }; },
    async deleteOne(f) { const i = docs.findIndex((d) => matches(d, f)); if (i >= 0) docs.splice(i, 1); },
    async deleteMany(f) { for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], f)) docs.splice(i, 1); },
  };
}

function setup({ bonus = 0, env = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" }, result = null } = {}) {
  // Schema defaults the real model fills in.
  const Picture = collection([], [{ fields: ["key"], when: (d) => typeof d.key === "string" }], { hidden: false, approved: false, reportCount: 0, unlocks: 0, reports: [] });
  const Unlock = collection([], [{ fields: ["userId", "pictureId"] }, { fields: ["userId", "freeDay"], when: (d) => typeof d.freeDay === "string" }]);
  const Users = collection([
    { _id: oid(1), tutorBonus: bonus },
    { _id: oid(2), tutorBonus: bonus },
  ]);
  const jobs = [];
  const counters = new Map();
  const calls = [];
  const maker = async (material, { tally, onStage }) => {
    calls.push(material);
    await onStage("drawing");
    tally.cost += 0.05;
    return result || { ok: true, b64: Buffer.from("picture").toString("base64"), contentType: "image/webp", brief: { title: "T", labels: ["T"], prompt: "p" }, check: { verdict: "pass", problems: [], minor: [] }, attempts: 1 };
  };
  const router = createPictureRouter({
    Picture, Unlock, Users, env,
    authenticate: (req, res, next) => { req.userId = req.get("x-user"); next(); },
    adminAuth: (req, res, next) => next(),
    load: {
      review: async (topicId) => ({ key: `review:r-${topicId}`, kind: "review", title: "Twins", text: "DCDA, MCDA, MCMA", sourceRef: `topic:${topicId}` }),
      question: async (resultId, questionId) => ({ key: `question:${questionId}`, kind: "question", title: "Q", text: "stem", sourceRef: `result:${resultId}/${questionId}` }),
      diagram: async (questionId, section, block) => ({ key: `essay:${questionId}:${section}:${block}:v`, kind: "essay", title: "Cervical cancer", text: "flow chart", sourceRef: "essay" }),
    },
    take: async (id, max) => { const n = counters.get(id) || 0; if (n >= max) return false; counters.set(id, n + 1); return true; },
    taken: async (id) => counters.get(id) || 0,
    maker,
    now: () => new Date(clock.t),
    runJob: (fn) => jobs.push(fn),
    dbStats: async () => 1000,
  });
  const app = express();
  app.use(express.json());
  app.use("/api/pictures", router);
  return { app, Picture, Unlock, Users, jobs, calls, counters };
}

async function call(app, method, path, user, body) {
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  } finally { server.close(); }
}
const runJobs = async (jobs) => { while (jobs.length) await jobs.shift()(); };

test("first picture is free, is drawn in the background, and only its owner can open it", async () => {
  const { app, jobs, Picture } = setup();
  const quote = await call(app, "GET", "/api/pictures/quote?kind=review&topicId=t1", oid(1));
  assert.equal(quote.body.firstFree, true);
  assert.equal(quote.body.saved, false);
  const made = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" });
  assert.equal(made.status, 202);
  assert.equal(made.body.free, true);
  assert.equal(made.body.status, "drawing");
  await runJobs(jobs);
  const pic = await call(app, "GET", `/api/pictures/${made.body.id}`, oid(1));
  assert.equal(pic.body.status, "ready");
  const image = await call(app, "GET", `/api/pictures/${made.body.id}/image`, oid(1));
  assert.equal(image.status, 200);
  assert.equal(image.body.toString(), "picture");
  assert.equal((await call(app, "GET", `/api/pictures/${made.body.id}/image`, oid(2))).status, 404, "another student must unlock it first");
  assert.equal(Picture.docs[0].costUsd, 0.05);
});

test("the next student gets the saved picture for 5 credits, and reopening it is free", async () => {
  const { app, jobs, Users, calls } = setup({ bonus: 30 });
  await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" }); // free first
  await runJobs(jobs);
  await call(app, "POST", "/api/pictures", oid(2), { kind: "review", topicId: "x" }); // uses student 2's free picture elsewhere
  await runJobs(jobs);
  const saved = await call(app, "POST", "/api/pictures", oid(2), { kind: "review", topicId: "t1" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.saved, true);
  assert.equal(saved.body.charged, 5);
  assert.equal(Users.docs[1].tutorBonus, 25);
  const again = await call(app, "POST", "/api/pictures", oid(2), { kind: "review", topicId: "t1" });
  assert.equal(again.body.charged, 0);
  assert.equal(Users.docs[1].tutorBonus, 25);
  assert.equal(calls.length, 2, "the saved picture was not drawn again");
});

test("a new picture costs 25 credits once the free one is used, and is refused without enough credits", async () => {
  const { app, jobs, Users, Picture } = setup({ bonus: 24 });
  await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "a" });
  await runJobs(jobs);
  const refused = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "b" });
  assert.equal(refused.status, 402);
  assert.equal(refused.body.reason, "credits");
  assert.match(refused.body.message, /25 AI credits and you have 24/);
  assert.equal(Picture.docs.length, 1, "no picture is started without payment");
  Users.docs[0].tutorBonus = 40;
  const paid = await call(app, "POST", "/api/pictures", oid(1), { kind: "question", resultId: oid(5), questionId: oid(6) });
  assert.equal(paid.status, 202);
  assert.equal(paid.body.charged, 25);
  assert.equal(Users.docs[0].tutorBonus, 15);
});

test("a picture that fails the check refunds everyone and frees its spot for a fresh drawing", async () => {
  const { app, jobs, Users, Unlock, Picture } = setup({
    bonus: 50,
    result: { ok: false, reason: "inaccurate", message: "Dr. Bo couldn't draw this one accurately enough. Your credits are back." },
  });
  await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "z" }); // uses the free one
  const made = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" });
  assert.equal(made.body.charged, 25);
  assert.equal(Users.docs[0].tutorBonus, 25);
  await runJobs(jobs);
  assert.equal(Users.docs[0].tutorBonus, 50, "credits refunded");
  const pic = await call(app, "GET", `/api/pictures/${made.body.id}`, oid(1));
  assert.equal(pic.body.status, "failed");
  assert.match(pic.body.failMessage, /credits are back/);
  assert.equal(Unlock.docs.length, 0, "the free picture comes back too");
  assert.equal(Picture.docs.every((d) => d.key === undefined), true);
});

test("a custom request is drawn just for that student and never shared", async () => {
  const { app, jobs, Picture, calls } = setup({ bonus: 100 });
  const made = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1", request: "Show where the T sign comes from" });
  assert.equal(made.status, 202);
  await runJobs(jobs);
  assert.equal(Picture.docs[0].kind, "custom");
  assert.equal(Picture.docs[0].key, undefined);
  assert.equal(calls[0].request, "Show where the T sign comes from");
  const other = await call(app, "POST", "/api/pictures", oid(2), { kind: "review", topicId: "t1" });
  assert.equal(other.status, 202, "the plain review picture is a new drawing, not the custom one");
});

test("a drawing interrupted by a restart is failed and refunded when the student checks on it", async () => {
  const { app, Users } = setup({ bonus: 50 });
  await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "free" });
  const made = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" }); // job never runs
  assert.equal(Users.docs[0].tutorBonus, 25);
  clock.t += 7 * 60 * 1000;
  const pic = await call(app, "GET", `/api/pictures/${made.body.id}`, oid(1));
  assert.equal(pic.body.status, "failed");
  assert.equal(pic.body.failReason, "stuck");
  assert.equal(Users.docs[0].tutorBonus, 50);
});

test("students can report a picture once; admin can approve or remove it", async () => {
  const { app, jobs, Picture } = setup({ bonus: 50 });
  const made = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" });
  await runJobs(jobs);
  assert.equal((await call(app, "POST", `/api/pictures/${made.body.id}/report`, oid(1), { note: "Arrow points the wrong way" })).body.alreadyReported, false);
  assert.equal((await call(app, "POST", `/api/pictures/${made.body.id}/report`, oid(1), { note: "again" })).body.alreadyReported, true);
  assert.equal(Picture.docs[0].reportCount, 1);
  const reported = await call(app, "GET", "/api/pictures/admin/list?filter=reported");
  assert.equal(reported.body.pictures.length, 1);
  assert.equal((await call(app, "PUT", `/api/pictures/admin/${made.body.id}/approve`, null, { approved: true })).body.approved, true);
  await call(app, "PUT", `/api/pictures/admin/${made.body.id}/remove`);
  assert.equal(Picture.docs[0].hidden, true);
  assert.equal(Picture.docs[0].data, undefined, "image deleted to free storage");
  assert.equal((await call(app, "GET", `/api/pictures/${made.body.id}/image`, oid(1))).status, 404);
  const fresh = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" });
  assert.equal(fresh.status, 202, "removing a picture lets the next request draw a new one");
  const stats = await call(app, "GET", "/api/pictures/admin/stats");
  assert.equal(stats.body.prices.newPicture, 25);
});

test("pictures nobody opens for 30 days are cleared; approved and recently opened ones stay", async () => {
  const start = clock.t;
  const { app, jobs, Picture } = setup({ bonus: 500 });
  const a = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "old" });
  const b = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "approved" });
  const c = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "used" });
  await runJobs(jobs);
  await call(app, "PUT", `/api/pictures/admin/${b.body.id}/approve`, null, { approved: true });
  clock.t += 20 * 864e5;
  await call(app, "GET", `/api/pictures/${c.body.id}/image`, oid(1)); // opened on day 20
  clock.t += 11 * 864e5; // day 31
  await call(app, "GET", "/api/pictures/admin/stats"); // runs the cleanup
  const byId = (id) => Picture.docs.find((d) => d._id === id);
  assert.equal(byId(a.body.id).status, "expired");
  assert.equal(byId(a.body.id).data, undefined, "image deleted");
  assert.equal(byId(a.body.id).key, undefined);
  assert.equal(byId(b.body.id).status, "ready", "approved pictures are kept");
  assert.equal(byId(c.body.id).status, "ready", "opened 11 days ago, so kept");
  const status = await call(app, "GET", `/api/pictures/${a.body.id}`, oid(1));
  assert.equal(status.body.status, "expired");
  assert.match(status.body.failMessage, /nobody opened it for 30 days/);
  const again = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "old" });
  assert.equal(again.status, 202, "asking again draws a fresh picture");
  clock.t = start;
});

test("pictures stay off until both AI keys are set, and new drawings have a daily limit", async () => {
  const off = setup({ env: { OPENAI_API_KEY: "o" } });
  const res = await call(off.app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t1" });
  assert.equal(res.status, 503);
  const { app, jobs } = setup({ bonus: 1000 });
  for (let i = 0; i < 10; i++) assert.equal((await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: `t${i}` })).status, 202);
  const limited = await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t99" });
  assert.equal(limited.status, 429);
  await runJobs(jobs);
  assert.equal((await call(app, "POST", "/api/pictures", oid(1), { kind: "review", topicId: "t3" })).status, 200, "saved pictures still open");
});

// ---------- the drawing pipeline ----------
function fakeApis(script) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    const next = script.shift();
    if (!next) throw new Error("unexpected call " + url);
    return { ok: next.ok !== false, status: next.status || 200, json: async () => next.json };
  };
  return { fetchImpl, seen };
}
const claudeReply = (obj) => ({ json: { content: [{ type: "text", text: JSON.stringify(obj) }], usage: { input_tokens: 1000, output_tokens: 200 } } });
const picture = { json: { data: [{ b64_json: Buffer.from("img").toString("base64") }], usage: { input_tokens: 500, output_tokens: 343 } } };
const env = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" };
const brief = { title: "Hernias", layout: "x", prompt: "draw it", labels: ["Hernias", "Medial to vessels"] };

test("a picture that fails the check is redrawn once with the mistakes listed", async () => {
  const { fetchImpl, seen } = fakeApis([
    claudeReply(brief),
    picture,
    claudeReply({ verdict: "fail", problems: ["Triangle drawn lateral to the vessels"], minor: [] }),
    picture,
    claudeReply({ verdict: "pass", problems: [], minor: [] }),
  ]);
  const tally = { cost: 0 };
  const stages = [];
  const out = await makePicture({ title: "Hernias", text: "..." }, { env, fetchImpl, tally, onStage: async (s) => stages.push(s) });
  assert.equal(out.ok, true);
  assert.equal(out.attempts, 2);
  assert.equal(out.contentType, "image/webp");
  assert.deepEqual(stages, ["planning", "drawing", "checking", "redrawing", "checking"]);
  assert.match(seen[3].body.prompt, /Do not repeat them:\n- Triangle drawn lateral to the vessels/);
  assert.equal(seen[1].body.output_format, "webp");
  assert.equal(seen[1].body.quality, "medium");
  assert.equal(seen[1].body.model, "gpt-image-2.5-flare");
  assert.ok(tally.cost > 0);
});

test("two failed checks, a refused topic and a safety block all come back as failures, not crashes", async () => {
  const twice = fakeApis([claudeReply(brief), picture, claudeReply({ verdict: "fail", problems: ["a"] }), picture, claudeReply({ verdict: "fail", problems: ["b"] })]);
  assert.equal((await makePicture({ title: "t", text: "x" }, { env, fetchImpl: twice.fetchImpl })).reason, "inaccurate");
  const refuse = fakeApis([claudeReply({ refuse: "Dr. Bo only draws study topics." })]);
  const r = await makePicture({ title: "t", text: "x", request: "draw a car" }, { env, fetchImpl: refuse.fetchImpl });
  assert.equal(r.reason, "refused");
  assert.equal(r.message, "Dr. Bo only draws study topics.");
  const blocked = fakeApis([claudeReply(brief), { ok: false, status: 400, json: { error: { message: "Your request was rejected by the safety system." } } }]);
  assert.equal((await makePicture({ title: "t", text: "x" }, { env, fetchImpl: blocked.fetchImpl })).reason, "blocked");
});

test("if the picture model doesn't take the webp setting, it retries once without it", async () => {
  const { fetchImpl, seen } = fakeApis([
    claudeReply(brief),
    { ok: false, status: 400, json: { error: { message: "Unknown parameter: 'output_format'." } } },
    picture,
    claudeReply({ verdict: "pass", problems: [] }),
  ]);
  const out = await makePicture({ title: "t", text: "x" }, { env, fetchImpl });
  assert.equal(out.ok, true);
  assert.equal(out.contentType, "image/png");
  assert.equal(seen[2].body.output_format, undefined);
});

test("the drawing prompt lists every label exactly", () => {
  const p = drawingPrompt(brief);
  assert.match(p, /"Medial to vessels"/);
  assert.doesNotMatch(p, /Do not repeat/);
});

test("one free picture a day, a site-wide limit on free new drawings, and never a surprise charge", async () => {
  const start = clock.t;
  const { app, jobs, Users, counters } = setup({ bonus: 100, env: { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", FREE_PICTURES_DAILY: "2" } });
  const diagram = (n) => ({ kind: "essay", questionId: oid(n), section: 0, block: 3 });
  const quote = (u, n) => call(app, "GET", `/api/pictures/quote?kind=essay&questionId=${oid(n)}&section=0&block=3`, u);
  const a = await call(app, "POST", "/api/pictures", oid(1), { ...diagram(10), free: true });
  assert.equal(a.status, 202); assert.equal(a.body.free, true); await runJobs(jobs);
  const b = await call(app, "POST", "/api/pictures", oid(1), { ...diagram(11), free: true });
  assert.equal(b.status, 409, "they tapped free, so credits are not taken instead"); assert.equal(Users.docs[0].tutorBonus, 100);
  assert.equal((await quote(oid(1), 11)).body.firstFree, false);
  assert.equal((await call(app, "POST", "/api/pictures", oid(1), diagram(11))).body.charged, 25); await runJobs(jobs);
  // The site's free drawings for today are finished: a saved one still opens free.
  counters.set([...counters.keys()].find((k) => k.startsWith("pic-free-day:")), 2);
  assert.deepEqual([(await quote(oid(2), 12)).body.firstFree, (await quote(oid(2), 12)).body.freeFull], [false, true]);
  assert.equal((await call(app, "POST", "/api/pictures", oid(2), { ...diagram(12), free: true })).body.reason, "free_full");
  assert.equal((await quote(oid(2), 10)).body.firstFree, true);
  const saved = await call(app, "POST", "/api/pictures", oid(2), { ...diagram(10), free: true });
  assert.deepEqual([saved.body.saved, saved.body.free, saved.body.charged], [true, true, 0]);
  clock.t += 24 * 60 * 60 * 1000; // tomorrow
  assert.equal((await quote(oid(1), 13)).body.firstFree, true);
  clock.t = start;
});

test("a diagram is drawn from the words in its box only, not the rest of the essay", () => {
  const { diagramMaterial } = require("../routes/pictureRoutes");
  const q = { _id: oid(5), text: "Discuss cervical cancer", topic: "Cervical cancer", answer: { sections: [{ heading: "Pathogenesis", body: [{ type: "p", text: "**HPV** 16 and 18" }, { type: "note", label: "Diagram", text: "Draw a flow chart." }, { type: "note", label: "Exam tip", text: "x" }] }] } };
  const m = diagramMaterial(q, { subject: "O&G" }, 0, 1);
  assert.match(m.text, /Draw a flow chart\./); assert.doesNotMatch(m.text, /HPV|Discuss/); assert.match(m.key, /^essay:.*:0:1:[a-f0-9]{10}$/);
  assert.throws(() => diagramMaterial(q, {}, 0, 2), /no diagram/i); assert.throws(() => diagramMaterial(q, {}, 9, 9), /no diagram/i);
});
