const TutorQuota = require("../models/TutorQuota");
const { problem } = require("./tutor");
function limit(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? Math.min(n, fallback) : fallback;
}
async function reserveTutorQuota(userId, now = new Date(), model = TutorQuota) {
  const minute = Math.floor(now.getTime() / 60000);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(now);
  const buckets = [
    [`user-minute:${userId}:${minute}`, 4, 60],
    [`user-day:${userId}:${day}`, limit("TUTOR_USER_DAILY_LIMIT", 20), 3600],
    [`global-minute:${minute}`, limit("TUTOR_GLOBAL_RPM", 12), 60],
    [`global-day:${day}`, limit("TUTOR_GLOBAL_DAILY_LIMIT", 400), 3600],
  ];
  // Atomic shared MongoDB counters work across server instances. Reservations
  // are conservative: failed calls still consume capacity; never auto-retry AI.
  for (const [id, max, retryAfter] of buckets) {
    try {
      const reserved = await model.findOneAndUpdate({ _id: id, count: { $lt: max } }, {
        $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + 3 * 86400000) },
      }, { upsert: true, new: true, setDefaultsOnInsert: false });
      if (!reserved) throw problem(429, "Your tutor allowance is currently used up. Please try again later.", retryAfter);
    } catch (error) {
      if (error.code === 11000) throw problem(429, "The tutor's current allowance is used up. Please try again later.", retryAfter);
      throw error;
    }
  }
}
module.exports = { reserveTutorQuota };
