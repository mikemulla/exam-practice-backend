// Clerking practice: the case library and consultants.
const fs = require("fs");
const path = require("path");
const { validateCase } = require("./validate");
const { publicCase, canSee, postingsForLevel, POSTINGS, SECTIONS } = require("./format");
const { CONSULTANTS, SHARED_RULES, publicConsultant } = require("./consultants");

const dir = path.join(__dirname, "cases");
const CASES = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort().map((f) => require(path.join(dir, f)));

const problems = CASES.flatMap(validateCase);
if (problems.length) throw new Error(`Clerking cases have problems:\n${problems.join("\n")}`);
const byId = new Map(CASES.map((c) => [c.id, c]));
if (byId.size !== CASES.length) throw new Error("Two clerking cases share an id");

// The case picker for one student: their main postings first, earlier ones after.
function casesForLevel(level) {
  const { main, other } = postingsForLevel(level);
  const list = (posting) => CASES.filter((c) => c.posting === posting && canSee(c, level)).map(publicCase);
  return {
    main: main.map((p) => ({ posting: p, name: POSTINGS[p], cases: list(p) })),
    other: other.map((p) => ({ posting: p, name: POSTINGS[p], cases: list(p) })),
  };
}

module.exports = {
  CASES,
  getCase: (id) => byId.get(id) || null,
  casesForLevel,
  consultants: () => Object.values(CONSULTANTS).map(publicConsultant),
  CONSULTANTS,
  SHARED_RULES,
  SECTIONS,
};
