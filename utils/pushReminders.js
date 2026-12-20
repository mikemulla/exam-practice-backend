// Daily reminder notifications (web push).
// At 7pm Lagos time, every student who turned reminders on and has not practised today
// gets one notification, mentioning their streak if they have one.
// Students with a study plan hear about the plan instead: until today's plan is finished
// (even if they practised), and not at all once it's finished.
// Needs VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT in the environment.

const webpush = require("web-push");

const REMINDER_HOUR = 19; // Lagos time
const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Lagos is UTC+1 all year (no daylight saving)

function pushConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
}

let configuredWith = null;
function ensureVapid() {
  if (!pushConfigured()) return false;
  const key = process.env.VAPID_PUBLIC_KEY + process.env.VAPID_SUBJECT;
  if (configuredWith !== key) {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    configuredWith = key;
  }
  return true;
}

const lagosDay = (date) => new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const lagosHour = (date) => new Date(date.getTime() + LAGOS_OFFSET_MS).getUTCHours();
const isReminderWindow = (date) => lagosHour(date) === REMINDER_HOUR;

// Same rule as the dashboard streak (UTC days with at least one finished test).
function streakFrom(dayKeys, now) {
  const days = new Set(dayKeys);
  const cursor = new Date(now);
  if (!days.has(cursor.toISOString().slice(0, 10))) cursor.setUTCDate(cursor.getUTCDate() - 1);
  let streak = 0;
  while (days.has(cursor.toISOString().slice(0, 10))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

const PLAIN = [
  "Ten minutes of questions today keeps exam week calm.",
  "A short practice now beats a long night before the exam.",
  "Pick one topic and answer a few questions. That's today done.",
];

function reminderMessage(streak, now) {
  if (streak > 0) {
    return {
      title: `Keep your 🔥 ${streak}-day streak`,
      body: "You haven't practised yet today. A quick test before midnight keeps it going.",
      url: "/user-dashboard",
      tag: "bambo-daily",
    };
  }
  const pick = PLAIN[Number(lagosDay(now).slice(-2)) % PLAIN.length];
  return { title: "Time for a quick practice", body: pick, url: "/user-dashboard", tag: "bambo-daily" };
}

// plan: { examName, daysLeft, total, left, next } from the study planner.
function planMessage(plan) {
  const days = plan.daysLeft === 1 ? "1 day" : `${plan.daysLeft} days`;
  const started = plan.left < plan.total;
  return {
    title: started ? `Nearly there: ${plan.left} of ${plan.total} tasks left today` : `Today's plan: ${plan.total} task${plan.total === 1 ? "" : "s"}`,
    body: `${days} to ${plan.examName}.${plan.next ? ` Next: ${plan.next}.` : ""}`,
    url: "/study-plan",
    tag: "bambo-daily",
  };
}

async function sendTo(sub, payload, PushSubscription) {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
      JSON.stringify(payload),
      { TTL: 4 * 60 * 60 },
    );
    return "sent";
  } catch (error) {
    // 404 and 410 mean the browser has dropped this subscription for good.
    if (error?.statusCode === 404 || error?.statusCode === 410) {
      await PushSubscription.deleteOne({ _id: sub._id });
      return "removed";
    }
    const failures = Number(sub.failures || 0) + 1;
    if (failures >= 5) await PushSubscription.deleteOne({ _id: sub._id });
    else await PushSubscription.updateOne({ _id: sub._id }, { $set: { failures } });
    return "failed";
  }
}

// Sends today's reminders. Safe to call more than once a day: each browser gets at most one.
async function runDailyReminders({ PushSubscription, TestResult, planFor = null }, { now = new Date() } = {}) {
  const stats = { considered: 0, sent: 0, skippedPractised: 0, removed: 0, failed: 0 };
  if (!ensureVapid()) return { ...stats, note: "Push is not configured" };
  const today = lagosDay(now);
  const subs = await PushSubscription.find({ lastSentDay: { $ne: today } }).lean();
  const byUser = new Map();
  for (const s of subs) {
    const key = String(s.userId);
    if (!byUser.has(key)) byUser.set(key, []);
    byUser.get(key).push(s);
  }
  // Lagos midnight today, as a UTC instant.
  const startOfToday = new Date(Date.parse(`${today}T00:00:00Z`) - LAGOS_OFFSET_MS);
  const since = new Date(now.getTime() - 400 * 24 * 60 * 60 * 1000);
  for (const [userId, list] of byUser) {
    stats.considered += list.length;
    const results = await TestResult.find({ userId, createdAt: { $gte: since } }, { createdAt: 1 }).lean();
    const practisedToday = results.some((r) => new Date(r.createdAt) >= startOfToday);
    const plan = planFor ? await planFor(userId, now).catch(() => null) : null;
    if (plan ? plan.left === 0 : practisedToday) {
      stats.skippedPractised += list.length;
      await PushSubscription.updateMany({ _id: { $in: list.map((s) => s._id) } }, { $set: { lastSentDay: today } });
      continue;
    }
    const streak = streakFrom(results.map((r) => new Date(r.createdAt).toISOString().slice(0, 10)), now);
    const payload = plan ? planMessage(plan) : reminderMessage(streak, now);
    for (const sub of list) {
      const outcome = await sendTo(sub, payload, PushSubscription);
      if (outcome === "sent") {
        stats.sent += 1;
        await PushSubscription.updateOne({ _id: sub._id }, { $set: { lastSentDay: today, failures: 0 } });
      } else if (outcome === "removed") stats.removed += 1;
      else stats.failed += 1;
    }
  }
  return stats;
}

// One notification to every browser of one student (only students who turned notifications on).
async function sendToUser({ PushSubscription }, userId, payload) {
  if (!ensureVapid()) return { sent: 0, note: "Push is not configured" };
  const subs = await PushSubscription.find({ userId }).lean();
  let sent = 0;
  for (const sub of subs) {
    if ((await sendTo(sub, payload, PushSubscription)) === "sent") sent += 1;
  }
  return { sent };
}

// The "send me a test" button.
async function sendTest({ PushSubscription }, userId) {
  return sendToUser({ PushSubscription }, userId, { title: "Reminders are on", body: "You'll hear from Bambo at 7pm on days you haven't practised.", url: "/user-dashboard", tag: "bambo-test" });
}

module.exports = { pushConfigured, runDailyReminders, sendTest, sendToUser, isReminderWindow, lagosDay, streakFrom, reminderMessage, planMessage };
