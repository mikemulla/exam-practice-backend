const jwt = require("jsonwebtoken");
const { computeSchedule } = require("./spacedReview");
const { computeMistakeBank } = require("./mistakeBank");

const DAY = 24 * 60 * 60 * 1000;
const RESEND_AFTER = 6 * DAY; // never email the same student twice within 6 days
const DEFAULT_CAP = 250; // Brevo's free plan allows 300 emails a day
const PRACTICE_MODES = ["retry", "mistakes", "review"];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (s, t) => (t ? Math.round((s / t) * 100) : 0);
const idOf = (ref) => (ref && typeof ref === "object" && ref._id ? ref._id : ref);
const appUrl = () => (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");

function unsubscribeToken(userId) {
  return jwt.sign({ userId: String(userId), purpose: "digest-unsubscribe" }, process.env.JWT_SECRET, { expiresIn: "180d" });
}

function verifyUnsubscribeToken(token) {
  const decoded = jwt.verify(String(token || ""), process.env.JWT_SECRET);
  if (decoded.purpose !== "digest-unsubscribe" || !decoded.userId) throw new Error("Invalid link");
  return decoded.userId;
}

/** Numbers for one student's week. `results` = last ~14 days, newest first, topicId populated with name if possible. */
function buildDigestData({ user, recent, history, now }) {
  const weekAgo = now.getTime() - 7 * DAY;
  const twoWeeksAgo = now.getTime() - 14 * DAY;
  const thisWeek = recent.filter((r) => new Date(r.createdAt).getTime() >= weekAgo);
  const lastWeek = recent.filter((r) => {
    const t = new Date(r.createdAt).getTime();
    return t >= twoWeeksAgo && t < weekAgo;
  });
  const sum = (list) => list.reduce((a, r) => ({ s: a.s + Number(r.score || 0), t: a.t + Number(r.total || 0) }), { s: 0, t: 0 });
  const tw = sum(thisWeek);
  const lw = sum(lastWeek);
  const days = new Set(thisWeek.map((r) => new Date(r.createdAt).toISOString().slice(0, 10))).size;

  // Weakest topic from real tests (not practice) in the last 2 weeks.
  const byTopic = new Map();
  for (const r of recent) {
    const tid = idOf(r.topicId);
    if (!tid || PRACTICE_MODES.includes(r.mode)) continue;
    const key = String(tid);
    const cur = byTopic.get(key) || { topicId: key, name: r.topicId?.name || "", s: 0, t: 0 };
    cur.s += Number(r.score || 0);
    cur.t += Number(r.total || 0);
    byTopic.set(key, cur);
  }
  const weakest = [...byTopic.values()].map((t) => ({ ...t, avg: pct(t.s, t.t) })).filter((t) => t.avg < 80 && t.name).sort((a, b) => a.avg - b.avg)[0] || null;

  const endOfToday = now.getTime() + DAY; // generous: anything due by tomorrow
  const reviewDue = computeSchedule(history).filter((q) => q.dueAt <= endOfToday).length;
  const mistakes = computeMistakeBank(history).length;

  return {
    firstName: String(user.fullName || "").trim().split(/\s+/)[0] || "there",
    tests: thisWeek.length,
    questions: tw.t,
    average: tw.t ? pct(tw.s, tw.t) : null,
    change: tw.t && lw.t ? pct(tw.s, tw.t) - pct(lw.s, lw.t) : null,
    days,
    weakest,
    reviewDue,
    mistakes,
  };
}

// Holiday look, by the date in Lagos: 20 to 31 December, then 1 to 7 January. Any other day: the usual email.
function festiveFor(now) {
  if (!now) return null;
  const lagos = new Date(new Date(now).getTime() + 60 * 60 * 1000);
  const month = lagos.getUTCMonth();
  const day = lagos.getUTCDate();
  if (month === 11 && day >= 20) {
    return { greeting: "Happy holidays", picture: "happy-holidays.png", hello: "Thank you for studying with Bambo this year. Rest well, and enjoy the time with your people." };
  }
  if (month === 0 && day <= 7) {
    return { greeting: "Happy New Year", picture: "happy-new-year.png", hello: `Welcome to ${lagos.getUTCFullYear()}. We're glad you're here, and we're wishing you a year of good results.` };
  }
  return null;
}

function renderDigestEmail(data, { userId, now = null }) {
  const festive = festiveFor(now);
  const base = appUrl();
  const unsub = `${base}/email-preferences?token=${encodeURIComponent(unsubscribeToken(userId))}`;
  const active = data.tests > 0;
  const week = `${data.tests} test${data.tests === 1 ? "" : "s"}${data.average !== null ? `, ${data.average}% average` : ""}`;
  const name = data.firstName === "there" ? "" : `, ${data.firstName}`;
  const subject = festive
    ? `${festive.greeting}${name}! ${active ? `Your week on Bambo: ${week}` : "Here's your weekly update"}`
    : active
    ? `Your week on Bambo: ${week}`
    : data.reviewDue > 0
      ? `${data.reviewDue} question${data.reviewDue === 1 ? " is" : "s are"} waiting for you on Bambo`
      : "Ready for a quick practice this week?";

  const lines = [];
  const btn = (href, label, color = "#185FA5") =>
    `<a href="${esc(href)}" style="display:inline-block;background:${color};color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;font-size:15px">${esc(label)}</a>`;
  const stat = (value, label) =>
    `<td style="padding:12px;text-align:center;background:#F1F5F9;border-radius:10px"><div style="font-size:22px;font-weight:800;color:#0F172A">${esc(value)}</div><div style="font-size:12px;color:#475569">${esc(label)}</div></td>`;

  let body = `<p style="margin:0 0 16px;font-size:16px">Hi ${esc(data.firstName)},</p>`;
  if (festive) {
    body += `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155">${esc(festive.hello)}</p>`;
    lines.push(`${festive.greeting}! ${festive.hello}`);
  }
  if (active) {
    lines.push(`Your week: ${data.tests} tests, ${data.questions} questions${data.average !== null ? `, ${data.average}% average` : ""}, practised on ${data.days} day(s).`);
    body += `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155">Here's how your week went.</p>
<table role="presentation" width="100%" cellspacing="8" cellpadding="0" style="border-collapse:separate;margin:0 0 12px"><tr>
${stat(data.tests, data.tests === 1 ? "test" : "tests")}${stat(data.questions, "questions")}${stat(data.average === null ? "–" : `${data.average}%`, "average")}${stat(`${data.days}/7`, "days practised")}
</tr></table>`;
    if (data.change !== null && data.change !== 0) {
      const up = data.change > 0;
      body += `<p style="margin:0 0 16px;font-size:15px;font-weight:600;color:${up ? "#15803D" : "#B91C1C"}">${up ? "↑" : "↓"} ${Math.abs(data.change)} points ${up ? "better" : "lower"} than last week${up ? ". Nice work!" : festive ? ". No worries, a little review will bring it back." : ". A little review will turn that around."}</p>`;
      lines.push(`${up ? "Up" : "Down"} ${Math.abs(data.change)} points on last week.`);
    }
  } else if (festive) {
    body += `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155">No tests this week, and that's fine. When you're ready, ten minutes is enough to keep things fresh.</p>`;
    lines.push("No tests this week, and that's fine. When you're ready, ten minutes is enough to keep things fresh.");
  } else {
    body += `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155">You didn't practise this week. Ten minutes today is enough to keep things fresh before your exams.</p>`;
    lines.push("You didn't practise this week. Ten minutes today keeps things fresh.");
  }
  if (data.reviewDue > 0) {
    body += `<div style="background:#F0FDF4;border:1px solid #BBF7D0;border-radius:12px;padding:16px;margin:0 0 14px"><p style="margin:0 0 10px;font-size:15px;color:#14532D"><strong>${data.reviewDue} question${data.reviewDue === 1 ? " is" : "s are"} due for review.</strong> Catching them now is what makes them stick.</p>${btn(`${base}/mistakes`, "Start my review", "#15803D")}</div>`;
    lines.push(`${data.reviewDue} questions are due for review: ${base}/mistakes`);
  } else if (data.mistakes > 0) {
    body += `<p style="margin:0 0 14px;font-size:15px;color:#334155">You have <strong>${data.mistakes}</strong> question${data.mistakes === 1 ? "" : "s"} in your mistake bank.</p>`;
    lines.push(`${data.mistakes} questions in your mistake bank.`);
  }
  if (data.weakest) {
    body += `<div style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:12px;padding:16px;margin:0 0 14px"><p style="margin:0 0 10px;font-size:15px;color:#7C2D12">Your weakest topic lately is <strong>${esc(data.weakest.name)}</strong> (${data.weakest.avg}%). One more go could change that.</p>${btn(`${base}/test/topic/${data.weakest.topicId}`, "Practise it now", "#C2410C")}</div>`;
    lines.push(`Weakest topic: ${data.weakest.name} (${data.weakest.avg}%): ${base}/test/topic/${data.weakest.topicId}`);
  }
  body += `<p style="margin:18px 0 0">${btn(`${base}/user-dashboard`, "Open Bambo")}</p>`;

  // The greeting is real text, so the card still reads well where pictures are blocked.
  const top = festive
    ? `<tr><td style="background:#0F2747;padding:0"><img src="${esc(`${base}/email/${festive.picture}`)}" width="560" alt="" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="background:#0F2747;padding:4px 24px 26px;text-align:center"><div style="font-size:30px;line-height:1.2;font-weight:800;color:#ffffff">${esc(festive.greeting)}</div><div style="font-size:15px;line-height:1.5;color:#FCD34D;font-weight:600;padding-top:6px">Your weekly Bambo update</div></td></tr>`
    : `<tr><td style="background:#0E3D6E;padding:18px 24px"><span style="display:inline-block;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;background:#185FA5;color:#fff;font-weight:800">B</span><span style="color:#fff;font-weight:700;font-size:17px;margin-left:10px;vertical-align:middle">Your weekly Bambo update</span></td></tr>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#F6F7F9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F6F7F9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB">
${top}
<tr><td style="padding:24px">${body}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #E5E7EB;font-size:12px;line-height:1.6;color:#64748B">You get this because you have a Bambo account. <a href="${esc(unsub)}" style="color:#64748B">Turn off weekly emails</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const text = [`Hi ${data.firstName},`, "", ...lines, "", `Open Bambo: ${base}/user-dashboard`, "", `Turn off weekly emails: ${unsub}`].join("\n");
  return { subject, html, text, unsubscribeUrl: unsub };
}

/** Load what one student's email needs. */
async function loadDigestFor({ TestResult }, user, now) {
  const since = new Date(now.getTime() - 14 * DAY);
  const [recent, history] = await Promise.all([
    TestResult.find({ userId: user._id, createdAt: { $gte: since } }).populate("topicId", "name").sort({ createdAt: -1 }).limit(300).lean(),
    TestResult.find({ userId: user._id, "answers.0": { $exists: true } }).select("+answers subjectId topicId createdAt").sort({ createdAt: -1 }).limit(200).lean(),
  ]);
  return buildDigestData({ user, recent, history, now });
}

/**
 * Send the weekly email to everyone due one. Safe to call often: anyone emailed in the
 * last 6 days is skipped, and at most `cap` emails go out per run.
 */
async function runWeeklyDigest(deps, { now = new Date(), cap = Number(process.env.DIGEST_DAILY_CAP) || DEFAULT_CAP, dryRun = false, trigger = "admin" } = {}) {
  const { User, TestResult, DigestRun, sendEmail, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = deps;
  const run = DigestRun ? await DigestRun.create({ trigger, dryRun, startedAt: now }) : null;
  const stats = { considered: 0, sent: 0, skipped: 0, failed: 0, dryRun };
  try {
    const activeSince = new Date(now.getTime() - 60 * DAY);
    const activeIds = await TestResult.distinct("userId", { createdAt: { $gte: activeSince } });
    const users = await User.find({
      _id: { $in: activeIds },
      weeklyDigest: { $ne: false },
      $or: [{ lastDigestAt: null }, { lastDigestAt: { $lt: new Date(now.getTime() - RESEND_AFTER) } }],
    })
      .select("fullName email lastDigestAt")
      .limit(cap)
      .lean();
    for (const user of users) {
      stats.considered += 1;
      try {
        const data = await loadDigestFor({ TestResult }, user, now);
        const mail = renderDigestEmail(data, { userId: user._id, now });
        if (!dryRun) {
          await sendEmail({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, headers: { "List-Unsubscribe": `<${mail.unsubscribeUrl}>` } });
          await User.updateOne({ _id: user._id }, { $set: { lastDigestAt: now } });
          await sleep(150);
        }
        stats.sent += 1;
      } catch (error) {
        stats.failed += 1;
        console.error("Weekly email failed for", String(user._id), error.message);
      }
    }
  } finally {
    if (run) await DigestRun.updateOne({ _id: run._id }, { $set: { ...stats, finishedAt: new Date() } });
  }
  return stats;
}

// Sunday 16:00–21:00 in Lagos (UTC+1, no daylight saving).
function isDigestWindow(now) {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  return lagos.getUTCDay() === 0 && lagos.getUTCHours() >= 16 && lagos.getUTCHours() < 21;
}

module.exports = { festiveFor, buildDigestData, renderDigestEmail, runWeeklyDigest, loadDigestFor, unsubscribeToken, verifyUnsubscribeToken, isDigestWindow, RESEND_AFTER };
