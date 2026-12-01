// Students can study their own level and any earlier level in their course
// (for example a 500L student revising 200L–400L). Leaderboards stay per class.
const LEVELS = [100, 200, 300, 400, 500, 600];

function canAccessLevel(subjectLevel, userLevel) {
  return Number(subjectLevel) <= Number(userLevel);
}

function canAccessSubject(subject, user) {
  return Boolean(subject && user) && String(subject.courseId?._id || subject.courseId) === String(user.courseId) && canAccessLevel(subject.level, user.level);
}

/** Mongo filter for every level the student may open. */
function accessibleLevels(user) {
  return { $lte: Number(user.level) };
}

/** The level to list: the requested one if allowed, otherwise the student's own. */
function pickLevel(requested, user) {
  const n = Number(requested);
  return LEVELS.includes(n) && canAccessLevel(n, user.level) ? n : Number(user.level);
}

const DAY = 24 * 60 * 60 * 1000;
const UNDO_DAYS = 7; // a student can step back down within a week of moving up
const COOLDOWN_DAYS = 60; // and can't move up again for two months

/**
 * Can this student change their own class to `target`?
 * Allowed: the next level up (once every 60 days), or undoing their last move within 7 days.
 * Returns { ok: true, undo } or { ok: false, message }.
 */
function levelChangeCheck(user, target, now = new Date()) {
  const current = Number(user.level);
  const next = Number(target);
  if (!LEVELS.includes(next)) return { ok: false, message: "Choose a valid level." };
  const changedAt = user.levelChangedAt ? new Date(user.levelChangedAt).getTime() : null;
  const since = changedAt === null ? Infinity : now.getTime() - changedAt;
  if (user.previousLevel && next === Number(user.previousLevel) && next < current) {
    if (since <= UNDO_DAYS * DAY) return { ok: true, undo: true };
    return { ok: false, message: "It's been more than a week since you moved up. Contact us if your class is wrong." };
  }
  if (next !== current + 100) return { ok: false, message: "You can only move up to the next level." };
  if (since < COOLDOWN_DAYS * DAY) return { ok: false, message: "You moved up recently. Contact us if your class is wrong." };
  return { ok: true, undo: false };
}

module.exports = { LEVELS, canAccessLevel, canAccessSubject, accessibleLevels, pickLevel, levelChangeCheck, UNDO_DAYS };
