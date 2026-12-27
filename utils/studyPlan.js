// Study planner: turns a student's exam date, subjects and daily minutes into a plan for each day.
// No AI: the plan comes from their own test scores, so it costs nothing to run.
//
// Each day's plan fits the minutes they chose:
//   - topics they've never practised are spread evenly over the days left, so every topic gets
//     at least one session before the exam (quick review first, then 10 MCQs);
//   - weak topics (last score under 70%) come next, weakest first;
//   - one essay question a day (two with 1.5 hours or more) from the past papers they picked, mixed in;
//   - "Go over your missed questions" when they have recent wrong answers;
//   - the last 3 days switch to a timed mixed test plus the weakest topics.
// Days are Lagos calendar days ("YYYY-MM-DD"), like the rest of the app.

const LAGOS_OFFSET_MS = 60 * 60 * 1000; // Lagos is UTC+1 all year
const MINUTES = { review: 5, mcq: 12, mistakes: 10, mock: 20, essay: 15 };
const WEAK_BELOW = 70;
const REVISION_DAYS = 3;
const MAX_TASKS = 6;
const WEAK_FIRST = 2; // weak topics before missed questions and essays
const MIN_QUESTIONS = 5; // a topic needs at least this many questions to be planned
const PLAN_MCQS = 10; // questions in one planned topic session
const MINUTE_CHOICES = [15, 30, 45, 60, 90, 120];

const lagosDay = (date = new Date()) => new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
const validDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const addDays = (day, n) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
// The UTC instants a Lagos day starts and ends at.
const dayRange = (day) => { const start = new Date(Date.parse(`${day}T00:00:00Z`) - LAGOS_OFFSET_MS); return { start, end: new Date(start.getTime() + 86400000) }; };
const longDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const weekday = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });

// The exam the plan works towards: the nearest one after today (on an exam day, the next one).
function activeExam(exams, today) {
  return [...(exams || [])].filter((e) => e.date > today).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0] || null;
}

// Per-topic picture from the student's results. Only topic tests count (subject-wide and
// mistakes/review/retry tests can't be split by topic).
function topicStats({ topics, questionCounts, reviewTopicIds, results, subjectNames }) {
  const byTopic = new Map();
  for (const r of results || []) {
    if (!r.topicId || ["retry", "mistakes", "review"].includes(r.mode)) continue;
    const key = String(r.topicId);
    const pct = r.total ? Math.round((Number(r.score) / Number(r.total)) * 100) : 0;
    const at = new Date(r.createdAt).getTime();
    const s = byTopic.get(key) || { attempts: 0, lastPct: null, lastAt: 0, bestPct: 0 };
    s.attempts += 1;
    s.bestPct = Math.max(s.bestPct, pct);
    if (at >= s.lastAt) { s.lastAt = at; s.lastPct = pct; }
    byTopic.set(key, s);
  }
  const reviews = new Set((reviewTopicIds || []).map(String));
  return (topics || [])
    .map((t) => {
      const id = String(t._id);
      const s = byTopic.get(id) || { attempts: 0, lastPct: null, lastAt: 0, bestPct: 0 };
      return {
        topicId: id,
        name: t.name,
        subjectId: String(t.subjectId),
        subjectName: subjectNames.get(String(t.subjectId)) || "",
        questions: Number(questionCounts.get(id) || 0),
        hasReview: reviews.has(id),
        ...s,
      };
    })
    .filter((t) => t.questions >= MIN_QUESTIONS);
}

// Course order: subjects in the order the student picked them, topics in the order they were
// added (usually the curriculum order), taking one topic from each subject in turn.
function courseOrder(stats, subjectIds = []) {
  const order = (subjectIds || []).map(String);
  const groups = new Map();
  for (const t of stats) {
    if (!groups.has(t.subjectId)) groups.set(t.subjectId, []);
    groups.get(t.subjectId).push(t);
  }
  const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
  const out = [];
  for (let i = 0; out.length < stats.length; i++) for (const k of keys) if (groups.get(k)[i]) out.push(groups.get(k)[i]);
  return out;
}

