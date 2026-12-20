// Students who send their school's materials (past questions, notes) through the request form
// earn AI credits when the admin accepts them. Paid once per accepted request.
const CONTRIBUTION_REWARD = 5;

async function acceptContribution({ Requests, Users }, requestId, now = new Date()) {
  const accepted = await Requests.findOneAndUpdate(
    { _id: requestId, rewardedAt: null },
    { $set: { accepted: true, status: "reviewed", rewardedAt: now } },
    { new: true },
  );
  if (!accepted) return { rewarded: false, request: await Requests.findById(requestId) };
  if (accepted.userId) {
    await Users.updateOne({ _id: accepted.userId?._id || accepted.userId }, { $inc: { tutorBonus: CONTRIBUTION_REWARD } });
  }
  return { rewarded: Boolean(accepted.userId), request: accepted };
}

module.exports = { CONTRIBUTION_REWARD, acceptContribution };
