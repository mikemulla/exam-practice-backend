const test = require("node:test");
const assert = require("node:assert/strict");
const { canAccessLevel, canAccessSubject, pickLevel, accessibleLevels } = require("../utils/levelAccess");

const user = { courseId: "c1", level: 500 };

test("senior students can open their own and earlier levels", () => {
  for (const l of [100, 200, 300, 400, 500]) assert.equal(canAccessLevel(l, 500), true);
  assert.equal(canAccessLevel(600, 500), false);
});

test("subjects must be in the student's course and at or below their level", () => {
  assert.equal(canAccessSubject({ courseId: "c1", level: 200 }, user), true);
  assert.equal(canAccessSubject({ courseId: { _id: "c1" }, level: 400 }, user), true);
  assert.equal(canAccessSubject({ courseId: "c1", level: 600 }, user), false);
  assert.equal(canAccessSubject({ courseId: "c2", level: 200 }, user), false);
  assert.equal(canAccessSubject(null, user), false);
});

test("a 200L student cannot reach later years", () => {
  const junior = { courseId: "c1", level: 200 };
  assert.equal(canAccessSubject({ courseId: "c1", level: 300 }, junior), false);
  assert.equal(pickLevel(500, junior), 200);
});

test("pickLevel falls back to the student's own level for anything invalid", () => {
  assert.equal(pickLevel("300", user), 300);
  assert.equal(pickLevel(undefined, user), 500);
  assert.equal(pickLevel("abc", user), 500);
  assert.equal(pickLevel(250, user), 500);
  assert.deepEqual(accessibleLevels(user), { $lte: 500 });
});

// ---------- moving up a class ----------
const { levelChangeCheck } = require("../utils/levelAccess");
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-01T12:00:00Z");

test("students can move up exactly one level", () => {
  assert.equal(levelChangeCheck({ level: 400 }, 500, NOW).ok, true);
  assert.equal(levelChangeCheck({ level: 400 }, 600, NOW).ok, false);
  assert.equal(levelChangeCheck({ level: 400 }, 300, NOW).ok, false);
  assert.equal(levelChangeCheck({ level: 600 }, 700, NOW).ok, false);
});

test("a move can be undone within a week, not after", () => {
  const moved = { level: 500, previousLevel: 400, levelChangedAt: new Date(NOW - 3 * DAY) };
  assert.deepEqual(levelChangeCheck(moved, 400, NOW), { ok: true, undo: true });
  const old = { ...moved, levelChangedAt: new Date(NOW - 8 * DAY) };
  assert.equal(levelChangeCheck(old, 400, NOW).ok, false);
});

test("students can't move up twice within 60 days", () => {
  assert.equal(levelChangeCheck({ level: 500, previousLevel: 400, levelChangedAt: new Date(NOW - 10 * DAY) }, 600, NOW).ok, false);
  assert.equal(levelChangeCheck({ level: 500, previousLevel: 400, levelChangedAt: new Date(NOW - 61 * DAY) }, 600, NOW).ok, true);
});

// ---------- leaderboard counts only the class's own subjects ----------
const { buildBoard } = require("../routes/leaderboardRoutes");
test("perfect scores on earlier-level subjects don't count on a class leaderboard", async () => {
  const users = [{ _id: "u1", courseId: "c", level: 500 }, { _id: "u2", courseId: "c", level: 500 }];
  const subjects = [{ _id: "s500", courseId: "c", level: 500 }, { _id: "s200", courseId: "c", level: 200 }];
  const results = [
    { userId: "u1", subjectId: "s200", topicId: "t1", mode: "topic", score: 10, total: 10, sessionId: "x1", createdAt: new Date(NOW - DAY) },
    { userId: "u1", subjectId: "s200", topicId: "t2", mode: "topic", score: 10, total: 10, sessionId: "x2", createdAt: new Date(NOW - DAY) },
    { userId: "u2", subjectId: "s500", topicId: "t3", mode: "topic", score: 10, total: 10, sessionId: "x3", createdAt: new Date(NOW - DAY) },
  ];
  const chain = (rows) => ({ select: () => ({ lean: async () => rows }) });
  const User = { find: (f) => chain(users.filter((u) => u.courseId === f.courseId && u.level === f.level)) };
  const Subject = { find: (f) => chain(subjects.filter((x) => x.courseId === f.courseId && x.level === f.level)) };
  const TestResult = {
    find: (q) => chain(q.sessionId === null ? [] : results.filter((r) => q.userId.$in.includes(r.userId) && (!q.subjectId || q.subjectId.$in.includes(r.subjectId)))),
  };
  const board = await buildBoard({ User, TestResult, Subject, courseId: "c", level: 500, period: "all", now: NOW });
  assert.deepEqual(board.rows.map((r) => [r.userId, r.perfects]), [["u2", 1]]);
});
