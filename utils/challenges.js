const crypto = require("crypto");
const { rewardInvite, shortName } = require("./invites");

const CHALLENGE_HOURS = 48;
const MAX_ATTEMPTS = 100;
const MAX_QUESTIONS = 100;
const CHALLENGE_MODES = ["subject", "topic", "random"]; // tests that can be sent as a challenge
// No 0/O, 1/I/L: codes are often read aloud or typed from a screenshot.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function makeChallengeCode(random = crypto.randomInt, length = 5) {
  let code = "";
  for (let i = 0; i < length; i += 1) code += ALPHABET[random(ALPHABET.length)];
  return code;
}

function cleanChallengeCode(value) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[2-9A-Z]{4,8}$/.test(code) ? code : null;
}

// One character per challenge question, in the challenge's order: 1 right, 0 wrong, - skipped.
function gridFor(questionIds, answers) {
  const byId = new Map((answers || []).map((a) => [String(a.questionId), a]));
  return questionIds.map((id) => {
    const a = byId.get(String(id));
    if (!a || a.selectedAnswer === null || a.selectedAnswer === undefined) return "-";
    return a.selectedAnswer === a.correctAnswer ? "1" : "0";
  }).join("");
}

// Save a finished challenge attempt (once per student).
async function recordAttempt({ Challenge, User }, { userId, session, resultId, score, total, graded, at }) {
  const challenge = await Challenge.findById(session.challengeId).select("code questionIds attempts.userId");
  if (!challenge) return null;
  const user = await User.findById(userId).select("fullName").lean();
  await Challenge.updateOne(
    { _id: challenge._id, "attempts.userId": { $ne: userId } },
    {
      $push: {
        attempts: {
          userId,
          name: shortName(user?.fullName),
          score,
          total,
          grid: gridFor(challenge.questionIds, graded),
          resultId,
          at,
        },
      },
    },
  );
  return { code: challenge.code };
}

// Runs after every saved test result: pays invite rewards and records challenge scores.
function createAfterResult({ User, Badge, Challenge }) {
  return async ({ userId, session, resultId, score, total, graded, at }) => {
    const extra = {};
    const reward = await rewardInvite({ User, Badge }, userId, at).catch((error) => {
      console.error("Invite reward failed:", error);
      return null;
    });
    if (reward) extra.inviteReward = reward;
    if (session?.challengeId) {
      const challenge = await recordAttempt({ Challenge, User }, { userId, session, resultId, score, total, graded, at });
      if (challenge) extra.challenge = challenge;
    }
    return extra;
  };
}

module.exports = {
  CHALLENGE_HOURS, MAX_ATTEMPTS, MAX_QUESTIONS, CHALLENGE_MODES,
  makeChallengeCode, cleanChallengeCode, gridFor, recordAttempt, createAfterResult,
};
