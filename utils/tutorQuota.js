const TutorQuota = require("../models/TutorQuota");
const { problem } = require("./tutor");
const { INVITE_BONUS } = require("./invites");
function limit(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, fallback) : fallback;
}
// Free AI credits a day, shared by the AI tutor and Bo on essays. TUTOR_USER_DAILY_LIMIT on Render can only lower it.
const FREE_DAILY = 5;
const dailyLimit = () => limit("TUTOR_USER_DAILY_LIMIT", FREE_DAILY);
const dayOf = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);

async function take(model, id, max, now) {
  try {
    const reserved = await model.findOneAndUpdate({ _id: id, count: { $lt: max } }, {
      $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 3 * 86400000) },
    }, { upsert: true, new: true, setDefaultsOnInsert: false });
    return Boolean(reserved);
  } catch (error) {
    if (error.code === 11000) return false; // the counter is full (the upsert lost the race)
    throw error;
  }
}

// `users` (the User model) is optional. When it's given and today's allowance is used up,
// one of the student's bonus credits (bought, or earned from invites) is used instead.
async function reserveTutorQuota(userId, now = new Date(), model = TutorQuota, users = null) {
  const minute = Math.floor(now.getTime() / 60000);
  const day = dayOf(now);
  const buckets = [
    [`user-minute:${userId}:${minute}`, 4, 60, "You're sending replies quickly. Please wait a minute and try again."],
    [`user-day:${userId}:${day}`, dailyLimit(), 3600, null],
    [`global-minute:${minute}`, limit("TUTOR_GLOBAL_RPM", 12), 60, "The tutor is busy right now. Please try again in a minute."],
    [`global-day:${day}`, limit("TUTOR_GLOBAL_DAILY_LIMIT", 400), 3600, "The tutor's allowance for today is used up. Please try again tomorrow."],
  ];
  // Atomic shared MongoDB counters work across server instances. Reservations
  // are conservative: failed calls still consume capacity; never auto-retry AI.
  let usedBonus = false;
  for (const [id, max, retryAfter, message] of buckets) {
    if (await take(model, id, max, now)) continue;
    if (message === null) {
      // Today's questions are used up: fall back to a bonus question if the student has one.
      const spent = users && await users.findOneAndUpdate({ _id: userId, tutorBonus: { $gt: 0 } }, { $inc: { tutorBonus: -1 } });
      if (spent) { usedBonus = true; continue; }
      throw Object.assign(problem(429, outOfCredits(max), retryAfter), { reason: "daily_limit" });
    }
    // A bonus question isn't lost when the tutor itself is busy.
    if (usedBonus) await users.updateOne({ _id: userId }, { $inc: { tutorBonus: 1 } }).catch(() => {});
    throw problem(429, message, retryAfter);
  }
}

// How many tutor questions the student has left: today's allowance and their bonus.
async function tutorAllowance(userId, bonus = 0, now = new Date(), model = TutorQuota) {
  const used = await model.findById(`user-day:${userId}:${dayOf(now)}`).select("count").lean().catch(() => null);
  const daily = dailyLimit();
  return { dailyLimit: daily, leftToday: Math.max(0, daily - Number(used?.count || 0)), bonus: Math.max(0, Number(bonus || 0)) };
}

// What a student sees when today's free credits and their bonus credits are all used.
function outOfCredits(max = dailyLimit()) {
  return `You've used today's ${max} free AI credits. Buy more on the AI credits page (they never expire), or invite a classmate and you both get ${INVITE_BONUS}.`;
}

module.exports = { reserveTutorQuota, tutorAllowance, take, outOfCredits, FREE_DAILY };
