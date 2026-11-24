// The mistake bank: every question whose MOST RECENT attempt was wrong (or skipped).
// Answering it correctly later takes it out of the bank automatically.
// `results` must include the answers snapshot; any order is fine.
function computeMistakeBank(results) {
  const byQuestion = new Map();
  const sorted = [...results].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  for (const r of sorted) {
    for (const a of r.answers || []) {
      const id = String(a.questionId);
      const right = a.selectedAnswer != null && a.selectedAnswer === a.correctAnswer;
      const prev = byQuestion.get(id) || { timesWrong: 0 };
      byQuestion.set(id, {
        questionId: id,
        subjectId: String(r.subjectId),
        topicId: r.topicId ? String(r.topicId) : null,
        questionText: a.questionText || prev.questionText || "",
        right,
        timesWrong: prev.timesWrong + (right ? 0 : 1),
        lastAnswer: a.selectedAnswer ?? null,
        correctAnswer: a.correctAnswer,
        lastAt: r.createdAt,
      });
    }
  }
  return [...byQuestion.values()]
    .filter((q) => !q.right)
    .map(({ right: _right, ...q }) => q)
    .sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));
}

module.exports = { computeMistakeBank };
