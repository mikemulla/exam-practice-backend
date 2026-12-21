const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { createAuthRouter } = require("../routes/authRoutes");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { codeAt, verifyCode, base32Decode, base32Encode, generateSecret, stepAt } = require("../utils/totp");
const { deviceOf } = require("../utils/adminAlerts");

const SECRET = base32Encode(Buffer.from("12345678901234567890")); // the RFC 6238 test key
process.env.JWT_SECRET = "test-jwt";
process.env.ADMIN_PASSWORD_HASH = "HASH";

test("authenticator codes match the RFC 6238 test values", () => {
  const key = Buffer.from("12345678901234567890");
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"]]) {
    assert.equal(codeAt(key, Math.floor(seconds / 30)), code);
  }
  assert.equal(verifyCode(SECRET, "287082", { now: 59_000 }), 1);
  assert.equal(verifyCode(SECRET, "287082", { now: 59_000 + 30_000 }), 1, "one step of clock drift is fine");
  assert.equal(verifyCode(SECRET, "287082", { now: 59_000 + 90_000 }), null, "older codes are not");
  assert.equal(verifyCode(SECRET, "28708", { now: 59_000 }), null);
  assert.equal(base32Decode(generateSecret()).length, 20);
  assert.equal(base32Decode("not base32!"), null);
});

