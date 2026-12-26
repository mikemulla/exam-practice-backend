const crypto = require("crypto");
const { rewardInvite, shortName } = require("./invites");

const CHALLENGE_HOURS = 48;
const MAX_ATTEMPTS = 100;
const MAX_QUESTIONS = 100;
const CHALLENGE_MODES = ["subject", "topic", "random", "short"]; // tests that can be sent as a challenge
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

// The phone notification the challenge's creator gets when a classmate finishes it.
function challengeMessage({ takerName, score, total, creatorScore, creatorTotal, topic, code, count = 1 }) {
  const who = String(takerName || "A classmate").split(" ")[0];
  const on = topic || "your test";
  const share = (s, t) => Number(s || 0) / (Number(t) || 1);
  const diff = share(score, total) - share(creatorScore, creatorTotal);
  const base = { url: `/c/${code}`, tag: `bambo-challenge-${code}-${count}` };
  if (diff > 0) return { ...base, title: `⚔️ ${who} beat your challenge`, body: `${who} got ${score}/${total}, you got ${creatorScore}/${creatorTotal} on ${on}. Tap for a rematch.` };
  if (diff < 0) return { ...base, title: `🏆 You beat ${who}`, body: `${who} got ${score}/${total} on ${on}, you got ${creatorScore}/${creatorTotal}. Tap to see the breakdown.` };
  return { ...base, title: `🤝 ${who} drew with you`, body: `You both got ${creatorScore}/${creatorTotal} on ${on}. Tap to see the breakdown.` };
}

// Save a finished challenge attempt (once per student) and tell the creator.
async function recordAttempt({ Challenge, User, notify = null }, { userId, session, resultId, score, total, graded, at }) {
  const challenge = await Challenge.findById(session.challengeId).select("code creatorId score total subjectName topicName questionIds attempts.userId");
  if (!challenge) return null;
  const already = (challenge.attempts || []).some((a) => String(a.userId) === String(userId));
  const user = await User.findById(userId).select("fullName").lean();
  const saved = await Challenge.updateOne(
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
  const added = !already && (saved?.modifiedCount ?? 1) > 0;
  if (added && notify && challenge.creatorId) {
    const payload = challengeMessage({
      takerName: user?.fullName, score, total, creatorScore: challenge.score, creatorTotal: challenge.total,
      topic: challenge.topicName || challenge.subjectName, code: challenge.code, count: (challenge.attempts || []).length + 1,
    });
    // Don't make the student wait for the notification to go out.
    Promise.resolve().then(() => notify(challenge.creatorId, payload)).catch((error) => console.error("Challenge notification failed:", error.message));
  }
  return { code: challenge.code };
}

// Runs after every saved test result: pays invite rewards and records challenge scores.
function createAfterResult({ User, Badge, Challenge, notify = null }) {
  return async ({ userId, session, resultId, score, total, graded, at }) => {
    const extra = {};
    const reward = await rewardInvite({ User, Badge }, userId, at).catch((error) => {
      console.error("Invite reward failed:", error);
      return null;
    });
    if (reward) extra.inviteReward = reward;
    if (session?.challengeId) {
      const challenge = await recordAttempt({ Challenge, User, notify }, { userId, session, resultId, score, total, graded, at });
      if (challenge) extra.challenge = challenge;
    }
    return extra;
  };
}

module.exports = {
  CHALLENGE_HOURS, MAX_ATTEMPTS, MAX_QUESTIONS, CHALLENGE_MODES,
  makeChallengeCode, cleanChallengeCode, gridFor, recordAttempt, createAfterResult, challengeMessage,
};
