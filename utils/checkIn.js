// Personal check-in / reminder emails sent by an admin from the Students page.
const { unsubscribeToken } = require("./weeklyDigest");

const DAY = 24 * 60 * 60 * 1000;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const appUrl = () => (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");

// Several wordings per kind; the admin page picks one at random ("Another version").
const TEMPLATES = {
  checkin: {
    label: "Check in",
    subjects: ["How's it going, {firstName}?", "Quick check-in from Bambo", "{firstName}, how is your revision going?"],
    bodies: [
      "Hi {firstName},\n\nJust checking in to see how your revision is going. If anything on Bambo is confusing or missing, reply to this email and tell us. We read every message.\n\nWhenever you're ready, a short topic test is a good way to see where you stand.",
      "Hi {firstName},\n\nHow are your lectures going? {weakTopic} has been a tricky one for you lately, and that's completely normal. A quick review and one more practice test usually makes a big difference.\n\nIf there's a topic you need that isn't on Bambo yet, just reply and let us know.",
      "Hi {firstName},\n\nWe hope the semester is treating you well. Is Bambo helping? We'd love to hear what's working for you and what isn't. Just hit reply.\n\nKeep going. Small, regular practice adds up.",
    ],
  },
  reminder: {
    label: "Practice reminder",
    subjects: ["A 10-minute practice for today?", "{firstName}, your next topic is waiting", "Keep your momentum going, {firstName}"],
    bodies: [
      "Hi {firstName},\n\nA friendly reminder: ten minutes of practice today keeps everything fresh for your exams. Why not try a quick test on {weakTopic}?\n\nYou've got this.",
      "Hi {firstName},\n\nYour last practice was on {lastTopic}. Pick up where you left off with one short test. Every question you get wrong now is one you won't miss in the exam.",
      "Hi {firstName},\n\nExams reward steady practice. Read a quick review, then try a topic test. It only takes a few minutes, and the explanations do the teaching.",
    ],
  },
  comeback: {
    label: "We miss you",
    subjects: ["We miss you, {firstName}", "It's been {daysAway} days, {firstName}", "Back for a quick one, {firstName}?"],
    bodies: [
      "Hi {firstName},\n\nIt's been {daysAway} days since we last saw you on Bambo. No pressure. When you have a few minutes, one short topic test is an easy way to get back into it.\n\nYour progress is right where you left it.",
      "Hi {firstName},\n\nLife gets busy, we know. If you're preparing for exams, Bambo has practice questions and quick reviews ready for you. Start with {weakTopic} or any topic you like.\n\nWe'd love to see you back.",
      "Hi {firstName},\n\nJust a nudge: your Bambo account is waiting, with your results, your review list and new practice questions. Ten minutes is all it takes to start again.",
    ],
  },
  welldone: {
    label: "Well done",
    subjects: ["Great work, {firstName}!", "You're on a roll, {firstName}", "Proud of your progress, {firstName}"],
    bodies: [
      "Hi {firstName},\n\nWe've noticed how hard you've been working on Bambo. That consistency is exactly what gets results. Keep it up!\n\nWhen you're ready, try {weakTopic} next. It's the one with the most room to grow.",
      "Hi {firstName},\n\nJust a quick note to say well done. Your practice is paying off. Keep going, and keep reading the explanations, even for the questions you get right.",
      "Hi {firstName},\n\nYou've been one of our most active students lately. Thank you for studying with Bambo, and good luck with your exams!",
    ],
  },
};

const PLACEHOLDERS = ["firstName", "daysAway", "weakTopic", "lastTopic"];

function fill(text, vars) {
  return String(text || "").replace(/\{(firstName|daysAway|weakTopic|lastTopic)\}/g, (_, k) => String(vars[k] ?? ""));
}

/** Work out the personal bits for one student from their profile and results. */
function varsFor(user, results, now = new Date()) {
  const firstName = String(user.fullName || "there").trim().split(/\s+/)[0] || "there";
  const lastSeen = user.lastSeenAt ? new Date(user.lastSeenAt) : results[0] ? new Date(results[0].createdAt) : null;
  const days = lastSeen ? Math.max(1, Math.floor((now.getTime() - lastSeen.getTime()) / DAY)) : null;
  const byTopic = new Map();
  for (const r of results) {
    if (!r.topicId || new Date(r.createdAt) < new Date(now.getTime() - 90 * DAY)) continue;
    const id = String(r.topicId._id || r.topicId);
    const t = byTopic.get(id) || { name: r.topicId.name, score: 0, total: 0 };
    t.score += Number(r.score) || 0;
    t.total += Number(r.total) || 0;
    byTopic.set(id, t);
  }
  const weakest = [...byTopic.values()].filter((t) => t.name && t.total >= 5).sort((a, b) => a.score / a.total - b.score / b.total)[0];
  return {
    firstName,
    daysAway: days ? String(days) : "a few",
    weakTopic: weakest?.name || "your weaker topics",
    lastTopic: results.find((r) => r.topicId?.name)?.topicId.name || "your last topic",
  };
}

function sanitizeImageUrl(raw) {
  const s = String(raw || "").trim().slice(0, 1000);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return u.href;
  } catch {
    return "";
  }
}

function renderCheckIn({ subject, message, imageUrl = "", imageAlt = "", vars, userId }) {
  const base = appUrl();
  const unsub = `${base}/email-preferences?token=${encodeURIComponent(unsubscribeToken(userId))}`;
  const finalSubject = fill(subject, vars).slice(0, 150);
  const body = fill(message, vars).trim();
  const safeImageUrl = sanitizeImageUrl(imageUrl);
  const safeAlt = esc(String(imageAlt || "Bambo update").trim().slice(0, 160) || "Bambo update");
  const imageRow = safeImageUrl
    ? `<tr><td style="padding:0;background:#0b1224"><a href="${esc(base)}/user-dashboard" style="display:block;text-decoration:none"><img src="${esc(safeImageUrl)}" alt="${safeAlt}" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:0;outline:none" /></a></td></tr>`
    : "";
  const paras = body.split(/\n\s*\n/).map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155">${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#F6F7F9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0F172A">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F6F7F9;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB">
<tr><td style="background:#0E3D6E;padding:18px 24px"><span style="display:inline-block;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;background:#185FA5;color:#fff;font-weight:800">B</span><span style="color:#fff;font-weight:700;font-size:17px;margin-left:10px;vertical-align:middle">A note from Bambo</span></td></tr>
${imageRow}
<tr><td style="padding:24px">${paras}<p style="margin:18px 0 0"><a href="${esc(base)}/user-dashboard" style="display:inline-block;background:#185FA5;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;font-size:15px">Open Bambo</a></p></td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #E5E7EB;font-size:12px;line-height:1.6;color:#64748B">You get this because you have a Bambo account. <a href="${esc(unsub)}" style="color:#64748B">Turn off Bambo emails</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const text = `${body}\n\nOpen Bambo: ${base}/user-dashboard\n\nTurn off Bambo emails: ${unsub}`;
  return { subject: finalSubject, html, text, message: body, imageUrl: safeImageUrl };
}

module.exports = { TEMPLATES, PLACEHOLDERS, fill, varsFor, renderCheckIn, sanitizeImageUrl };
