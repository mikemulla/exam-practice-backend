// Tracks when students were last active, for the admin "who's online" views.
// Writes are throttled to at most one per student per minute.

const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Africa/Lagos is UTC+1 all year
const TOUCH_EVERY_MS = 60 * 1000;
const RECHECK_REVOKE_MS = 60 * 1000;
const ONLINE_MS = 5 * 60 * 1000;

function dayKey(date = new Date()) {
  return new Date(new Date(date).getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

function lagosMidnight(now = new Date()) {
  const key = dayKey(now);
  return new Date(Date.parse(`${key}T00:00:00Z`) - LAGOS_OFFSET_MS);
}

function deviceFrom(userAgent = "") {
  const ua = String(userAgent);
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return "tablet";
  if (/Mobi|iPhone|iPod|Android|BlackBerry|Opera Mini|IEMobile/i.test(ua)) return "phone";
  return ua ? "computer" : null;
}

function areaFrom(url = "") {
  const path = String(url).split("?")[0];
  if (path.includes("/tutor")) return "tutor";
  if (path.startsWith("/api/tests")) return "test";
  if (path.startsWith("/api/quick-reviews")) return "review";
  if (path.startsWith("/api/leaderboard")) return "leaderboard";
  if (path.startsWith("/api/results")) return "results";
  return "app";
}

function statusOf(user, now = new Date(), { hasTests = true } = {}) {
  const t = now.getTime();
  const seen = user.lastSeenAt ? new Date(user.lastSeenAt).getTime() : null;
  if (seen && t - seen <= ONLINE_MS) return "online";
  if (seen && seen >= lagosMidnight(now).getTime()) return "today";
  if (seen && t - seen <= 7 * 864e5) return "week";
  if (seen && t - seen <= 30 * 864e5) return "month";
  if (seen) return "inactive";
  return hasTests ? "inactive" : "never";
}

/**
 * Returns a function (req, decodedToken) => true | false | Promise<boolean>.
 * false means the token was revoked ("log out of all devices").
 */
function createActivityHook({ User, UserActivityDay, now = () => new Date() }) {
  const cache = new Map(); // userId -> { touchedAt, area, revokedAt, checkedAt }

  function touch(userId, req, entry, at) {
    const area = areaFrom(req.originalUrl || req.url);
    if (entry.touchedAt && at - entry.touchedAt < TOUCH_EVERY_MS && entry.area === area) return;
    entry.touchedAt = at;
    entry.area = area;
    const when = new Date(at);
    const set = { lastSeenAt: when, lastSeenEstimated: false, lastArea: area };
    const device = deviceFrom(req.headers && req.headers["user-agent"]);
    if (device) set.lastDevice = device;
    User.updateOne({ _id: userId }, { $set: set })
      .then(() => {
        if (!entry.day || entry.day !== dayKey(when)) {
          entry.day = dayKey(when);
          return User.findById(userId).select("courseId level").lean().then((u) =>
            UserActivityDay.updateOne(
              { userId, day: entry.day },
              { $setOnInsert: { userId, day: entry.day, courseId: u?.courseId || null, level: u?.level || null } },
              { upsert: true },
            ),
          );
        }
        return null;
      })
      .catch((error) => console.error("Activity tracking failed:", error.message));
  }

  function decide(entry, decoded) {
    if (!entry.revokedAt) return true;
    const issuedAt = (decoded.iat || 0) * 1000;
    return issuedAt >= entry.revokedAt - 1000;
  }

  const hook = (req, decoded) => {
    const userId = String(decoded.userId);
    const at = now().getTime();
    let entry = cache.get(userId);
    if (entry && at - entry.checkedAt < RECHECK_REVOKE_MS) {
      if (!decide(entry, decoded)) return false;
      touch(userId, req, entry, at);
      return true;
    }
    return User.findById(userId)
      .select("sessionsRevokedAt")
      .lean()
      .then((u) => {
        entry = entry || {};
        entry.checkedAt = at;
        entry.revokedAt = u?.sessionsRevokedAt ? new Date(u.sessionsRevokedAt).getTime() : null;
        cache.set(userId, entry);
        if (!u) return true; // let the route answer "not found" as before
        if (!decide(entry, decoded)) return false;
        touch(userId, req, entry, at);
        return true;
      })
      .catch(() => true); // never lock students out because tracking failed
  };
  hook.forget = (userId) => cache.delete(String(userId));
  return hook;
}

// One-off: give students who used the app before tracking began a "last seen"
// from their most recent test, so they aren't shown as "never came back".
async function backfillLastSeen({ User, TestResult }) {
  const missing = await User.countDocuments({ lastSeenAt: null });
  if (!missing) return 0;
  const latest = await TestResult.aggregate([{ $group: { _id: "$userId", last: { $max: "$createdAt" } } }]);
  const ops = latest
    .filter((row) => row._id && row.last)
    .map((row) => ({
      updateOne: { filter: { _id: row._id, lastSeenAt: null }, update: { $set: { lastSeenAt: row.last, lastSeenEstimated: true } } },
    }));
  if (!ops.length) return 0;
  const result = await User.bulkWrite(ops, { ordered: false });
  return result.modifiedCount || 0;
}

module.exports = { dayKey, lagosMidnight, deviceFrom, areaFrom, statusOf, createActivityHook, backfillLastSeen, ONLINE_MS };
