const test = require("node:test");
const assert = require("node:assert/strict");
const { lagosDay, isReminderWindow, streakFrom, reminderMessage, runDailyReminders } = require("../utils/pushReminders");

test("Lagos day and 7pm window", () => {
  assert.equal(lagosDay(new Date("2026-12-07T23:30:00Z")), "2026-12-08");
  assert.equal(isReminderWindow(new Date("2026-12-07T18:10:00Z")), true);
  assert.equal(isReminderWindow(new Date("2026-12-07T19:10:00Z")), false);
});

test("streak counts back from yesterday when today is empty", () => {
  const now = new Date("2026-12-07T18:00:00Z");
  assert.equal(streakFrom(["2026-12-06", "2026-12-05", "2026-12-03"], now), 2);
  assert.equal(streakFrom(["2026-12-07", "2026-12-06"], now), 2);
  assert.equal(streakFrom([], now), 0);
  assert.match(reminderMessage(12, now).title, /12-day streak/);
  assert.equal(reminderMessage(0, now).title, "Time for a quick practice");
});

test("without keys the run does nothing", async () => {
  const saved = { ...process.env };
  delete process.env.VAPID_PUBLIC_KEY;
  const stats = await runDailyReminders({ PushSubscription: {}, TestResult: {} }, { now: new Date() });
  assert.equal(stats.sent, 0);
  assert.match(stats.note, /not configured/);
  process.env = saved;
});

test("skips students who practised today and reminds the others once", async () => {
  const webpush = require("web-push");
  const keys = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = "mailto:test@example.com";
  const sent = [];
  const realSend = webpush.sendNotification;
  webpush.sendNotification = async (sub, body) => { sent.push({ sub, body: JSON.parse(body) }); };
  const now = new Date("2026-12-07T18:05:00Z"); // 19:05 in Lagos
  const subs = [
    { _id: "a", userId: "u1", endpoint: "https://push.example/a", keys: { p256dh: "x", auth: "y" }, lastSentDay: null },
    { _id: "b", userId: "u2", endpoint: "https://push.example/b", keys: { p256dh: "x", auth: "y" }, lastSentDay: null },
  ];
  const updates = [];
  const PushSubscription = {
    find: () => ({ lean: async () => subs.filter((s) => s.lastSentDay !== "2026-12-07") }),
    updateOne: async (q, u) => { updates.push([q, u]); const s = subs.find((x) => x._id === q._id); if (s && u.$set.lastSentDay) s.lastSentDay = u.$set.lastSentDay; },
    updateMany: async (q, u) => { for (const s of subs) if (q._id.$in.includes(s._id)) s.lastSentDay = u.$set.lastSentDay; },
    deleteOne: async () => {},
  };
  const results = { u1: [new Date("2026-12-07T08:00:00Z")], u2: [new Date("2026-12-06T10:00:00Z"), new Date("2026-12-05T10:00:00Z")] };
  const TestResult = { find: (q) => ({ lean: async () => (results[q.userId] || []).map((createdAt) => ({ createdAt })) }) };
  const first = await runDailyReminders({ PushSubscription, TestResult }, { now });
  assert.equal(first.sent, 1);
  assert.equal(first.skippedPractised, 1);
  assert.match(sent[0].body.title, /2-day streak/);
  const second = await runDailyReminders({ PushSubscription, TestResult }, { now });
  assert.equal(second.sent, 0);
  webpush.sendNotification = realSend;
});