// How many never-practised topics to start per day so all are covered before the revision days.
function newTopicsPerDay(unpractised, daysLeft) {
  if (!unpractised || daysLeft <= REVISION_DAYS) return 0;
  return Math.ceil(unpractised / (daysLeft - REVISION_DAYS));
}

const mcqLink = (topicId) => `/test/topic/${topicId}?limit=${PLAN_MCQS}`;
function mcqTask(t, reason) {
  return { key: `mcq:${t.topicId}`, type: "mcq", title: t.name, detail: `${Math.min(PLAN_MCQS, t.questions || PLAN_MCQS)} MCQs · ${t.subjectName}${reason ? ` · ${reason}` : ""}`, minutes: MINUTES.mcq, topicId: t.topicId, subjectId: t.subjectId, auto: true, link: mcqLink(t.topicId) };
}
function reviewTask(t) {
  return { key: `review:${t.topicId}`, type: "review", title: t.name, detail: `Quick review · ${t.subjectName}`, minutes: MINUTES.review, topicId: t.topicId, subjectId: t.subjectId, auto: false, link: `/quick-review/topic/${t.topicId}` };
}

// Subjects and essay papers are named by different people: "OBGYN", "PQ - OBGYN", "O&G" and
// "Obstetrics & Gynaecology" are one subject, and so are "PAEDS" and "Paediatrics".
const SAME_SUBJECT = [
  [/\bo\s*(?:&|and|\/)\s*g\b|\bob\s*[-/]?\s*gyn\w*|\bobst\w*|\bgyn(?:a?e)?\w*/g, " obgyn "],
  [/\bpa?ed(?:s|iatrics?)?\b/g, " paediatrics "],
  [/\bpharm(?:acology)?\b/g, " pharmacology "],
  [/\bphysio(?:logy)?\b/g, " physiology "],
  [/\bbiochem(?:istry)?\b/g, " biochemistry "],
  [/\bpsych(?:iatry)?\b/g, " psychiatry "],
  [/\bcomm?(?:unity)?\.?\s+(?:health|med(?:icine)?)\b/g, " communityhealth "],
];
const NOT_SUBJECT = new Set(["and", "the", "for", "practice", "set", "past", "question", "questions", "picture", "pictures", "test", "tests", "mcq", "mcqs", "essay", "essays"]);
function subjectWords(name) {
  let s = String(name || "").toLowerCase();
  for (const [pattern, word] of SAME_SUBJECT) s = s.replace(pattern, word);
  return new Set(s.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !NOT_SUBJECT.has(w)));
}
const sameSubject = (a, b) => { const y = subjectWords(b); return [...subjectWords(a)].some((w) => y.has(w)); };