test("device names in alerts", () => {
  assert.equal(deviceOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"), "Chrome on Windows");
  assert.equal(deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1"), "Safari on iPhone or iPad");
  assert.equal(deviceOf("node"), "a script");
});

function setup({ secret = null, start = Date.UTC(2026, 11, 21, 8, 0, 0) } = {}) {
  if (secret) process.env.ADMIN_TOTP_SECRET = secret; else delete process.env.ADMIN_TOTP_SECRET;
  delete process.env.ADMIN_SESSION_VERSION;
  let clock = start;
  const state = { failures: [], lockedUntil: null, lastCodeStep: 0, wrongCodeAlertAt: null };
  const store = {
    get: async () => JSON.parse(JSON.stringify(state)),
    set: async (f) => Object.assign(state, JSON.parse(JSON.stringify(f))),
    claimStep: async (step) => (step > state.lastCodeStep ? ((state.lastCodeStep = step), true) : false),
  };
  const emails = [];
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRouter({ store, compare: async (p) => p === "right-pass", sendEmail: async (m) => emails.push(m), now: () => new Date(clock), limiter: (req, res, next) => next() }));
  app.get("/api/admin-only", verifyAdminToken, (req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  const base = () => `http://127.0.0.1:${server.address().port}`;
  const login = async (body) => {
    const r = await fetch(base() + "/api/auth/admin-login", { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/131.0" }, body: JSON.stringify(body) });
    await new Promise((r) => setImmediate(r)); // let alert emails go out
    return { status: r.status, body: await r.json() };
  };
  const adminGet = async (token) => (await fetch(base() + "/api/admin-only", { headers: { Authorization: `Bearer ${token}` } })).status;
  const code = (offsetSteps = 0) => codeAt(base32Decode(SECRET), stepAt(clock) + offsetSteps);
  return { state, emails, login, adminGet, code, tick: (ms) => (clock += ms), close: () => server.close() };
}

test("before the authenticator is set up, the password alone works and an alert email goes out", async (t) => {
  const s = setup();
  t.after(s.close);
  const r = await s.login({ password: "right-pass" });
  assert.equal(r.status, 200);
  assert.equal(jwt.verify(r.body.token, "test-jwt").mfa, false);
  assert.equal(await s.adminGet(r.body.token), 200);
  assert.equal(s.emails.length, 1);
  assert.equal(s.emails[0].to, "bamboexam@gmail.com");
  assert.equal(s.emails[0].subject, "Bambo admin: new sign-in");
  assert.match(s.emails[0].text, /Chrome on Windows/);
  assert.match(s.emails[0].text, /Not set up yet/);
  assert.equal((await s.login({ password: "wrong" })).body.message, "That password isn't right.");
});

test("with the authenticator: password and code both needed, and the same message for either being wrong", async (t) => {
  const s = setup({ secret: SECRET });
  t.after(s.close);
  const noCode = await s.login({ password: "right-pass" });
  assert.equal(noCode.status, 400);
  assert.equal(noCode.body.needCode, true);
  assert.equal(s.state.failures.length, 0, "asking for the code doesn't reveal or count anything");

  const wrongPass = await s.login({ password: "nope", code: s.code() });
  const wrongCode = await s.login({ password: "right-pass", code: "000000" === s.code() ? "111111" : "000000" });
  assert.equal(wrongPass.status, 401);
  assert.equal(wrongCode.status, 401);
  assert.equal(wrongPass.body.message, wrongCode.body.message);
  assert.equal(s.emails.filter((m) => m.subject === "Bambo admin: right password, wrong code").length, 1);

  const ok = await s.login({ password: "right-pass", code: s.code() });
  assert.equal(ok.status, 200);
  assert.equal(jwt.verify(ok.body.token, "test-jwt").mfa, true);
  assert.equal(s.state.failures.length, 0, "a sign-in clears the wrong tries");
  assert.match(s.emails.at(-1).text, /Authenticator code: Used/);

  const again = await s.login({ password: "right-pass", code: s.code() });
  assert.equal(again.status, 401);
  assert.match(again.body.message, /already used/);
  s.tick(30_000);
  assert.equal((await s.login({ password: "right-pass", code: s.code() })).status, 200, "the next code works");
});

test("only one wrong-code alert an hour", async (t) => {
  const s = setup({ secret: SECRET });
  t.after(s.close);
  const bad = () => (s.code() === "123456" ? "654321" : "123456");
  await s.login({ password: "right-pass", code: bad() });
  await s.login({ password: "right-pass", code: bad() });
  assert.equal(s.emails.length, 1);
});

test("5 wrong tries within an hour lock the login for an hour, for everyone", async (t) => {
  const s = setup({ secret: SECRET });
  t.after(s.close);
  for (let i = 0; i < 4; i++) assert.equal((await s.login({ password: "guess" + i, code: "123456" })).status, 401);
  const fifth = await s.login({ password: "guess5", code: "123456" });
  assert.equal(fifth.status, 429);
  assert.match(fifth.body.message, /locked until/);
  const lockMail = s.emails.find((m) => m.subject === "Bambo admin: login locked for an hour");
  assert.ok(lockMail);
  assert.match(lockMail.text, /Tries with the right password: 0/);
  const locked = await s.login({ password: "right-pass", code: s.code() });
  assert.equal(locked.status, 429, "even the right password and code wait for the lock");
  s.tick(61 * 60 * 1000);
  assert.equal((await s.login({ password: "right-pass", code: s.code() })).status, 200);
});

test("wrong tries older than an hour don't count", async (t) => {
  const s = setup();
  t.after(s.close);
  for (let i = 0; i < 4; i++) await s.login({ password: "guess" + i });
  s.tick(61 * 60 * 1000);
  assert.equal((await s.login({ password: "guess" })).status, 401);
  assert.equal(s.state.failures.length, 1);
});

test("ADMIN_SESSION_VERSION signs out every admin; setting up the authenticator ends password-only sessions", async (t) => {
  const s = setup();
  t.after(s.close);
  const token = (await s.login({ password: "right-pass" })).body.token;
  assert.equal(await s.adminGet(token), 200);
  const oldStyle = jwt.sign({ role: "admin", adminId: "primary-admin" }, "test-jwt", { expiresIn: "8h" });
  assert.equal(await s.adminGet(oldStyle), 200, "sessions from before this change keep working until something changes");

  process.env.ADMIN_SESSION_VERSION = "2";
  assert.equal(await s.adminGet(token), 401);
  assert.equal(await s.adminGet(oldStyle), 401);
  const fresh = (await s.login({ password: "right-pass" })).body.token;
  assert.equal(await s.adminGet(fresh), 200);

  process.env.ADMIN_TOTP_SECRET = SECRET;
  assert.equal(await s.adminGet(fresh), 401, "a password-only session ends once the authenticator is on");
  delete process.env.ADMIN_TOTP_SECRET;
  delete process.env.ADMIN_SESSION_VERSION;
});

test("a mistyped authenticator setting on the server says so instead of failing quietly", async (t) => {
  const s = setup({ secret: "NOT-VALID!" });
  t.after(s.close);
  const r = await s.login({ password: "right-pass", code: "123456" });
  assert.equal(r.status, 500);
  assert.match(r.body.message, /ADMIN_TOTP_SECRET/);
  delete process.env.ADMIN_TOTP_SECRET;
});
