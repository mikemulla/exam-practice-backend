const { test } = require("node:test");
const assert = require("node:assert/strict");
const { acceptContribution, CONTRIBUTION_REWARD } = require("../utils/contributions");

const oid = (n) => String(n).padStart(24, "0");
function store(docs) {
  const match = (d, f) => Object.entries(f).every(([k, v]) => String(d[k] ?? null) === String(v ?? null));
  return {
    docs,
    async findOneAndUpdate(f, change) { const d = docs.find((x) => match(x, f)); if (!d) return null; Object.assign(d, change.$set); return { ...d }; },
    async findById(id) { return docs.find((x) => String(x._id) === String(id)) || null; },
    async updateOne(f, change) { const d = docs.find((x) => match(x, f)); if (d) for (const [k, v] of Object.entries(change.$inc)) d[k] = (d[k] || 0) + v; },
  };
}

test("accepting a student's materials adds 5 AI credits once", async () => {
  const Requests = store([{ _id: oid(1), userId: oid(9), status: "pending", accepted: false, rewardedAt: null }]);
  const Users = store([{ _id: oid(9), tutorBonus: 2 }]);
  assert.equal(CONTRIBUTION_REWARD, 5);
  const first = await acceptContribution({ Requests, Users }, oid(1));
  assert.equal(first.rewarded, true);
  assert.equal(Users.docs[0].tutorBonus, 7);
  assert.equal(Requests.docs[0].status, "reviewed");
  const second = await acceptContribution({ Requests, Users }, oid(1));
  assert.equal(second.rewarded, false, "clicking accept again pays nothing");
  assert.equal(Users.docs[0].tutorBonus, 7);
});

test("a request without a student account is accepted without credits", async () => {
  const Requests = store([{ _id: oid(2), userId: null, status: "pending", rewardedAt: null }]);
  const Users = store([]);
  const out = await acceptContribution({ Requests, Users }, oid(2));
  assert.equal(out.rewarded, false);
  assert.equal(Requests.docs[0].accepted, true);
});
