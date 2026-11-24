// Spaced review worked out from a student's saved answers. No extra data needed.
//   Wrong answer      -> due again in 1 day (and resets progress).
//   Right answer when due (or within 12h before) -> next gap: 3 days, then 7 days, then learned.
//   Right answer too early (e.g. twice in one sitting) -> doesn't move it forward.
const DAY = 24 * 60 * 60 * 1000;
const GAPS_DAYS = [1, 3, 7]; // step 0 after a mistake, then 3 and 7 days
const EARLY_GRACE = 12 * 60 * 60 * 1000;

function computeSchedule(results) {
  const state = new Map();
  const sorted = [...results].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  for (const r of sorted) {
    const t = new Date(r.createdAt).getTime();
    for (const a of r.answers || []) {
      const id = String(a.questionId);
      const right = a.selectedAnswer != null && a.selectedAnswer === a.correctAnswer;
      const s = state.get(id);
      const base = {
        questionId: id,
        subjectId: String(r.subjectId),
        topicId: r.topicId ? String(r.topicId) : null,
        questionText: a.questionText || s?.questionText || "",
        correctAnswer: a.correctAnswer,
      };
      if (!right) {
        state.set(id, { ...base, step: 0, dueAt: t + GAPS_DAYS[0] * DAY, misses: (s?.misses || 0) + 1, lastAt: t });
      } else if (s && t >= s.dueAt - EARLY_GRACE) {
        const step = s.step + 1;
        if (step >= GAPS_DAYS.length) state.delete(id); // learned
        else state.set(id, { ...s, ...base, step, dueAt: t + GAPS_DAYS[step] * DAY, lastAt: t });
      }
    }
  }
  return [...state.values()].sort((a, b) => a.dueAt - b.dueAt);
}

module.exports = { computeSchedule, GAPS_DAYS, DAY };
