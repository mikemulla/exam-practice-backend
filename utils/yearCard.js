const { unsubscribeToken } = require("./weeklyDigest");
const { computeMistakeBank } = require("./mistakeBank");

// One New Year card for each student who took a test in the year that just ended, with their totals.
// Goes out on 1 January from 8am Lagos time. Anyone left over (daily email limit) gets it on 2 January.
// It takes the place of that student's next Sunday email, so nobody gets two in three days.
const HOUR = 60 * 60 * 1000;
const DEFAULT_CAP = 250; // Brevo's free plan allows 300 emails a day
const STOP_AFTER = 5; // failures in a row (for example the daily limit is used up)
const PRACTICE_MODES = ["retry", "mistakes", "review"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (s, t) => (t ? Math.round((s / t) * 100) : 0);
const num = (n) => Number(n).toLocaleString("en-US");
const many = (n, one, more = `${one}s`) => `${num(n)} ${n === 1 ? one : more}`;
const appUrl = () => (process.env.FRONTEND_URL || "https://www.bamboapp.me").replace(/\/+$/, "");
const lagos = (d) => new Date(new Date(d).getTime() + HOUR); // UTC+1, no daylight saving

function isYearCardWindow(now) {
  const l = lagos(now);
  return l.getUTCMonth() === 0 && l.getUTCDate() <= 2 && l.getUTCHours() >= 8 && l.getUTCHours() < 21;
}
const cardYear = (now) => lagos(now).getUTCFullYear() - 1;
// Midnight to midnight in Lagos.
const yearRange = (year) => ({ $gte: new Date(Date.UTC(year, 0, 1) - HOUR), $lt: new Date(Date.UTC(year + 1, 0, 1) - HOUR) });

function buildYearData({ user, results, year }) {
  const topics = new Map();
  const days = new Set();
  let score = 0;
  let questions = 0;
  for (const r of results) {
    const s = Number(r.score || 0);
    const t = Number(r.total || 0);
    score += s;
    questions += t;
    days.add(lagos(r.createdAt).toISOString().slice(0, 10));
    const id = r.topicId && r.topicId._id ? String(r.topicId._id) : null;
    if (!id || !r.topicId.name) continue;
    const cur = topics.get(id) || { name: r.topicId.name, all: 0, s: 0, t: 0 };
    cur.all += t;
    if (!PRACTICE_MODES.includes(r.mode)) { cur.s += s; cur.t += t; } // repeats of old mistakes don't count towards the best topic
    topics.set(id, cur);
  }
  const list = [...topics.values()];
  const most = list.slice().sort((a, b) => b.all - a.all)[0] || null;
  const best = list.map((x) => ({ name: x.name, t: x.t, avg: pct(x.s, x.t) })).filter((x) => x.t >= 10 && x.avg >= 60).sort((a, b) => b.avg - a.avg || b.t - a.t)[0] || null;
  const joined = user.createdAt ? lagos(user.createdAt) : null;
  return {
    year,
    firstName: String(user.fullName || "").trim().split(/\s+/)[0] || "there",
    tests: results.length,
    questions,
    average: pct(score, questions),
    days: days.size,
    topics: list.length,
    most: most ? { name: most.name, questions: most.all } : null,
    best: best ? { name: best.name, avg: best.avg } : null,
    // Only when they joined after January, so a short year doesn't look like a small one.
    since: joined && joined.getUTCFullYear() === year && joined.getUTCMonth() > 0 ? MONTHS[joined.getUTCMonth()] : null,
  };
}

// "ADA" and "ada" both become "Ada".
const tidy = (n) => (n.length > 2 && (n === n.toUpperCase() || n === n.toLowerCase()) ? n[0].toUpperCase() + n.slice(1).toLowerCase() : n);

/** What goes on the pass, the same in the email and in the picture students save from the app. */
function passParts(data) {
  const known = data.firstName !== "there";
  const third = data.average >= 50 ? [`${data.average}%`, "Average score"] : data.topics > 0 ? [num(data.topics), data.topics === 1 ? "Topic" : "Topics"] : null;
  const notes = [];
  if (data.most) notes.push(["Most practised", data.most.name, num(data.most.questions), data.most.questions === 1 ? "question" : "questions", "#DDD9FD"]);
  if (data.best) notes.push(["Best topic", data.best.name, `${data.best.avg}%`, "score", "#DDFB82"]);
  const from = data.since ? data.since.slice(0, 3) : "Jan";
  return {
    known,
    first: known ? tidy(data.firstName).slice(0, 24) : "",
    stats: [[num(data.tests), data.tests === 1 ? "Test taken" : "Tests taken"], [num(data.days), data.days === 1 ? "Day practised" : "Days practised"], ...(third ? [third] : [])],
    notes,
    period: `${from === "Dec" ? "Dec" : `${from} – Dec`} ${data.year}`,
  };
}

// The recap in the app: from 26 December (this year so far) to 31 January (last year).
function recapYear(now) {
  const l = lagos(now);
  if (l.getUTCMonth() === 11 && l.getUTCDate() >= 26) return l.getUTCFullYear();
  return l.getUTCMonth() === 0 ? l.getUTCFullYear() - 1 : null;
}
// One question they still have wrong, for the rematch: the oldest one that fits on a phone screen.
function pickRematch(results) {
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const seen = new Map();
  for (const r of results) for (const a of r.answers || []) {
    const id = String(a.questionId);
    if (!seen.has(id) || new Date(seen.get(id).at) < new Date(r.createdAt)) seen.set(id, { a, at: r.createdAt });
  }
  const fits = computeMistakeBank(results).reverse().map((m) => seen.get(m.questionId)).filter(({ a }) => {
    const options = (a.options || []).map(clean);
    return !a.hasImage && a.selectedAnswer && options.length >= 2 && options.length <= 5 && new Set(options).size === options.length
      && options.every((o) => o && o.length <= 48) && clean(a.questionText).length >= 12 && clean(a.questionText).length <= 170
      && a.options.includes(a.correctAnswer) && a.options.includes(a.selectedAnswer);
  });
  if (!fits.length) return null;
  const { a, at } = fits[0];
  let explanation = clean(a.explanation);
  if (explanation.length > 190) { // whole sentences only, never cut in the middle
    const whole = explanation.slice(0, 190).match(/^.*[.!?](?=\s|$)/);
    explanation = whole ? whole[0] : "";
  }
  return {
    month: MONTHS[lagos(at).getUTCMonth()],
    question: clean(a.questionText),
    options: a.options.map(clean),
    previous: a.options.indexOf(a.selectedAnswer),
    correct: a.options.indexOf(a.correctAnswer),
    explanation,
  };
}
const titleFor = (days) => (days >= 20 ? "The Regular" : days >= 5 ? "The Steady Hand" : "The Fresh Start");

async function loadRecap({ User, TestResult }, userId, now) {
  const year = recapYear(now);
  if (!year) return { show: false };
  const [user, results, answered] = await Promise.all([
    User.findById(userId).select("fullName createdAt inviteCode").lean(),
    TestResult.find({ userId, createdAt: yearRange(year) }).select("score total mode topicId createdAt").populate("topicId", "name").lean(),
    TestResult.find({ userId, createdAt: yearRange(year), "answers.0": { $exists: true } }).select("+answers subjectId topicId createdAt").sort({ createdAt: -1 }).limit(120).lean(),
  ]);
  if (!user || !results.length) return { show: false };
  const data = buildYearData({ user, results, year });
  const { first, period } = passParts(data);
  return {
    show: true,
    firstName: first,
    year,
    period,
    questions: data.questions,
    tests: data.tests,
    studyDays: data.days,
    average: data.average >= 50 ? data.average : null,
    mostPractised: data.most ? { name: data.most.name, count: data.most.questions } : null,
    bestTopic: data.best ? { name: data.best.name, score: data.best.avg } : null,
    titles: { correct: "The Comeback Kid", other: titleFor(data.days) },
    rematch: pickRematch(answered),
    code: user.inviteCode || null,
  };
}

function renderYearCard(data, { userId }) {
  const base = appUrl();
  const unsub = `${base}/email-preferences?token=${encodeURIComponent(unsubscribeToken(userId))}`;
  const pic = (file) => esc(`${base}/email/study-pass-${file}.png`);
  const next = data.year + 1;
  const { known, first, stats, notes, period } = passParts(data);
  const subject = `${known ? `${first}, your` : "Your"} ${data.year} study pass: ${many(data.questions, "question")} answered`;
  const joined = data.since ? `You joined us in ${data.since}` : null;
  const wish = data.days >= 5
    ? `${joined ? `${joined} and practised` : "You practised"} on ${many(data.days, "day")}. Here's to more days like those in ${next}.`
    : `${joined ? `${joined}, and we're glad you're here` : "We're glad you're here"}. Here's to good health and good results in ${next}.`;

  const BLUE = "#2540F0", LIME = "#D9FF62", CREAM = "#FFFDF6", INK = "#111838";
  const font = "'DM Sans',Inter,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  // Long names get their own line, and always fit a small phone.
  const title = known ? `${first}'s` : "Your";
  const own = title.length > 8;
  const size = own ? (title.length > 18 ? 24 : title.length > 14 ? 30 : 38) : title.length > 6 ? 36 : title.length > 5 ? 44 : 54;
  const nameLine = `<div class="nm" style="font-size:${size}px;line-height:1.08;font-weight:800;letter-spacing:-1px;color:#ffffff">${esc(title)}</div>`;

  const cell = ([value, label], i) => `<td width="${Math.floor(100 / stats.length)}%" valign="top" style="padding:2px 4px;text-align:center;${i ? "border-left:1px solid #D9DCEB" : ""}"><div style="font-size:25px;line-height:1.2;font-weight:800;color:${INK}">${esc(value)}</div><div style="font-size:12px;line-height:1.4;color:#4A5170">${esc(label)}</div></td>`;
  const note = ([label, topic, value, unit, bg], i) => `<tr><td valign="middle" style="padding:${i ? 18 : 12}px 12px 0 0"><span style="display:inline-block;background:${bg};color:${INK};border-radius:5px;padding:4px 9px;font-size:12px;line-height:1.3;font-weight:700">${esc(label)}</span><div style="font-size:17px;line-height:1.35;font-weight:700;color:${INK};padding-top:7px">${esc(topic)}</div></td><td width="78" align="right" valign="middle" style="padding:${i ? 18 : 12}px 0 0;white-space:nowrap"><div style="font-size:24px;line-height:1.2;font-weight:800;color:${BLUE}">${esc(value)}</div><div style="font-size:12px;line-height:1.4;color:#4A5170">${esc(unit)}</div></td></tr>`;
  const tear = `<tr><td style="padding:0;background:${CREAM};font-size:0;line-height:0"><img src="${pic("tear")}" width="520" alt="" style="display:block;width:100%;height:auto;border:0"></td></tr>`;
  const label = `font-size:12px;line-height:1.4;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#3542A8`;

  // The name and every number are real text, so the pass still reads well where pictures are blocked.
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><style>@import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;700;800&display=swap');
@media (max-width:374px){.nm{font-size:${Math.min(size, own ? Math.floor(430 / title.length) : 38)}px!important}.yr{font-size:44px!important}.side{padding-left:16px!important;padding-right:10px!important}.bam{font-size:13px!important}}</style></head><body style="margin:0;padding:0;background:#EEF0FB;font-family:${font};color:${INK}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(`${stats.map(([v, l]) => `${v} ${l.toLowerCase()}`).join(", ")}. Happy New Year from Dr. Bo.`)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#EEF0FB" style="background:#EEF0FB"><tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="${BLUE}" style="max-width:560px;background:${BLUE};border-radius:22px;overflow:hidden">
<tr><td style="padding:22px 24px 0"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="white-space:nowrap"><span style="display:inline-block;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;background:#ffffff;color:${BLUE};font-weight:800;font-size:18px">B</span><span style="color:#ffffff;font-weight:800;font-size:19px;padding-left:9px;vertical-align:middle">Bambo</span></td><td align="right" style="font-size:12px;font-weight:700;letter-spacing:1.4px;color:#ffffff">YEAR IN REVIEW</td></tr></table></td></tr>
<tr><td class="side" background="${pic("lines")}" bgcolor="${BLUE}" style="padding:${own ? 20 : 8}px 14px 0 24px;background-color:${BLUE};background-image:url('${pic("lines")}');background-repeat:no-repeat;background-position:center bottom;background-size:cover">
${own ? nameLine : ""}<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed"><tr><td valign="${own ? "top" : "middle"}" style="padding:${own ? "2px 4px 18px 0" : "0 4px 18px 0"}">${own ? "" : nameLine}<div class="yr" style="font-size:58px;line-height:1.05;font-weight:800;letter-spacing:-2px;color:${LIME}">${data.year}</div></td><td width="50%" align="right" valign="bottom"><img src="${pic("bo")}" width="230" alt="Dr. Bo jumping for joy" style="display:block;width:100%;max-width:230px;height:auto;border:0;color:#ffffff;font-size:13px"></td></tr></table></td></tr>
<tr><td style="padding:0 16px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="${CREAM}" style="background:${CREAM};border-radius:20px;overflow:hidden">
<tr><td style="padding:20px 20px 12px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="${label}">Study pass</td><td align="right" style="${label}">${esc(period)}</td></tr></table>
<div style="padding-top:16px;text-align:center;font-size:68px;line-height:1;font-weight:800;letter-spacing:-3px;color:${INK}">${esc(num(data.questions))}</div>
<div style="padding:8px 0 22px;text-align:center;font-size:18px;line-height:1.4;font-weight:700;color:${INK}">${data.questions === 1 ? "question" : "questions"} answered</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>${stats.map(cell).join("")}</tr></table></td></tr>
${notes.length ? `${tear}
<tr><td style="padding:4px 20px 10px"><div style="font-size:20px;line-height:1.3;font-weight:800;color:${INK}">Topic highlights</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${notes.map(note).join("")}</table></td></tr>` : ""}
${tear}
<tr><td style="padding:4px 20px 22px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed"><tr><td valign="middle" style="padding-right:16px"><img src="${pic("barcode")}" width="280" height="36" alt="" style="display:block;width:100%;height:36px;border:0"></td><td class="bam" width="110" align="right" valign="middle" style="font-size:15px;font-weight:800;white-space:nowrap"><a href="${esc(base)}" style="color:${INK};text-decoration:none">bamboapp.me</a></td></tr></table></td></tr>
</table></td></tr>
<tr><td style="padding:30px 24px 30px;text-align:center"><div style="font-size:27px;line-height:1.25;font-weight:800;letter-spacing:-.5px;color:#ffffff">Happy New Year${known ? `, ${esc(first)}` : ""}!</div>
<div style="padding:10px 0 22px;font-size:16px;line-height:1.55;color:#ffffff">${esc(wish)}</div>
<a href="${esc(`${base}/user-dashboard?recap=1`)}" style="display:block;background:${LIME};color:${INK};text-decoration:none;font-weight:800;font-size:17px;line-height:1.3;padding:17px 20px;border-radius:30px">Open my recap with Dr. Bo</a>
<div style="padding-top:18px;font-size:16px;font-weight:700"><a href="${esc(`${base}/user-dashboard`)}" style="color:#ffffff;text-decoration:underline">Start ${next} on Bambo</a></div>
<div style="padding-top:20px;font-size:15px;font-weight:700;color:#ffffff">Dr. Bo and the Bambo team</div></td></tr>
<tr><td bgcolor="#2036CC" style="background:#2036CC;padding:18px 24px;text-align:center;font-size:12px;line-height:1.7;color:#ffffff">You received this because you have a Bambo account.<br><a href="${esc(unsub)}" style="color:#ffffff;text-decoration:underline">Turn off weekly emails</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = [`${known ? `${first}'s` : "Your"} ${data.year} study pass (${period})`, "", `${many(data.questions, "question")} answered`, ...stats.map(([v, l]) => `${v} ${l.toLowerCase()}`), ...notes.map(([l, t, v, u]) => `${l}: ${t} (${v} ${u})`), "", `Happy New Year${known ? `, ${first}` : ""}! ${wish}`, "", `Open your recap with Dr. Bo, and save or share your pass: ${base}/user-dashboard?recap=1`, `Start ${next} on Bambo: ${base}/user-dashboard`, "", "Dr. Bo and the Bambo team", "", `Turn off weekly emails: ${unsub}`].join("\n");
  return { subject, html, text, unsubscribeUrl: unsub };
}

let running = false;
/** Safe to call often: each student is marked before their card is sent, so nobody gets it twice. */
async function runYearCards(deps, { now = new Date(), cap = Number(process.env.DIGEST_DAILY_CAP) || DEFAULT_CAP } = {}) {
  if (running) return { busy: true };
  running = true;
  const { User, TestResult, DigestRun, sendEmail, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = deps;
  const stats = { considered: 0, sent: 0, skipped: 0, failed: 0 };
  try {
    const year = cardYear(now);
    const createdAt = yearRange(year);
    const l = lagos(now);
    const today = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()) - HOUR);
    // Cards already sent today count towards today's limit, even after a restart.
    const room = cap - (await User.countDocuments({ yearCardYear: year, lastDigestAt: { $gte: today } }));
    if (room <= 0) return stats;
    // The most consistent students first: most days practised in the year, then most tests.
    const activity = await TestResult.aggregate([
      { $match: { createdAt } },
      { $group: { _id: { user: "$userId", day: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone: "+01:00" } } }, tests: { $sum: 1 } } },
      { $group: { _id: "$_id.user", days: { $sum: 1 }, tests: { $sum: "$tests" } } },
      { $sort: { days: -1, tests: -1 } },
    ]);
    const place = new Map(activity.map((a, i) => [String(a._id), i]));
    const users = (await User.find({ _id: { $in: activity.map((a) => a._id) }, weeklyDigest: { $ne: false }, yearCardYear: { $ne: year } })
      .select("fullName email createdAt lastDigestAt").lean())
      .sort((a, b) => place.get(String(a._id)) - place.get(String(b._id))).slice(0, room);
    if (!users.length) return stats;
    const startedAt = new Date();
    let inARow = 0;
    for (const user of users) {
      stats.considered += 1;
      let claimed = false;
      try {
        const results = await TestResult.find({ userId: user._id, createdAt }).select("score total mode topicId createdAt").populate("topicId", "name").lean();
        const data = buildYearData({ user, results, year });
        if (!user.email || !data.questions) { stats.skipped += 1; continue; }
        const mail = renderYearCard(data, { userId: user._id });
        const claim = await User.updateOne({ _id: user._id, yearCardYear: { $ne: year } }, { $set: { yearCardYear: year, lastDigestAt: now } });
        if (!claim.modifiedCount) { stats.skipped += 1; continue; }
        claimed = true;
        await sendEmail({ to: user.email, subject: mail.subject, html: mail.html, text: mail.text, headers: { "List-Unsubscribe": `<${mail.unsubscribeUrl}>` } });
        stats.sent += 1;
        inARow = 0;
        await sleep(150);
      } catch (error) {
        stats.failed += 1;
        inARow += 1;
        console.error("New Year card failed for", String(user._id), error.message);
        // A timeout may still have been delivered, so only a clear refusal is tried again.
        if (claimed && error.name !== "TimeoutError") await User.updateOne({ _id: user._id }, { $set: { yearCardYear: null, lastDigestAt: user.lastDigestAt || null } }).catch(() => {});
        if (inARow >= STOP_AFTER) break;
      }
    }
    if (DigestRun) await DigestRun.create({ trigger: "schedule", startedAt, finishedAt: new Date(), ...stats, note: `New Year card ${year}` }).catch(() => {});
    console.log("New Year cards:", stats);
    return stats;
  } finally {
    running = false;
  }
}

module.exports = { recapYear, loadRecap, pickRematch, isYearCardWindow, cardYear, yearRange, buildYearData, renderYearCard, runYearCards };
