const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { createClassLeadRouter, normalizePhone, normalizeDrive } = require("../routes/classLeadRoutes");

process.env.JWT_SECRET = "isolated-class-lead-test-secret";
const oid = (n) => String(n).padStart(24, "0");
const clone = (v) => structuredClone(v);

// Tiny in-memory stand-in for the Mongo calls the class lead routes make.
function matches(doc, filter) {
  return Object.entries(filter).every(([k, want]) => {
    const have = doc[k];
    if (want && typeof want === "object" && !Array.isArray(want)) {
      if ("$ne" in want) return String(have) !== String(want.$ne);
      if ("$in" in want) return want.$in.map(String).includes(String(have));
    }
    return String(have) === String(want);
  });
}
function collection(docs = []) {
  let next = docs.length + 500;
  const chain = (value) => {
    const p = Promise.resolve(value);
    p.select = () => chain(value); p.lean = () => chain(value); p.sort = () => chain(value); p.limit = () => chain(value);
    return p;
  };
  return {
    docs,
    findById: (id) => chain(clone(docs.find((d) => String(d._id) === String(id)) || null)),
    findOne: (f) => chain(clone(docs.find((d) => matches(d, f)) || null)),
    find: (f) => chain(clone(docs.filter((d) => matches(d, f)))),
    async countDocuments(f) { return docs.filter((d) => matches(d, f)).length; },
    async aggregate() {
      const groups = new Map();
      for (const d of docs) {
        const k = `${d.courseId}:${d.level}`;
        const g = groups.get(k) || { _id: { courseId: d.courseId, level: d.level }, n: 0 };
        g.n += 1;
        groups.set(k, g);
      }
      return [...groups.values()];
    },
    async findOneAndUpdate(f, change, opts = {}) {
      let doc = docs.find((d) => matches(d, f));
      if (!doc && opts.upsert) {
        doc = { _id: oid((next += 1)), status: "new", createdAt: new Date(), ...f };
        docs.push(doc);
      }
      if (!doc) return null;
      Object.assign(doc, change.$set || {}, { updatedAt: new Date() });
      return clone(doc);
    },
    findByIdAndUpdate(id, change) {
      const doc = docs.find((d) => String(d._id) === String(id));
      if (doc) Object.assign(doc, change.$set || {});
      return chain(doc ? clone(doc) : null);
    },
    async updateOne(f, change, opts = {}) {
      const doc = docs.find((d) => matches(d, f));
      if (!doc && opts.upsert) docs.push({ _id: oid((next += 1)), ...change.$setOnInsert });
      return {};
    },
  };
}

const NURSING = oid(1); const MED = oid(2);
const users = () => [
  { _id: oid(11), fullName: "Tobi Adeyemi", email: "tobi@example.com", courseId: NURSING, level: 300 },
  { _id: oid(12), fullName: "Chioma Eze", email: "chioma@example.com", courseId: NURSING, level: 300 },
  { _id: oid(13), fullName: "Ibrahim Kalu", email: "ib@example.com", courseId: NURSING, level: 300 },
  { _id: oid(14), fullName: "Ada Obi", email: "ada@example.com", courseId: MED, level: 500 },
  { _id: oid(15), fullName: "Segun Okafor", email: "segun@example.com", courseId: NURSING, level: 200 },
];

