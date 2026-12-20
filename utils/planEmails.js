// Study planner emails, sent in the 7pm run (the same run as the app notification).
//   countdown: an email 7 days, 3 days and 1 day before the exam
//   daily:     the countdown emails, plus an evening email on days today's plan isn't finished
// Each student gets at most one planner email a day. A daily cap keeps room in the Brevo
// sending limit for sign-up and password emails (PLAN_EMAIL_DAILY_LIMIT, default 100).

const jwt = require("jsonwebtoken");
const sp = require("./studyPlan");

const COUNTDOWN_DAYS = [7, 3, 1];
const EMAIL_CHOICES = ["countdown", "daily", "off"];
const appUrl = () => (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function emailOffToken(userId) {
  return jwt.sign({ userId: String(userId), purpose: "plan-email-off" }, process.env.JWT_SECRET, { expiresIn: "180d" });
}
function verifyEmailOffToken(token) {
  const decoded = jwt.verify(String(token || ""), process.env.JWT_SECRET);
  if (decoded.purpose !== "plan-email-off" || !decoded.userId) throw new Error("Invalid link");
  return decoded.userId;
}

/**
 * @param {object} d
 * @param {string} d.firstName
 * @param {string} d.examName
 * @param {number} d.daysLeft
 * @param {boolean} d.countdown   this is a 7/3/1-day email
 * @param {Array<{title:string, detail:string, link:string}>} d.left  today's unfinished tasks
 * @param {number} d.total        today's tasks
 * @param {string} d.userId
 */
function renderPlanEmail(d) {
  const base = appUrl();
  const off = `${base}/email-preferences?type=plan&token=${encodeURIComponent(emailOffToken(d.userId))}`;
  const days = d.daysLeft === 1 ? "tomorrow" : `in ${d.daysLeft} days`;
  const subject = d.countdown
    ? d.daysLeft === 1 ? `${d.examName} is tomorrow. Good luck!` : `${d.examName} is ${days}`
    : `Today's plan: ${d.left.length} task${d.left.length === 1 ? "" : "s"} left · ${d.daysLeft} day${d.daysLeft === 1 ? "" : "s"} to ${d.examName}`;
  const btn = (href, label) =>
    `<a href="${esc(href)}" style="display:inline-block;background:#185FA5;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;font-size:15px">${esc(label)}</a>`;

  let intro;
  if (d.countdown && d.daysLeft === 1) intro = `Your <strong>${esc(d.examName)}</strong> exam is tomorrow. Keep tonight light: a quick look at your weakest topics, then rest. You've got this.`;
  else if (d.countdown && d.daysLeft === 3) intro = `<strong>${esc(d.examName)}</strong> is in 3 days. Your plan now switches to revision: a timed mixed test each day plus your weakest topics.`;
  else if (d.countdown) intro = `<strong>${esc(d.examName)}</strong> is a week away. A little every day from now covers more than a long night at the end.`;
  else intro = `You still have ${d.left.length} of today's ${d.total} task${d.total === 1 ? "" : "s"} to do. There's time for one before you sleep.`;

  const lines = [];
  let body = `<p style="margin:0 0 14px;font-size:16px">Hi ${esc(d.firstName)},</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#334155">${intro}</p>
<div style="background:#EFF6FF;border-radius:12px;padding:14px 16px;margin:0 0 16px;font-size:15px;color:#0E3D6E"><strong style="font-size:22px">${d.daysLeft}</strong> day${d.daysLeft === 1 ? "" : "s"} to ${esc(d.examName)}</div>`;
  if (d.left.length) {
    const rows = d.left.slice(0, 5).map((t) =>
      `<tr><td style="padding:10px 12px;border:1px solid #E5E7EB;border-radius:10px"><a href="${esc(base + (t.link || "/study-plan"))}" style="color:#0F172A;text-decoration:none"><strong style="font-size:15px">${esc(t.title)}</strong><br><span style="font-size:13px;color:#64748B">${esc(t.detail)}</span></a></td></tr>`).join("");
    body += `<p style="margin:0 0 8px;font-size:14px;font-weight:700;color:#334155">Left on today's plan</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;border-spacing:0 8px;margin:0 0 10px">${rows}</table>`;
    lines.push("Left on today's plan:", ...d.left.slice(0, 5).map((t) => `- ${t.title} (${t.detail})`));
    if (d.left.length > 5) lines.push(`…and ${d.left.length - 5} more.`);
  }
  body += `<p style="margin:18px 0 0">${btn(`${base}/study-plan`, "Open my study plan")}</p>`;

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#F6F7F9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F6F7F9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB">
<tr><td style="background:#0E3D6E;padding:18px 24px"><span style="display:inline-block;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;background:#185FA5;color:#fff;font-weight:800">B</span><span style="color:#fff;font-weight:700;font-size:17px;margin-left:10px;vertical-align:middle">Your study plan</span></td></tr>
<tr><td style="padding:24px">${body}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #E5E7EB;font-size:12px;line-height:1.6;color:#64748B">You get this because you added an exam to your Bambo study planner. <a href="${esc(off)}" style="color:#64748B">Turn off study plan emails</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const plainIntro = intro.replace(/<[^>]+>/g, "");
  const text = [`Hi ${d.firstName},`, "", plainIntro, "", `${d.daysLeft} day(s) to ${d.examName}.`, "", ...lines, "", `Open my study plan: ${base}/study-plan`, "", `Turn off study plan emails: ${off}`].join("\n");
  return { subject, html, text, offUrl: off };
}

/**
 * Sends today's planner emails. Safe to run more than once a day.
 * deps: { Plans, Users, sendEmail, reminderFor(userId, now) → { examName, daysLeft, total, left, tasksLeft } | null }
 */
async function runPlanEmails({ Plans, Users, sendEmail, reminderFor, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }, { now = new Date(), limit } = {}) {
  const cap = Number(limit ?? process.env.PLAN_EMAIL_DAILY_LIMIT) > 0 ? Number(limit ?? process.env.PLAN_EMAIL_DAILY_LIMIT) : 100;
  const stats = { considered: 0, sent: 0, skipped: 0, failed: 0, capped: false };
  if (!process.env.BREVO_API_KEY || !process.env.EMAIL_FROM_EMAIL) return { ...stats, note: "Email is not configured" };
  const today = sp.lagosDay(now);
  let sentToday = await Plans.countDocuments({ lastEmailDay: today });
  const plans = await Plans.find({ emails: { $ne: "off" }, lastEmailDay: { $ne: today } }).lean(); // no setting yet = countdown
  for (const plan of plans) {
    const exam = sp.activeExam(plan.exams, today);
    if (!exam) continue;
    stats.considered += 1;
    const daysLeft = sp.daysBetween(today, exam.date);
    const countdownKey = `${exam._id}:${daysLeft}`;
    const countdown = COUNTDOWN_DAYS.includes(daysLeft) && !(plan.countdownSent || []).includes(countdownKey);
    let r = null;
    try { r = await reminderFor(plan.userId, now); } catch { r = null; }
    const left = r?.tasksLeft || [];
    const dailyDue = plan.emails === "daily" && left.length > 0;
    if (!countdown && !dailyDue) { stats.skipped += 1; continue; }
    if (sentToday >= cap) { stats.capped = true; break; }
    // Claim today's email for this student first, so two runs never send it twice.
    const claim = await Plans.updateOne(
      { _id: plan._id, lastEmailDay: { $ne: today } },
      { $set: { lastEmailDay: today }, ...(countdown ? { $addToSet: { countdownSent: countdownKey } } : {}) },
    );
    if (!claim.modifiedCount) { stats.skipped += 1; continue; }
    sentToday += 1;
    try {
      const user = await Users.findById(plan.userId).select("email fullName").lean();
      if (!user?.email) { stats.skipped += 1; continue; }
      const mail = renderPlanEmail({
        firstName: String(user.fullName || "there").trim().split(/\s+/)[0],
        examName: exam.name, daysLeft, countdown, left, total: r?.total || 0, userId: plan.userId,
      });
      await sendEmail({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, headers: { "List-Unsubscribe": `<${mail.offUrl}>` } });
      stats.sent += 1;
      await sleep(150);
    } catch (error) {
      stats.failed += 1;
      console.error("Study plan email failed:", error?.message || error);
    }
  }
  return stats;
}

module.exports = { COUNTDOWN_DAYS, EMAIL_CHOICES, renderPlanEmail, runPlanEmails, emailOffToken, verifyEmailOffToken };
