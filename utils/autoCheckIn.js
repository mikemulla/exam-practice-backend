// Automatic check-in emails. Off until an admin switches them on (Admin → Student emails).
//
//   start    joined 2+ days ago, still no test      "Start with this one topic"
//   week     away 7 to 20 days                      weakest topic, one button straight to it
//   stopped  away 21 to 90 days                     "What stopped you?" with three one-tap answers
//
// Nobody gets more than one check-in in 7 days (an admin's own check-in counts too), each kind goes out
// at most once while a student is away, and nothing goes to students who turned Bambo emails off.
const jwt = require("jsonwebtoken");
const { unsubscribeToken } = require("./weeklyDigest");
const { dayKey } = require("./activity");

const DAY = 24 * 60 * 60 * 1000;
const GAP = 7 * DAY;
const DIGEST_GAP = 2 * DAY; // leave some room after the Sunday email
const DEFAULT_CAP = 40; // a day; spreads out the first few days and stays well inside Brevo's 300
const MIN_QUESTIONS = 5;
const PRACTICE_MODES = ["retry", "mistakes", "review"];
const AUTO_KINDS = ["start", "week", "stopped"];
const ANSWERS = {
  cost: "It costs too much (data or credits)",
  missing: "My topics aren't on Bambo",
  exams: "My exams are over",
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const appUrl = () => (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");
const ms = (d) => (d ? new Date(d).getTime() : 0);
const seenAt = (user) => ms(user.lastSeenAt) || ms(user.createdAt);

/** Which automatic email a student is due, or null. `history` = their earlier automatic check-ins. */
function kindFor({ user, hasTests, history = [], now }) {
  const t = now.getTime();
  if (user.weeklyDigest === false || !user.email) return null;
  if (t - ms(user.lastCheckInAt) < GAP || t - ms(user.lastDigestAt) < DIGEST_GAP) return null;
  if (history.some((h) => t - ms(h.sentAt) < GAP)) return null;
  const seen = seenAt(user);
  const away = Math.floor((t - seen) / DAY);
  const sentThisTime = (kind) => history.some((h) => h.kind === kind && ms(h.sentAt) > seen);
  if (!hasTests && away < 21 && t - ms(user.createdAt) >= 2 * DAY && !history.some((h) => h.kind === "start")) return "start";
  if (away >= 21 && away <= 90) return sentThisTime("stopped") ? null : "stopped";
  if (away >= 7 && away < 21) return sentThisTime("week") ? null : "week";
  return null;
}

const answerToken = (emailId) => jwt.sign({ checkIn: String(emailId), purpose: "checkin-answer" }, process.env.JWT_SECRET, { expiresIn: "120d" });
function verifyAnswerToken(token) {
  const decoded = jwt.verify(String(token || ""), process.env.JWT_SECRET);
  if (decoded.purpose !== "checkin-answer" || !/^[a-f0-9]{24}$/i.test(decoded.checkIn || "")) throw new Error("Invalid link");
  return decoded.checkIn;
}

/** topic = { id, name, avg? } */
function renderAutoCheckIn({ kind, user, topic = null, emailId }) {
  const base = appUrl();
  const firstName = String(user.fullName || "").trim().split(/\s+/)[0] || "there";
  const unsub = `${base}/email-preferences?token=${encodeURIComponent(unsubscribeToken(user._id))}`;
  const topicUrl = topic ? `${base}/test/topic/${topic.id}` : `${base}/user-dashboard`;
  let subject, paras, buttons;
  if (kind === "start") {
    subject = `Start with this one topic, ${firstName}`;
    paras = [
      "Welcome to Bambo. You haven't taken a test yet, so here's an easy place to begin.",
      `Try **${topic.name}**. It's a short test, and every question comes with an explanation, so it's fine if you haven't revised yet.`,
    ];
    buttons = [["Start this topic", topicUrl]];
  } else if (kind === "week") {
    subject = `${topic.name}: ready for another go?`;
    paras = [
      "It's been about a week since you were last on Bambo.",
      topic.avg != null
        ? `Your lowest score lately was ${topic.avg}% in **${topic.name}**. One more test, with the explanations, is a good way to bring it up.`
        : `A good one to come back to is **${topic.name}**. It's one short test, with an explanation for every question.`,
    ];
    buttons = [["Practise this topic", topicUrl]];
  } else {
    subject = `What stopped you, ${firstName}?`;
    paras = [
      "You haven't been on Bambo for a few weeks. That's fine, but we'd like to know why, so we can fix what we can.",
      "Tap the one that fits best. That's all, and there's no need to log in.",
    ];
    const token = encodeURIComponent(answerToken(emailId));
    buttons = Object.entries(ANSWERS).map(([key, label]) => [label, `${base}/email-preferences?type=checkin&a=${key}&token=${token}`]);
  }
  const survey = kind === "stopped";
  const rich = (p) => esc(p).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  const button = ([label, href]) => survey
    ? `<p style="margin:0 0 10px"><a href="${esc(href)}" style="display:block;background:#E6F1FB;border:1px solid #B5D4F4;color:#0E3D6E;text-decoration:none;font-weight:700;padding:13px 18px;border-radius:10px;font-size:15px">${esc(label)}</a></p>`
    : `<p style="margin:18px 0 0"><a href="${esc(href)}" style="display:inline-block;background:#185FA5;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;font-size:15px">${esc(label)}</a></p>`;
  const after = survey ? `<p style="margin:18px 0 0;font-size:14px;color:#334155">Ready to practise again? <a href="${esc(base)}/user-dashboard" style="color:#185FA5;font-weight:700">Open Bambo</a></p>` : "";
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#F6F7F9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F6F7F9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB">
<tr><td style="background:#0E3D6E;padding:18px 24px"><span style="display:inline-block;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;background:#185FA5;color:#fff;font-weight:800">B</span><span style="color:#fff;font-weight:700;font-size:17px;margin-left:10px;vertical-align:middle">A note from Bambo</span></td></tr>
<tr><td style="padding:24px"><p style="margin:0 0 14px;font-size:16px">Hi ${esc(firstName)},</p>${paras.map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155">${rich(p)}</p>`).join("")}${buttons.map(button).join("")}${after}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #E5E7EB;font-size:12px;line-height:1.6;color:#64748B">You get this because you have a Bambo account. <a href="${esc(unsub)}" style="color:#64748B">Turn off Bambo emails</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${firstName},`, "", ...paras.flatMap((p) => [p.replace(/\*\*/g, ""), ""]), ...buttons.map(([label, href]) => `${label}: ${href}`), "", `Turn off Bambo emails: ${unsub}`].join("\n");
  return { subject: subject.slice(0, 150), html, text, unsubscribeUrl: unsub };
}

/** Topics a class can practise, most-practised first. Cached for the length of one run. */
function classTopicLoader({ Subject, Topic, Question, TestResult }, now) {
  const cache = new Map();
  return (user) => {
    const key = `${user.courseId}|${user.level}`;
    if (!cache.has(key)) cache.set(key, (async () => {
      const subjects = await Subject.find({ courseId: user.courseId, level: user.level }).select("_id").lean();
      const subjectId = { $in: subjects.map((s) => s._id) };
      if (!subjects.length) return [];
      const [topics, counts] = await Promise.all([
        Topic.find({ subjectId }).select("name").lean(),
        Question.aggregate([{ $match: { subjectId } }, { $group: { _id: "$topicId", n: { $sum: 1 } } }]),
      ]);
      const enough = new Set(counts.filter((c) => c._id && c.n >= MIN_QUESTIONS).map((c) => String(c._id)));
      const usable = topics.filter((t) => enough.has(String(t._id)));
      if (!usable.length) return [];
      const used = await TestResult.aggregate([
        { $match: { topicId: { $in: usable.map((t) => t._id) }, createdAt: { $gte: new Date(now.getTime() - 90 * DAY) } } },
        { $group: { _id: "$topicId", n: { $sum: 1 } } },
      ]);
      const uses = new Map(used.map((u) => [String(u._id), u.n]));
      return usable.map((t) => ({ id: String(t._id), name: t.name, uses: uses.get(String(t._id)) || 0 })).sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
    })());
    return cache.get(key);
  };
}

/** The student's lowest-scoring topic from the last 90 days, if it's under 80% and still in their class. */
function weakestOf(results, topics) {
  const names = new Map(topics.map((t) => [t.id, t.name]));
  const by = new Map();
  for (const r of results) {
    const id = String(r.topicId || "");
    if (!names.has(id) || PRACTICE_MODES.includes(r.mode)) continue;
    const c = by.get(id) || { s: 0, t: 0 };
    c.s += Number(r.score) || 0;
    c.t += Number(r.total) || 0;
    by.set(id, c);
  }
  const low = [...by].filter(([, c]) => c.t >= 5).map(([id, c]) => ({ id, name: names.get(id), avg: Math.round((c.s / c.t) * 100) })).sort((a, b) => a.avg - b.avg)[0];
  return low && low.avg < 80 ? low : null;
}

/** Everyone due an email today: [{ user, kind, topic }]. Sends nothing. */
async function planCheckIns(deps, { now = new Date(), cap = Number(process.env.CHECKIN_DAILY_CAP) || DEFAULT_CAP } = {}) {
  const { User, TestResult, CheckInEmail } = deps;
  const before = (gap) => new Date(now.getTime() - gap);
  const users = await User.find({
    weeklyDigest: { $ne: false },
    createdAt: { $lte: before(2 * DAY) },
    $and: [
      { $or: [{ lastCheckInAt: null }, { lastCheckInAt: { $lte: before(GAP) } }] },
      { $or: [{ lastDigestAt: null }, { lastDigestAt: { $lte: before(DIGEST_GAP) } }] },
    ],
  }).select("fullName email courseId level weeklyDigest createdAt lastSeenAt lastCheckInAt lastDigestAt").lean();
  if (!users.length) return { list: [], waiting: 0 };
  const ids = users.map((u) => u._id);
  const [tested, sentRows] = await Promise.all([
    TestResult.distinct("userId", { userId: { $in: ids } }),
    CheckInEmail.find({ userId: { $in: ids }, auto: true }).select("userId kind sentAt").lean(),
  ]);
  const hasTests = new Set(tested.map(String));
  const history = new Map();
  for (const h of sentRows) history.set(String(h.userId), [...(history.get(String(h.userId)) || []), h]);
  // New students first, then the most recently seen: they're the likeliest to come back.
  const due = users
    .map((user) => ({ user, kind: kindFor({ user, hasTests: hasTests.has(String(user._id)), history: history.get(String(user._id)), now }) }))
    .filter((d) => d.kind)
    .sort((a, b) => AUTO_KINDS.indexOf(a.kind) - AUTO_KINDS.indexOf(b.kind) || seenAt(b.user) - seenAt(a.user));
  const topicsFor = classTopicLoader(deps, now);
  const list = [];
  let waiting = 0;
  for (const d of due) {
    if (d.kind !== "stopped") {
      const topics = await topicsFor(d.user);
      if (!topics.length) continue; // nothing for their class to practise yet
      const results = d.kind === "week"
        ? await TestResult.find({ userId: d.user._id, createdAt: { $gte: before(90 * DAY) } }).select("topicId score total mode").lean()
        : [];
      d.topic = weakestOf(results, topics) || { id: topics[0].id, name: topics[0].name };
    }
    if (list.length < cap) list.push(d);
    else waiting += 1;
  }
  return { list, waiting };
}

/** Send today's check-ins. Only one server can claim a day, and only while the switch is on. */
async function runCheckIns(deps, { now = new Date() } = {}) {
  const { User, CheckInEmail, CheckInSetting, sendEmail, sleep = (n) => new Promise((r) => setTimeout(r, n)) } = deps;
  const today = dayKey(now);
  const claimed = await CheckInSetting.updateOne({ key: "auto", on: true, lastRunDay: { $ne: today } }, { $set: { lastRunDay: today, lastRunAt: now, lastSent: 0, lastFailed: 0 } });
  if (!claimed.modifiedCount) return { ran: false, sent: 0, failed: 0 };
  const { list } = await planCheckIns(deps, { now });
  const out = { ran: true, sent: 0, failed: 0 };
  for (const { user, kind, topic } of list) {
    let row = null;
    try {
      const still = await CheckInSetting.findOne({ key: "auto" }).lean();
      if (!still?.on) break; // switched off part-way through
      row = await CheckInEmail.create({ userId: user._id, kind, auto: true, sentAt: now, topicName: topic?.name || "" });
      const mail = renderAutoCheckIn({ kind, user, topic, emailId: row._id });
      await sendEmail({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, headers: { "List-Unsubscribe": `<${mail.unsubscribeUrl}>` } });
      out.sent += 1;
    } catch (error) {
      out.failed += 1;
      console.error("Automatic check-in failed for", String(user._id), error.message);
      if (row) await CheckInEmail.deleteOne({ _id: row._id }).catch(() => {});
      continue;
    }
    await User.updateOne({ _id: user._id }, { $set: { lastCheckInAt: now } }).catch((error) => console.error("Check-in date not saved:", error.message));
    await sleep(150);
  }
  await CheckInSetting.updateOne({ key: "auto" }, { $set: { lastSent: out.sent, lastFailed: out.failed } });
  return out;
}

/** For each kind: how many were sent, and how many of those students took a test within 7 days. */
async function checkInResults({ CheckInEmail, TestResult }, { now = new Date(), days = 90 } = {}) {
  const rows = await CheckInEmail.find({ sentAt: { $gte: new Date(now.getTime() - days * DAY) } }).select("userId kind auto sentAt answer").lean();
  const kinds = {};
  const answers = { cost: 0, missing: 0, exams: 0 };
  if (!rows.length) return { kinds, answers };
  const first = rows.reduce((m, r) => Math.min(m, ms(r.sentAt)), Infinity);
  const tests = await TestResult.find({ userId: { $in: [...new Set(rows.map((r) => String(r.userId)))] }, createdAt: { $gt: new Date(first) } }).select("userId createdAt").lean();
  const byUser = new Map();
  for (const t of tests) byUser.set(String(t.userId), [...(byUser.get(String(t.userId)) || []), ms(t.createdAt)]);
  for (const r of rows) {
    const k = (kinds[r.kind] ||= { sent: 0, counted: 0, cameBack: 0 });
    k.sent += 1;
    if (r.answer) answers[r.answer] += 1;
    // Give every student the full 7 days before counting them either way.
    if (now.getTime() - ms(r.sentAt) < GAP) continue;
    k.counted += 1;
    if ((byUser.get(String(r.userId)) || []).some((t) => t > ms(r.sentAt) && t <= ms(r.sentAt) + GAP)) k.cameBack += 1;
  }
  return { kinds, answers };
}

// 9am to 8pm in Lagos, not on Sundays (that's the weekly email's day).
function isCheckInWindow(now) {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  return lagos.getUTCDay() !== 0 && lagos.getUTCHours() >= 9 && lagos.getUTCHours() < 20;
}

module.exports = { ANSWERS, AUTO_KINDS, kindFor, renderAutoCheckIn, planCheckIns, runCheckIns, checkInResults, answerToken, verifyAnswerToken, weakestOf, isCheckInWindow };
