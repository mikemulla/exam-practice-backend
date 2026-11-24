const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeSchedule, DAY } = require('../utils/spacedReview');

const t0 = new Date('2026-11-01T10:00:00Z').getTime();
const at = days => new Date(t0 + days * DAY).toISOString();
const attempt = (days, picks) => ({ subjectId: 'S', topicId: 'T', createdAt: at(days), answers: Object.entries(picks).map(([q, ok]) => ({ questionId: q, selectedAnswer: ok === null ? null : ok ? 'x' : 'y', correctAnswer: 'x', questionText: q })) });

test('a mistake is due a day later', () => {
  const [q] = computeSchedule([attempt(0, { A: false })]);
  assert.equal(q.questionId, 'A');
  assert.equal(q.step, 0);
  assert.equal(q.dueAt, t0 + DAY);
});

test('right answers when due stretch the gap 1 → 3 → 7 days, then it is learned', () => {
  let s = computeSchedule([attempt(0, { A: false }), attempt(1, { A: true })]);
  assert.equal(s[0].step, 1);
  assert.equal(s[0].dueAt, t0 + 4 * DAY);
  s = computeSchedule([attempt(0, { A: false }), attempt(1, { A: true }), attempt(4, { A: true })]);
  assert.equal(s[0].step, 2);
  assert.equal(s[0].dueAt, t0 + 11 * DAY);
  s = computeSchedule([attempt(0, { A: false }), attempt(1, { A: true }), attempt(4, { A: true }), attempt(11, { A: true })]);
  assert.equal(s.length, 0, 'learned');
});

test('answering right too early does not count; a mistake resets', () => {
  let s = computeSchedule([attempt(0, { A: false }), attempt(0.1, { A: true }), attempt(0.2, { A: true })]);
  assert.equal(s[0].step, 0, 'same-day cramming ignored');
  s = computeSchedule([attempt(0, { A: false }), attempt(1, { A: true }), attempt(4, { A: false })]);
  assert.equal(s[0].step, 0);
  assert.equal(s[0].misses, 2);
  assert.equal(s[0].dueAt, t0 + 5 * DAY);
});

test('questions never missed are not scheduled; skipped counts as a miss; within 12h of due is fine', () => {
  const s = computeSchedule([attempt(0, { A: true, B: null, C: false }), attempt(0.6, { C: true })]);
  assert.deepEqual(s.map(q => q.questionId).sort(), ['B', 'C']);
  assert.equal(s.find(q => q.questionId === 'C').step, 1, '0.6 days is within 12h of the 1-day mark');
});
