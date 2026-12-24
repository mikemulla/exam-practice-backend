const express = require("express");
const { verifyAdminToken, verifyUserToken } = require("../middleware/authMiddleware");

const DAY = 24 * 60 * 60 * 1000;
const MIN_AGE = 3 * DAY; // let new students look around first
const ASK_AGAIN = 60 * DAY; // after an answer, or two "Not now"s in a row
const SNOOZE = 14 * DAY;
const OPTIONS = ["fine", "missing", "unlike", "wrong", "slow", "ads", "confusing", "time", "other"];
const ms = (d) => (d ? new Date(d).getTime() : 0);

/** Should this student see the survey now? `latest` = their last two rows, newest first. */
function isDue({ user, latest, now }) {
  if (!user || now.getTime() - ms(user.createdAt) < MIN_AGE) return false;
  const [last, before] = latest;
  if (!last) return true;
  const age = now.getTime() - ms(last.at);
  if (last.answer) return age >= ASK_AGAIN;
  const twice = before && !before.answer && ms(last.at) - ms(before.at) < ASK_AGAIN;
  return age >= (twice ? ASK_AGAIN : SNOOZE);
}

function createSurveyRouter({ User, SurveyResponse, CheckInSetting, SupportChat, now = () => new Date() }) {
  const router = express.Router();
  const isOn = async () => (await CheckInSetting.findOne({ key: "survey" }).lean())?.on !== false; // on unless an admin turned it off
  const lastTwo = (userId) => SurveyResponse.find({ userId }).sort({ at: -1 }).limit(2).lean();
  const fail = (res, error, message) => {
    console.error("Survey error:", error);
    res.status(500).json({ message });
  };

  router.get("/me", verifyUserToken, async (req, res) => {
    try {
      if (!(await isOn())) return res.json({ show: false });
      const [user, latest] = await Promise.all([User.findById(req.userId).select("createdAt").lean(), lastTwo(req.userId)]);
      res.json({ show: isDue({ user, latest, now: now() }) });
    } catch (error) {
      fail(res, error, "Couldn't load the survey");
    }
  });

  router.post("/me", verifyUserToken, async (req, res) => {
    const later = req.body?.later === true;
    const answer = later ? null : String(req.body?.answer || "");
    if (!later && !OPTIONS.includes(answer)) return res.status(400).json({ message: "Choose one of the options." });
    const note = !later && typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    try {
      const [user, [last]] = await Promise.all([User.findById(req.userId).select("level").lean(), lastTwo(req.userId)]);
      if (!user) return res.status(404).json({ message: "Student not found" });
      // A double tap, or two phones, still counts as one answer.
      const recent = last && now().getTime() - ms(last.at) < DAY;
      if (recent && (last.answer || later)) {
        if (!later) await SurveyResponse.updateOne({ _id: last._id }, { $set: { answer, note } });
      } else {
        await SurveyResponse.create({ userId: req.userId, answer, note, level: user.level || null, at: now() });
      }
      res.json({ ok: true });
    } catch (error) {
      fail(res, error, "Couldn't save your answer. Please try again.");
    }
  });

  router.get("/admin", verifyAdminToken, async (_req, res) => {
    try {
      const since = new Date(now().getTime() - 90 * DAY);
      const [on, rows] = await Promise.all([
        isOn(),
        SurveyResponse.find({ at: { $gte: since } }).sort({ at: -1 }).limit(5000).populate("userId", "fullName").lean(),
      ]);
      const answered = rows.filter((r) => r.answer);
      const counts = Object.fromEntries(OPTIONS.map((o) => [o, 0]));
      for (const r of answered) if (r.answer in counts) counts[r.answer] += 1;
      const latest = [...answered.filter((r) => r.note), ...answered.filter((r) => !r.note)].slice(0, 30);
      const asked = latest.filter((r) => r.followUpAt && r.userId);
      const chats = asked.length ? await SupportChat.find({ user: { $in: asked.map((r) => r.userId._id) } }).select("user messages").lean() : [];
      const chatOf = new Map(chats.map((c) => [String(c.user), c]));
      const row = (r) => {
        const chat = r.followUpAt && r.userId ? chatOf.get(String(r.userId._id)) : null;
        return {
          id: String(r._id), name: r.userId?.fullName || "Deleted account", level: r.level, answer: r.answer, note: r.note || "", at: r.at,
          canFollowUp: Boolean(r.userId), followUpAt: r.followUpAt || null, chatId: chat ? String(chat._id) : null,
          replied: Boolean(chat?.messages?.some((m) => m.from === "student" && ms(m.at) > ms(r.followUpAt))),
        };
      };
      res.json({ on, counts, answered: answered.length, later: rows.length - answered.length, latest: latest.map(row) });
    } catch (error) {
      fail(res, error, "Couldn't load the survey");
    }
  });

  // Dr. Bo leaves the student a message in their chat. They see it the next time they open Bambo.
  router.post("/admin/:id/follow-up", verifyAdminToken, async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) return res.status(400).json({ message: "Write a message first." });
    if (text.length > 1000) return res.status(400).json({ message: "Keep the message under 1,000 characters." });
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(404).json({ message: "Answer not found" });
    const at = now();
    let claimed = null;
    try {
      // Claim it first, so a double click can't send two messages.
      claimed = await SurveyResponse.findOneAndUpdate({ _id: req.params.id, followUpAt: null }, { $set: { followUpAt: at } }).lean();
      if (!claimed) return res.status(409).json({ message: "Dr. Bo has already messaged this student, or the answer was removed." });
      if (!(await User.findById(claimed.userId).select("_id").lean())) return res.status(404).json({ message: "This account was deleted." });
      let chat = await SupportChat.findOne({ user: claimed.userId }).select("_id").lean();
      if (!chat) {
        try {
          chat = await SupportChat.create({ user: claimed.userId, status: "ai", messages: [], lastMessageAt: at });
        } catch (error) {
          if (error.code !== 11000) throw error;
          chat = await SupportChat.findOne({ user: claimed.userId }).select("_id").lean();
        }
      }
      await SupportChat.updateOne({ _id: chat._id }, {
        $push: { messages: { $each: [{ from: "ai", text, at, pose: "wave" }], $slice: -300 } },
        $set: { lastMessageAt: at, lastFrom: "ai" },
        $inc: { studentUnread: 1 },
      });
      res.json({ ok: true, chatId: String(chat._id) });
    } catch (error) {
      if (claimed) await SurveyResponse.updateOne({ _id: claimed._id }, { $set: { followUpAt: null } }).catch(() => {});
      fail(res, error, "Couldn't send the message. Please try again.");
    }
  });

  router.put("/admin/switch", verifyAdminToken, async (req, res) => {
    if (typeof req.body?.on !== "boolean") return res.status(400).json({ message: "Choose on or off" });
    try {
      await CheckInSetting.updateOne({ key: "survey" }, { $set: { on: req.body.on } }, { upsert: true });
      res.json({ on: req.body.on });
    } catch (error) {
      fail(res, error, "Couldn't change the switch");
    }
  });

  return router;
}

const createDefaultSurveyRouter = () => createSurveyRouter({
  User: require("../models/User"),
  SurveyResponse: require("../models/SurveyResponse"),
  CheckInSetting: require("../models/CheckInSetting"),
  SupportChat: require("../models/SupportChat"),
});

module.exports = { createSurveyRouter, createDefaultSurveyRouter, isDue, OPTIONS };
