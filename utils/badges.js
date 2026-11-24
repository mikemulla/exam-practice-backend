const mongoose = require("mongoose");
const TestResult = require("../models/TestResult");
const Badge = require("../models/Badge");

const BADGES = [
  {
    key: "first_test",
    title: "First Test Completed",
    icon: "🏁",
    description: "Completed your first practice test",
    check: ({ totalTests }) => totalTests >= 1,
  },
  {
    key: "hundred_questions",
    title: "100 Questions Answered",
    icon: "🧠",
    description: "Answered 100 questions",
    check: ({ totalQuestions }) => totalQuestions >= 100,
  },
  {
    key: "perfect_score",
    title: "Perfect Score",
    icon: "🎯",
    description: "Scored 100% in a test",
    check: ({ score, total, mode }) => !["retry", "mistakes", "review"].includes(mode) && total > 0 && score === total,
  },
];

async function unlockBadges({ userId, score, total, mode }) {
  const [totalTests, totalQuestionsRow, existingBadges] = await Promise.all([
    TestResult.countDocuments({ userId }),
    TestResult.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId) } },
      {
        $group: {
          _id: null,
          total: { $sum: "$total" },
        },
      },
    ]),
    Badge.find({ userId }),
  ]);

  const existingKeys = new Set(existingBadges.map((badge) => badge.key));

  const context = {
    score,
    total,
    mode,
    totalTests,
    totalQuestions: totalQuestionsRow?.[0]?.total || 0,
  };

  const unlocked = [];

  for (const badge of BADGES) {
    if (existingKeys.has(badge.key)) continue;

    if (badge.check(context)) {
      const created = await Badge.create({
        userId,
        key: badge.key,
        title: badge.title,
        icon: badge.icon,
        description: badge.description,
      });

      unlocked.push(created);
    }
  }

  return unlocked;
}

module.exports = { BADGES, unlockBadges };