// Papers are named one sitting at a time: "Mid-posting exam (March)", "End of posting exam (Apr) Batch B",
// "3rd MB;BS Professional Degree Examination (July)". Students pick a kind of exam, not each sitting.
function examKind(name) {
  const s = String(name || "");
  if (/mid[\s-]*posting/i.test(s)) return "Mid posting";
  if (/end[\s-]*of[\s-]*(?:posting|course)/i.test(s)) return "End of posting";
  if (/\bmb\b|mbbs|mb;?\s*bs|professional/i.test(s)) return "MB";
  if (/in[\s-]*course/i.test(s)) return "In-course";
  return s.replace(/\([^)]*\)/g, " ").replace(/\bbatch\s+\w+\b/gi, " ").replace(/,?\s*paper\s+(?:\d+|[ivx]+)\b/gi, " ").replace(/\s+/g, " ").trim() || "Other";
}
// One choice in the exam form: every paper of one kind, e.g. 500L O&G End of posting.
const essayKey = (p) => `${p.level}|${p.subject}|${examKind(p.exam)}`;
// Choices saved while sittings were listed one by one still work.
const essayKeys = (keys) => [...new Set((keys || []).map((k) => { const [level, subject, ...exam] = String(k).split("|"); return essayKey({ level, subject, exam: exam.join("|") }); }))];
// How many essay questions today: one, or two with 1.5 hours or more. With only 15 minutes, essays
// and topics take turns.
function essayCount({ budget, daysLeft }) {
  if (budget < 30) return daysLeft % 2 === 0 ? 1 : 0;
  const other = daysLeft <= REVISION_DAYS ? MINUTES.mock : MINUTES.mcq;
  return Math.min(budget >= 90 ? 2 : 1, Math.floor((budget + 3 - other) / MINUTES.essay));
}
// Shuffles the chosen papers' questions together. The order is fixed for one exam, so a question that
// wasn't done yesterday comes back today.
function shuffleEssays(essays, seed) {
  const rank = (id) => { let h = 2166136261; for (const ch of `${seed}:${id}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); h ^= h >>> 15; return Math.imul(h, 2246822519) >>> 0; };
  return [...essays].sort((a, b) => rank(a.id) - rank(b.id));
}
// Questions not read yet; once all are read, go round again.
function nextEssays(essays, n, { skip = new Set(), turn = 0 } = {}) {
  if (n < 1) return [];
  const left = essays.filter((e) => !skip.has(`essay:${e.id}`));
  const unread = left.filter((e) => !e.read);
  if (unread.length) return unread.slice(0, n);
  return left.map((_, i) => left[(i + turn * n) % left.length]).slice(0, n);
}
function essayTask(q) {
  return { key: `essay:${q.id}`, type: "essay", title: q.topic ? `Essay: ${q.topic}` : "Essay question", detail: q.title, minutes: MINUTES.essay, auto: true, link: `/essays/q/${q.id}` };
}

/**
 * Today's tasks.
 * @param {object} o
 * @param {{date:string, minutesPerDay:number, subjectIds:string[]}} o.exam
 * @param {string} o.today
 * @param {Array} o.stats   from topicStats()
 * @param {string[]} o.pinned  topic ids the student added to their plan
 * @param {boolean} o.hasMistakes
 * @param {Map<string,string>} o.subjectNames
 * @param {Array<{id:string,title:string,topic:string,read:boolean}>} o.essays  questions of the essay papers the student picked, already shuffled
 */
function planForDay({ exam, today, stats, pinned = [], hasMistakes = false, subjectNames = new Map(), essays = [] }) {
  const daysLeft = daysBetween(today, exam.date);
  if (daysLeft <= 0) return [];
  const budget = Number(exam.minutesPerDay) || 45;
  const tasks = [];
  const used = new Set();
  let minutes = 0;
  const essaysToday = nextEssays(essays, essayCount({ budget, daysLeft }), { turn: daysLeft });
  const reserved = essaysToday.length * MINUTES.essay; // kept free, so topics never push the essay out
  const fits = (m) => (tasks.length === 0 && reserved < budget) || (minutes + reserved + m <= budget + 3 && tasks.length + essaysToday.length < MAX_TASKS);
  const add = (task) => {
    if (used.has(task.key) || !fits(task.minutes)) return false;
    tasks.push(task); used.add(task.key); minutes += task.minutes; return true;
  };

  const pool = courseOrder(stats, exam.subjectIds);
  const unpractised = courseOrder(stats.filter((t) => t.attempts === 0), exam.subjectIds);
  const weak = pool.filter((t) => t.attempts > 0 && t.lastPct < WEAK_BELOW).sort((a, b) => a.lastPct - b.lastPct || a.lastAt - b.lastAt);
  const revision = daysLeft <= REVISION_DAYS;

  if (revision) {
    // Rotate a timed mixed test through the exam's subjects, one a day.
    const subjects = (exam.subjectIds || []).map(String).filter((id) => pool.some((t) => t.subjectId === id));
    if (subjects.length) {
      const sid = subjects[(REVISION_DAYS - daysLeft) % subjects.length];
      add({ key: `mock:${sid}`, type: "mock", title: `Timed mixed test`, detail: `20 MCQs · ${subjectNames.get(sid) || ""}`, minutes: MINUTES.mock, subjectId: sid, auto: true, link: `/test/subject/${sid}?mode=random&limit=20` });
    }
  }

  for (const id of pinned.map(String)) {
    const t = pool.find((x) => x.topicId === id);
    if (t) add(mcqTask(t, "you added this"));
  }

  const take = newTopicsPerDay(unpractised.length, daysLeft);
  for (const t of unpractised.slice(0, take)) {
    if (t.hasReview && fits(MINUTES.review + MINUTES.mcq)) add(reviewTask(t));
    add(mcqTask(t, "new topic"));
  }

  for (const t of weak.slice(0, WEAK_FIRST)) add(mcqTask(t, `last score ${t.lastPct}%`));

  if (hasMistakes) add({ key: "mistakes", type: "mistakes", title: "Go over your missed questions", detail: "Mistakes", minutes: MINUTES.mistakes, auto: true, link: "/mistakes" });

  for (const t of weak.slice(WEAK_FIRST)) add(mcqTask(t, `last score ${t.lastPct}%`));

  // Still time left: revisit what they practised longest ago, then start upcoming new topics early.
  const stale = pool.filter((t) => t.attempts > 0 && !used.has(`mcq:${t.topicId}`)).sort((a, b) => a.lastAt - b.lastAt);
  for (const t of stale) add(mcqTask(t, "keep it fresh"));
  for (const t of unpractised.slice(take)) add(mcqTask(t, "new topic"));

  // Mix the essays in with the quick reviews and MCQs, evenly spaced and never between a topic's
  // quick review and its MCQs.
  essaysToday.forEach((q, i) => {
    let at = Math.round(((i + 1) * tasks.length) / (essaysToday.length + 1));
    if (tasks[at - 1]?.type === "review") at += 1;
    tasks.splice(at, 0, essayTask(q));
  });

  return tasks;
}

// Which never-practised topics fall on each of the coming days (for the week strip).
function forecast({ exam, today, stats, days = 6 }) {
  const daysLeft = daysBetween(today, exam.date);
  const unpractised = courseOrder(stats.filter((t) => t.attempts === 0), exam.subjectIds);
  const out = [];
  let index = newTopicsPerDay(unpractised.length, daysLeft); // today's share is already in today's plan
  for (let i = 1; i <= days; i++) {
    const day = addDays(today, i);
    const left = daysBetween(day, exam.date);
    if (left < 0) { out.push({ day, kind: "after" }); continue; }
    if (left === 0) { out.push({ day, kind: "exam" }); continue; }
    if (left <= REVISION_DAYS) { out.push({ day, kind: "revision", topics: [] }); continue; }
    const remaining = unpractised.length - index;
    const n = remaining > 0 ? Math.ceil(remaining / (left - REVISION_DAYS)) : 0;
    out.push({ day, kind: "study", topics: unpractised.slice(index, index + n).map((t) => t.name) });
    index += n;
  }
  return out;
}

// Changes whenever something the plan is built from changes, so today's plan is rebuilt.
function planStamp(exam, pinned) {
  return [String(exam._id), exam.date, exam.minutesPerDay, ...(exam.essays == null ? [] : [`e:${[...exam.essays].sort().join(";")}`]), [...(exam.subjectIds || [])].map(String).sort().join(","), [...(pinned || [])].map(String).sort().join(",")].join("|");
}

// Which of a day's tasks the student's tests that day finished for them. `essaysRead`: ids of the
// essay questions whose answer they opened that day.
function autoDone(tasks, results, essaysRead = new Set()) {
  const done = new Set();
  for (const t of tasks || []) {
    if (!t.auto) continue;
    if (t.type === "essay") { if (essaysRead.has(t.key.slice(6))) done.add(t.key); continue; }
    const hit = (results || []).some((r) => {
      if (t.type === "mcq") return String(r.topicId || "") === String(t.topicId);
      if (t.type === "mock") return String(r.subjectId || "") === String(t.subjectId) && ["random", "subject"].includes(r.mode);
      if (t.type === "mistakes") return r.mode === "mistakes";
      return false;
    });
    if (hit) done.add(t.key);
  }
  return done;
}

module.exports = {
  planStamp, autoDone, mcqLink, subjectWords, sameSubject, examKind, essayKey, essayKeys, essayCount, shuffleEssays, nextEssays, essayTask,
  MINUTES, MINUTE_CHOICES, WEAK_BELOW, REVISION_DAYS, MAX_TASKS, MIN_QUESTIONS,
  lagosDay, longDay, validDay, addDays, courseOrder, daysBetween, dayRange, weekday, activeExam, topicStats, planForDay, forecast, newTopicsPerDay,
};
