const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const express = require("express");

// Stand-ins for the models, auth and email, so the route runs without a database.
const ID = (n) => String(n).padStart(24, "0");
const db = {
  courses: [{ _id: ID(1), name: "Medicine" }],
  subjects: [
    { _id: ID(11), name: "General Biology I · BIO 101", courseId: ID(1), level: 100, source: "practice" },
    { _id: ID(12), name: "General Chemistry I · CHM 101", courseId: ID(1), level: 100, source: "practice" },
  ],
  topics: [{ _id: ID(21), name: "Cell structure", subjectId: ID(11) }, { _id: ID(22), name: "Classification", subjectId: ID(11) }, { _id: ID(23), name: "Stoichiometry", subjectId: ID(12) }],
  questions: [ID(11), ID(11), ID(11), ID(12)].map((subjectId, i) => ({ _id: ID(100 + i), subjectId, topicId: subjectId === ID(11) ? ID(21) : ID(23) })),
  users: [{ fullName: "Ada", email: "ada@example.com", courseId: ID(1), level: 100 }, { fullName: "Bayo", email: "bayo@example.com", courseId: ID(1), level: 100 }],
};
const chain = (rows) => ({ select: () => chain(rows), sort: () => chain(rows), populate: () => chain(rows), lean: async () => rows });
const inIds = (v, ids) => ids.map(String).includes(String(v));
const groupBy = (rows) => async ([{ $match }]) => {
  const out = {};
  for (const r of rows) if (inIds(r.subjectId, $match.subjectId.$in)) out[r.subjectId] = (out[r.subjectId] || 0) + 1;
  return Object.entries(out).map(([_id, n]) => ({ _id, n }));
};
const stub = (rel, value) => { const p = require.resolve(path.join(__dirname, "..", rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: value }; };
stub("models/Course", { findById: (id) => chain(db.courses.find((c) => c._id === String(id))) });
stub("models/Subject", { find: (q) => chain(db.subjects.filter((s) => s.courseId === q.courseId && s.level === q.level && (!q._id || inIds(s._id, q._id.$in)))) });
stub("models/Topic", {
  find: (q) => chain(db.topics.filter((t) => inIds(t._id, q._id.$in)).map((t) => ({ ...t, subjectId: db.subjects.find((s) => s._id === t.subjectId) }))),
  aggregate: groupBy(db.topics),
});
stub("models/Question", { aggregate: groupBy(db.questions), countDocuments: async (q) => db.questions.filter((x) => inIds(x.subjectId, q.subjectId.$in) && (!q.topicId || inIds(x.topicId, q.topicId.$in))).length });
stub("models/User", { find: (q) => chain(db.users.filter((u) => u.courseId === q.courseId && u.level === q.level)) });
stub("middleware/authMiddleware", { verifyAdminToken: (req, res, next) => next() });
const sent = [];
stub("utils/emailClient", { sendEmail: async (m) => { sent.push(m); } });
const router = require("../routes/notificationRoutes");

async function post(body) {
  const app = express(); app.use(express.json()); app.use("/n", router);
  const server = app.listen(0); await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/n/questions-available`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

test("whole subjects: one short line per subject with its size, and the practice-set note", async () => {
  sent.length = 0;
  process.env.FRONTEND_URL = "https://www.bamboapp.me";
  const r = await post({ courseId: ID(1), level: 100, subjectIds: [ID(11), ID(12)], customMessage: "Your first-year science courses are ready." });
  assert.equal(r.status, 200);
  assert.equal(r.body.sentCount, 2);
  const m = sent[0];
  assert.equal(m.subject, "New on Bambo: practice questions for Medicine 100L");
  assert.match(m.text, /General Biology I · BIO 101 \(2 topics · 3 questions\)/);
  assert.match(m.text, /General Chemistry I · CHM 101 \(1 topic · 1 question\)/);
  assert.doesNotMatch(m.text, /Cell structure/, "topics are not listed one by one");
  assert.match(m.html, /national curriculum \(NUC CCMAS\)/);
  assert.match(m.html, /https:\/\/www\.bamboapp\.me\/user-login/);
  assert.doesNotMatch(m.html, /Exam Practice Platform/);
  assert.match(m.text, /Your first-year science courses are ready\./);
});

test("chosen topics are still listed one by one", async () => {
  sent.length = 0;
  const r = await post({ courseId: ID(1), level: 100, subjectIds: [ID(11)], topicIds: [ID(21)] });
  assert.equal(r.status, 200);
  assert.match(sent[0].text, /- Cell structure \(General Biology I · BIO 101\)/);
  assert.match(sent[0].text, /These topics are now on Bambo/);
});

test("a custom message is escaped in the email", async () => {
  sent.length = 0;
  await post({ courseId: ID(1), level: 100, subjectIds: [ID(12)], customMessage: "<b>hi</b>" });
  assert.match(sent[0].html, /&lt;b&gt;hi&lt;\/b&gt;/);
});
