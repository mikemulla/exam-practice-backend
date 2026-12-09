const express = require("express");
const mongoose = require("mongoose");
const { verifyAdminToken } = require("../middleware/authMiddleware");
const { shortName, INVITE_BONUS, INVITER_CAP } = require("../utils/invites");

const DAY = 24 * 60 * 60 * 1000;
const LAGOS = 60 * 60 * 1000; // UTC+1, for day boundaries
const dayKey = (date) => new Date(new Date(date).getTime() + LAGOS).toISOString().slice(0, 10);
const MAX_BONUS = 1000;

// Admin: how invites and challenges are doing, and students' AI tutor bonus.
function createAdminGrowthRouter({ User, Challenge, authenticate = verifyAdminToken, now = () => new Date() }) {
  const router = express.Router();
  router.use(authenticate);

  router.get("/", async (req, res) => {
    try {
      const at = now();
      const since30 = new Date(at.getTime() - 30 * DAY);
      const since7 = new Date(at.getTime() - 7 * DAY);
      const [invited, holders, bonusSum, challenges, challengesAllTime] = await Promise.all([
        User.find({ invitedBy: { $ne: null } }).select("fullName email level invitedBy inviteRewardedAt createdAt").sort({ createdAt: -1 }).limit(5000).lean(),
        User.find({ tutorBonus: { $gt: 0 } }).select("fullName email level tutorBonus").sort({ tutorBonus: -1 }).limit(50).lean(),
        User.aggregate([{ $match: { tutorBonus: { $gt: 0 } } }, { $group: { _id: null, total: { $sum: "$tutorBonus" }, people: { $sum: 1 } } }]),
        Challenge.find({ createdAt: { $gte: since30 } }).select("code creatorName subjectName topicName level score total attempts createdAt expiresAt").sort({ createdAt: -1 }).limit(2000).lean(),
        Challenge.countDocuments({}),
      ]);

      // Invites, grouped by the student who sent them.
      const byInviter = new Map();
      for (const u of invited) {
        const key = String(u.invitedBy);
        const row = byInviter.get(key) || { joined: 0, firstTest: 0, last: null };
        row.joined += 1;
        if (u.inviteRewardedAt) row.firstTest += 1;
        if (!row.last || u.createdAt > row.last) row.last = u.createdAt;
        byInviter.set(key, row);
      }
      const inviterIds = [...byInviter.keys()].filter((id) => mongoose.isValidObjectId(id));
      const inviterDocs = inviterIds.length
        ? await User.find({ _id: { $in: inviterIds } }).select("fullName email level tutorBonus").lean()
        : [];
      const inviterById = new Map(inviterDocs.map((u) => [String(u._id), u]));
      const inviters = [...byInviter.entries()]
        .map(([id, row]) => {
          const u = inviterById.get(id) || {};
          return {
            id, name: u.fullName || "(deleted student)", email: u.email || "", level: u.level || null,
            joined: row.joined, firstTest: row.firstTest, lastJoinAt: row.last,
            bonusEarned: Math.min(row.firstTest, INVITER_CAP) * INVITE_BONUS, tutorBonus: u.tutorBonus || 0,
          };
        })
        .sort((a, b) => b.firstTest - a.firstTest || b.joined - a.joined)
        .slice(0, 25);

      const recent = invited.slice(0, 30).map((u) => ({
        id: String(u._id),
        name: u.fullName,
        email: u.email,
        level: u.level || null,
        joinedAt: u.createdAt,
        firstTestAt: u.inviteRewardedAt || null,
        inviterName: inviterById.get(String(u.invitedBy))?.fullName || "(deleted student)",
      }));

      // Challenges sent and answered per day, last 14 days (Lagos time).
      const days = [];
      for (let i = 0; i < 14; i += 1) days.push({ day: dayKey(at.getTime() - i * DAY), sent: 0, taken: 0 });
      const dayRow = new Map(days.map((d) => [d.day, d]));
      let attempts30 = 0;
      for (const c of challenges) {
        const sent = dayRow.get(dayKey(c.createdAt));
        if (sent) sent.sent += 1;
        for (const a of c.attempts || []) {
          attempts30 += 1;
          const taken = a.at && dayRow.get(dayKey(a.at));
          if (taken) taken.taken += 1;
        }
      }
      const topChallenges = challenges
        .filter((c) => (c.attempts || []).length > 0)
        .sort((a, b) => b.attempts.length - a.attempts.length || new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, 10)
        .map((c) => ({
          code: c.code,
          creatorName: shortName(c.creatorName),
          subjectName: c.subjectName || "",
          topicName: c.topicName || "",
          level: c.level || null,
          score: c.score,
          total: c.total,
          takers: c.attempts.length,
          bestTaker: c.attempts.reduce((best, a) => (!best || a.score > best.score ? a : best), null)?.name || null,
          createdAt: c.createdAt,
          expired: new Date(c.expiresAt).getTime() <= at.getTime(),
        }));

      res.json({
        reward: INVITE_BONUS,
        totals: {
          invitedJoined: invited.length,
          invitedFirstTest: invited.filter((u) => u.inviteRewardedAt).length,
          joinedLast7: invited.filter((u) => new Date(u.createdAt) >= since7).length,
          challengesSent30: challenges.length,
          challengeAttempts30: attempts30,
          challengesAllTime,
          bonusOutstanding: bonusSum?.[0]?.total || 0,
          bonusHolders: bonusSum?.[0]?.people || 0,
        },
        inviters,
        recent,
        days,
        topChallenges,
        bonusHolders: holders.map((u) => ({ id: String(u._id), name: u.fullName, email: u.email, level: u.level || null, tutorBonus: u.tutorBonus })),
      });
    } catch (error) {
      console.error("Admin growth error:", error);
      res.status(500).json({ message: "Couldn't load invite and challenge numbers" });
    }
  });

  // Set (or remove) a student's bonus AI tutor questions.
  router.put("/bonus/:userId", async (req, res) => {
    try {
      const { userId } = req.params;
      const value = Number(req.body?.tutorBonus);
      if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ message: "Invalid student" });
      if (!Number.isInteger(value) || value < 0 || value > MAX_BONUS) {
        return res.status(400).json({ message: `Enter a whole number from 0 to ${MAX_BONUS}.` });
      }
      const user = await User.findOneAndUpdate({ _id: userId }, { $set: { tutorBonus: value } }, { new: true });
      if (!user) return res.status(404).json({ message: "Student not found" });
      res.json({ id: String(user._id), name: user.fullName, tutorBonus: user.tutorBonus });
    } catch (error) {
      console.error("Admin bonus error:", error);
      res.status(500).json({ message: "Couldn't change the bonus" });
    }
  });

  return router;
}

function createDefaultAdminGrowthRouter() {
  return createAdminGrowthRouter({ User: require("../models/User"), Challenge: require("../models/Challenge") });
}

module.exports = { createAdminGrowthRouter, createDefaultAdminGrowthRouter };
