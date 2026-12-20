const express = require("express");
const { verifyUserToken } = require("../middleware/authMiddleware");
const {
  INVITE_BONUS, INVITER_CAP, INVITER_MONTHLY_CAP, RECRUITER_AT, cleanCode, rewardedSince, firstName, shortName, initials, ensureInviteCode,
} = require("../utils/invites");
const { tutorAllowance } = require("../utils/tutorQuota");

function createInviteRouter({ User, allowance = tutorAllowance, authenticate = verifyUserToken }) {
  const router = express.Router();

  // My invite link, who joined with it, and my AI tutor questions.
  router.get("/me", authenticate, async (req, res) => {
    try {
      const me = await User.findById(req.userId).select("fullName inviteCode tutorBonus");
      if (!me) return res.status(404).json({ message: "User not found" });
      const code = await ensureInviteCode(User, me._id, me.fullName, me.inviteCode);
      const friends = await User.find({ invitedBy: me._id })
        .select("fullName createdAt inviteRewardedAt")
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      const rewarded = friends.filter((f) => f.inviteRewardedAt).length;
      const fresh = await User.findById(me._id).select("tutorBonus").lean();
      res.json({
        code,
        path: code ? `/join/${code}` : null,
        reward: INVITE_BONUS,
        recruiterAt: RECRUITER_AT,
        joined: friends.length,
        rewarded,
        bonusEarned: Math.min(rewarded, INVITER_CAP) * INVITE_BONUS,
        monthlyCap: INVITER_MONTHLY_CAP,
        rewardedThisMonth: await rewardedSince(User, me._id),
        friends: friends.map((f) => ({
          name: shortName(f.fullName),
          initials: initials(f.fullName),
          joinedAt: f.createdAt,
          rewardedAt: f.inviteRewardedAt || null,
        })),
        tutor: await allowance(String(me._id), fresh?.tutorBonus ?? me.tutorBonus),
      });
    } catch (error) {
      console.error("Invite summary error:", error);
      res.status(500).json({ message: "Couldn't load your invite link" });
    }
  });

  // Public: who sent this invite (first name only), for the join page.
  router.get("/:code", async (req, res) => {
    try {
      const code = cleanCode(req.params.code);
      const inviter = code ? await User.findOne({ inviteCode: code }).select("fullName").lean() : null;
      if (!inviter) return res.status(404).json({ message: "This invite link isn't valid. You can still create a free account." });
      res.json({ code, name: firstName(inviter.fullName), initials: initials(inviter.fullName), reward: INVITE_BONUS });
    } catch (error) {
      console.error("Invite lookup error:", error);
      res.status(500).json({ message: "Couldn't check this invite" });
    }
  });

  return router;
}

function createDefaultInviteRouter() {
  return createInviteRouter({ User: require("../models/User") });
}

module.exports = { createInviteRouter, createDefaultInviteRouter };
