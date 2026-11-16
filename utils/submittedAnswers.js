const { problem } = require("./tutor");

async function snapshotAnswers({ answers, total, subjectId, topicId, Question }) {
  if (!Array.isArray(answers) || answers.length !== total || answers.length > 2000) {
    throw problem(400, "Submit one answer entry for each question in this test.");
  }
  const ids = answers.map(a => a?.questionId);
  if (ids.some(id => typeof id !== "string" || !/^[a-fA-F0-9]{24}$/.test(id)) || new Set(ids).size !== ids.length) {
    throw problem(400, "The submitted question list is invalid or contains duplicates.");
  }
  const query = { _id: { $in: ids }, subjectId, ...(topicId ? { topicId } : {}) };
  const questions = await Question.find(query).select("questionText options correctAnswer explanation imageSize imageContentType").lean();
  const byId = new Map(questions.map(q => [String(q._id), q]));
  return answers.map(entry => {
    const question = byId.get(entry.questionId);
    if (!question) throw problem(400, "A submitted question no longer belongs to this test. Please start a new test.");
    const selectedAnswer = entry.selectedAnswer ?? null;
    if (selectedAnswer !== null && (typeof selectedAnswer !== "string" || !question.options.includes(selectedAnswer))) {
      throw problem(400, "A submitted answer is not one of the question's options.");
    }
    return { questionId: question._id, questionText: question.questionText,
      options: [...question.options], correctAnswer: question.correctAnswer,
      explanation: question.explanation, selectedAnswer,
      hasImage: Boolean(question.imageSize || question.imageContentType) };
  });
}
module.exports = { snapshotAnswers };
