// Until when a student has paid to remove ads (null if they haven't). The same payment also lifts
// the limit on what they can save for offline. Once the live key is in, test payments don't count.
async function adFreeUntil({ Payment, userId, testMode = false, at = new Date() }) {
  const filter = { user: userId, status: "success", purpose: { $ne: "ai_credits" } };
  if (!testMode) filter.mode = { $ne: "test" };
  const p = await Payment.findOne(filter).sort({ grantedUntil: -1 }).select("grantedUntil").lean();
  return p?.grantedUntil && new Date(p.grantedUntil) > at ? new Date(p.grantedUntil) : null;
}

module.exports = { adFreeUntil };
