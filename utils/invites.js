const crypto = require("crypto");

// Invite links: each student gets a short code such as ADA42 (bamboapp.me/join/ADA42).
// When a student who signed up with someone's code finishes their first test, both get
// INVITE_BONUS bonus AI credits. The inviter is rewarded for at most INVITER_MONTHLY_CAP
// friends in any 30 days, and INVITER_CAP friends in all (so fake sign-ups can't farm credits).
// The friend who joined always gets theirs. (Bonus was 20 until December 2026; credits already earned stay.)
const INVITE_BONUS = 3;
const INVITER_CAP = 25;
const INVITER_MONTHLY_CAP = 5;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const RECRUITER_AT = 3;
const RECRUITER_BADGE = {
  key: "recruiter",
  title: "Recruiter",
  icon: "🤝",
  description: `${RECRUITER_AT} classmates joined with your invite link`,
};
const CODE_PATTERN = /^[A-Z0-9]{3,12}$/;

function cleanCode(value) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return CODE_PATTERN.test(code) ? code : null;
}

function nameParts(fullName = "") {
  return String(fullName).trim().split(/\s+/).filter(Boolean).map((p) => p[0].toUpperCase() + p.slice(1));
}
// "Ada"
function firstName(fullName) {
  return nameParts(fullName)[0] || "A classmate";
}
// "Chidi O." (never the full surname, because these names are shown to other students)
function shortName(fullName) {
  const parts = nameParts(fullName);
  if (!parts.length) return "A classmate";
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0];
}
// "CO"
function initials(fullName) {
  const parts = nameParts(fullName);
  const letters = (parts.length > 1 ? [parts[0], parts[parts.length - 1]] : parts).map((p) => p[0]);
  return letters.join("").toUpperCase() || "B";
}

function makeInviteCode(fullName, attempt = 0, random = crypto.randomInt) {
  const letters = (nameParts(fullName)[0] || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3) || "BMB";
  const digits = attempt < 4 ? 2 : attempt < 8 ? 3 : 4;
  return letters + String(random(10 ** (digits - 1), 10 ** digits));
}

// Give the student an invite code if they don't have one yet, and return it.
async function ensureInviteCode(User, userId, fullName, existing) {
  if (existing) return existing;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const code = makeInviteCode(fullName, attempt);
    try {
      const updated = await User.findOneAndUpdate(
        { _id: userId, inviteCode: { $exists: false } },
        { $set: { inviteCode: code } },
        { new: true },
      );
      if (updated) return updated.inviteCode;
      const current = await User.findById(userId).select("inviteCode");
      if (current?.inviteCode) return current.inviteCode;
      return null;
    } catch (error) {
      if (error.code !== 11000) throw error; // someone else has this code: try another
    }
  }
  return null;
}

// How many friends of this inviter finished their first test in the last 30 days.
function rewardedSince(User, inviterId, now = new Date()) {
  return User.countDocuments({ invitedBy: inviterId, inviteRewardedAt: { $gte: new Date(now.getTime() - MONTH_MS) } });
}

// Called after a student's test result is saved. Pays the invite reward once, the first time.
// Returns { amount, inviterName } for the student who just finished, or null.
async function rewardInvite({ User, Badge }, userId, now = new Date()) {
  const invitee = await User.findOneAndUpdate(
    { _id: userId, invitedBy: { $ne: null }, inviteRewardedAt: null },
    { $set: { inviteRewardedAt: now }, $inc: { tutorBonus: INVITE_BONUS } },
    { new: true },
  );
  if (!invitee) return null;
  const inviterId = invitee.invitedBy;
  const rewarded = await User.countDocuments({ invitedBy: inviterId, inviteRewardedAt: { $ne: null } });
  const thisMonth = await rewardedSince(User, inviterId, now);
  if (rewarded <= INVITER_CAP && thisMonth <= INVITER_MONTHLY_CAP) {
    await User.updateOne({ _id: inviterId }, { $inc: { tutorBonus: INVITE_BONUS } });
  }
  if (rewarded >= RECRUITER_AT && Badge) {
    await Badge.updateOne(
      { userId: inviterId, key: RECRUITER_BADGE.key },
      { $setOnInsert: { userId: inviterId, ...RECRUITER_BADGE } },
      { upsert: true },
    ).catch(() => {});
  }
  const inviter = await User.findById(inviterId).select("fullName");
  return { amount: INVITE_BONUS, inviterName: firstName(inviter?.fullName) };
}

module.exports = {
  INVITE_BONUS, INVITER_CAP, INVITER_MONTHLY_CAP, RECRUITER_AT, RECRUITER_BADGE,
  cleanCode, firstName, shortName, initials, makeInviteCode, ensureInviteCode, rewardInvite, rewardedSince,
};
