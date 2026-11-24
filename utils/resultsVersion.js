// Bumped whenever a test result is saved, so cached leaderboards know to refresh.
let version = 0;
module.exports = {
  bumpResultsVersion() {
    version += 1;
  },
  getResultsVersion() {
    return version;
  },
};
