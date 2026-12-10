// Limits for clerking practice, kept apart from the AI tutor's questions.
// Uses the same shared MongoDB counters as the tutor, so they hold across server instances.
const TutorQuota = require("../models/TutorQuota");
const { take } = require("../utils/tutorQuota");

const num = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
const LIMITS = {
  casesPerDay: () => num("CLERKING_DAILY_CASES", 2), // new cases a student can start each day
  messagesPerCase: () => num("CLERKING_MESSAGES_PER_CASE", 80),
  userPerMinute: () => num("CLERKING_USER_PER_MINUTE", 12),
  globalPerMinute: () => num("CLERKING_GLOBAL_PER_MINUTE", 60),
  globalPerDay: () => num("CLERKING_GLOBAL_DAILY_LIMIT", 1500),
};
// Lagos day (UTC+1), so "today" ends at midnight for students.
const lagosDay = (now) => new Date(now.getTime() + 3600000).toISOString().slice(0, 10);

function problem(status, message, reason) {
  return Object.assign(new Error(message), { status, reason });
}

async function casesLeftToday(userId, now = new Date(), model = TutorQuota) {
  const used = await model.findById(`clerk-cases:${userId}:${lagosDay(now)}`).select("count").lean().catch(() => null);
  return Math.max(0, LIMITS.casesPerDay() - Number(used?.count || 0));
}

async function reserveCase(userId, now = new Date(), model = TutorQuota) {
  if (!(await take(model, `clerk-cases:${userId}:${lagosDay(now)}`, LIMITS.casesPerDay(), now))) {
    throw problem(429, `You've started ${LIMITS.casesPerDay()} cases today. Finish one you've started, or come back tomorrow.`, "daily_cases");
  }
}

async function reserveMessage(userId, now = new Date(), model = TutorQuota) {
  const minute = Math.floor(now.getTime() / 60000);
  if (!(await take(model, `clerk-user-minute:${userId}:${minute}`, LIMITS.userPerMinute(), now))) {
    throw problem(429, "You're asking very fast. Wait a few seconds and ask again.", "slow_down");
  }
  if (!(await take(model, `clerk-global-minute:${minute}`, LIMITS.globalPerMinute(), now))) {
    throw problem(429, "Clerking practice is busy right now. Please try again in a minute.", "busy");
  }
  if (!(await take(model, `clerk-global-day:${lagosDay(now)}`, LIMITS.globalPerDay(), now))) {
    throw problem(429, "Clerking practice has reached today's limit. Please continue tomorrow.", "global_day");
  }
}

module.exports = { LIMITS, lagosDay, casesLeftToday, reserveCase, reserveMessage };