async function setup(t, { subjects = [{ _id: oid(90), courseId: MED, level: 500 }] } = {}) {
  const models = {
    User: collection(users()),
    Subject: collection(subjects),
    Course: collection([{ _id: NURSING, name: "Nursing Science" }, { _id: MED, name: "Medicine" }]),
    ClassLead: collection(),
    Badge: collection(),
  };
  const app = express();
  app.use(express.json());
  app.use("/api/class-leads", createClassLeadRouter(models));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api/class-leads`;
  const student = (id) => ({ Authorization: `Bearer ${jwt.sign({ userId: id, role: "user" }, process.env.JWT_SECRET)}` });
  const admin = { Authorization: `Bearer ${jwt.sign({ role: "admin" }, process.env.JWT_SECRET)}` };
  const call = async (method, path, { headers = {}, body } = {}) => {
    const r = await fetch(base + path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { models, call, student, admin };
}

test("phone numbers and Drive links are checked and tidied", () => {
  assert.equal(normalizePhone("0803 000 0000"), "+2348030000000");
  assert.equal(normalizePhone("+234 (803) 000-0000"), "+2348030000000");
  assert.equal(normalizePhone("2347060002222"), "+2347060002222");
  assert.equal(normalizePhone(""), "");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(normalizePhone("0603 000 0000"), null);
  assert.equal(normalizeDrive("https://drive.google.com/drive/folders/abc"), "https://drive.google.com/drive/folders/abc");
  assert.equal(normalizeDrive("https://docs.google.com/document/d/x/edit"), "https://docs.google.com/document/d/x/edit");
  assert.equal(normalizeDrive("http://drive.google.com/x"), null);
  assert.equal(normalizeDrive("https://drive.google.com.evil.example/x"), null);
  assert.equal(normalizeDrive("https://chat.whatsapp.com/abc"), null);
  assert.equal(normalizeDrive("  "), "");
});

test("a student with no subjects is asked; one with subjects is not", async (t) => {
  const { call, student } = await setup(t);
  const none = await call("GET", "/me", { headers: student(oid(11)) });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, { needed: true, sent: false, courseName: "Nursing Science", level: 300, waiting: 2 });
  const med = await call("GET", "/me", { headers: student(oid(14)) });
  assert.deepEqual(med.body, { needed: false });
  assert.equal((await call("GET", "/me")).status, 401);
});

test("sending saves the class, gives the first sender the Class Rep badge, and can be corrected", async (t) => {
  const { call, student, models } = await setup(t);
  const bad = await call("POST", "/", { headers: student(oid(11)), body: { repPhone: "12345" } });
  assert.equal(bad.status, 400);
  const badDrive = await call("POST", "/", { headers: student(oid(11)), body: { driveLink: "https://example.com/x" } });
  assert.equal(badDrive.status, 400);
  const empty = await call("POST", "/", { headers: student(oid(11)), body: {} });
  assert.equal(empty.status, 400);
  assert.equal(models.ClassLead.docs.length, 0);

  const first = await call("POST", "/", { headers: student(oid(11)), body: { repPhone: "0803 000 0000" } });
  assert.equal(first.status, 200);
  assert.equal(first.body.badge.title, "Class Rep");
  assert.equal(models.Badge.docs.length, 1);
  assert.equal(models.ClassLead.docs[0].repPhone, "+2348030000000");
  assert.equal(models.ClassLead.docs[0].level, 300);

  const again = await call("POST", "/", { headers: student(oid(11)), body: { repPhone: "08030000000", driveLink: "https://drive.google.com/drive/folders/abc" } });
  assert.equal(again.status, 200);
  assert.equal(models.ClassLead.docs.length, 1, "one entry per student");
  assert.equal(models.ClassLead.docs[0].driveLink, "https://drive.google.com/drive/folders/abc");

  const second = await call("POST", "/", { headers: student(oid(12)), body: { driveLink: "https://drive.google.com/drive/folders/xyz" } });
  assert.equal(second.status, 200);
  assert.equal(second.body.badge, null, "only the first in the class gets the badge");
  assert.equal(models.Badge.docs.length, 1);

  const me = await call("GET", "/me", { headers: student(oid(11)) });
  assert.equal(me.body.sent, true);

  const hasSubjects = await call("POST", "/", { headers: student(oid(14)), body: { repPhone: "0803 000 0000" } });
  assert.equal(hasSubjects.status, 409);
});

test("admins see classes with no subjects, biggest first, and can mark a lead contacted", async (t) => {
  const { call, student, admin } = await setup(t);
  await call("POST", "/", { headers: student(oid(11)), body: { repPhone: "0803 000 0000", driveLink: "https://drive.google.com/drive/folders/abc" } });
  assert.equal((await call("GET", "/admin", { headers: student(oid(11)) })).status, 403);

  const list = await call("GET", "/admin", { headers: admin });
  assert.equal(list.status, 200);
  const [nursing300, nursing200] = list.body.classes;
  assert.equal(nursing300.courseName, "Nursing Science");
  assert.equal(nursing300.level, 300);
  assert.equal(nursing300.waiting, 3);
  assert.equal(nursing300.status, "new");
  assert.equal(nursing300.leads[0].name, "Tobi Adeyemi");
  assert.equal(nursing300.leads[0].whatsapp, "https://wa.me/2348030000000");
  assert.equal(nursing200.level, 200);
  assert.equal(nursing200.status, "none");
  assert.ok(!list.body.classes.some((c) => c.courseName === "Medicine"), "classes with subjects are left out");
  assert.deepEqual(list.body.totals, { classes: 2, withPhone: 1, withDrive: 1, waiting: 4, added: 0 });

  const put = await call("PUT", `/admin/${nursing300.leads[0].id}`, { headers: admin, body: { status: "contacted" } });
  assert.deepEqual(put.body, { id: nursing300.leads[0].id, status: "contacted" });
  assert.equal((await call("PUT", `/admin/${nursing300.leads[0].id}`, { headers: admin, body: { status: "done" } })).status, 400);
  const after = await call("GET", "/admin", { headers: admin });
  assert.equal(after.body.classes[0].status, "contacted");
});

test("a class whose subjects have since been added shows as added, at the bottom", async (t) => {
  const subjects = [{ _id: oid(90), courseId: MED, level: 500 }];
  const { call, student, admin, models } = await setup(t, { subjects });
  await call("POST", "/", { headers: student(oid(11)), body: { repPhone: "0803 000 0000" } });
  models.Subject.docs.push({ _id: oid(91), courseId: NURSING, level: 300 });
  const list = await call("GET", "/admin", { headers: admin });
  const last = list.body.classes[list.body.classes.length - 1];
  assert.equal(last.level, 300);
  assert.equal(last.status, "added");
  assert.equal(list.body.totals.added, 1);
  assert.deepEqual((await call("GET", "/me", { headers: student(oid(11)) })).body, { needed: false });
});
