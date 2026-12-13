// Spaced review for flashcards (a simple SM-2 variant).
// Grades: again (forgot), hard, good, easy. Intervals are in days.
const DAY = 86400000;
const GRADES = ["again", "hard", "good", "easy"];

function nextIntervals(card) {
  const i = card.interval || 0;
  const ease = card.ease || 2.5;
  if (i === 0) return { again: 0, hard: 1, good: 2, easy: 4 };
  const hard = Math.max(i + 1, Math.round(i * 1.2));
  const good = Math.max(hard + 1, Math.round(i * ease));
  const easy = Math.max(good + 1, Math.round(i * ease * 1.3));
  return { again: 0, hard, good, easy };
}

function review(card, grade, now = new Date()) {
  if (!GRADES.includes(grade)) throw Object.assign(new Error("grade must be again, hard, good or easy"), { status: 400 });
  const iv = nextIntervals(card);
  let ease = card.ease || 2.5;
  if (grade === "again") ease -= 0.2;
  if (grade === "hard") ease -= 0.15;
  if (grade === "easy") ease += 0.15;
  ease = Math.min(3, Math.max(1.3, Math.round(ease * 100) / 100));
  const interval = iv[grade];
  const due = grade === "again" ? new Date(now.getTime() + 10 * 60000) : new Date(now.getTime() + interval * DAY);
  return {
    interval,
    ease,
    reps: grade === "again" ? 0 : (card.reps || 0) + 1,
    lapses: (card.lapses || 0) + (grade === "again" ? 1 : 0),
    due,
    lastReviewedAt: now,
  };
}

module.exports = { review, nextIntervals, GRADES };
