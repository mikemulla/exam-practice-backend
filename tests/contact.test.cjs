const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

function loadHandler(sendEmail) {
  let handler;
  const sandbox = {
    require(name) {
      if (name === "express") return { Router: () => ({ post: (_path, _limiter, fn) => { handler = fn; } }) };
      if (name === "../utils/emailClient") return { sendEmail };
      if (name === "../middleware/rateLimiter") return { subjectRequestLimiter: () => {} };
      throw new Error(`Unexpected import: ${name}`);
    },
    process: { env: { REQUEST_RECEIVER_EMAIL: "support@example.test" } },
    module: { exports: {} }, console: { error() {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../routes/contactRoutes.js"), "utf8"), sandbox);
  return handler;
}
const validBody = { name: "Test", email: "visitor@example.test", category: "Correction", subject: "Example", message: "Example message" };
function response() {
  return { statusCode: null, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}
test("does not show success before the email provider accepts the message", async () => {
  let accept;
  const delivery = new Promise(resolve => { accept = resolve; });
  const handler = loadHandler(() => delivery);
  const res = response();
  const pending = handler({ body: validBody }, res);
  await Promise.resolve();
  assert.equal(res.statusCode, null);
  accept({ messageId: "test-only" });
  await pending;
  assert.equal(res.statusCode, 200);
});
test("provider failure does not become a success response", async () => {
  const res = response();
  await loadHandler(async () => { throw new Error("provider unavailable"); })({ body: validBody }, res);
  assert.equal(res.statusCode, 500);
});
test("incomplete and honeypot submissions do not send email", async () => {
  let sends = 0;
  const handler = loadHandler(async () => { sends++; });
  const invalid = response();
  await handler({ body: { ...validBody, message: "" } }, invalid);
  assert.equal(invalid.statusCode, 400);
  const bot = response();
  await handler({ body: { ...validBody, website: "spam" } }, bot);
  assert.equal(bot.statusCode, 202);
  assert.equal(sends, 0);
});
