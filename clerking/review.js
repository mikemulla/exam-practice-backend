// After marking: the full clerking of the case in the usual order, marked with what came up in the
// student's own clerking. Built from the case file (no AI), so it is always complete and correct.
const { factList } = require("./ai");
const { SYSTEM_LABELS } = require("./format");

const HISTORY_TITLES = [
  ["biodata", "Biodata"],
  ["complaint", "Presenting complaint"],
  ["hpc", "History of presenting complaint"],
  ["negatives", "Important negatives"],
  ["past", "Past medical and surgical history"],
  ["drugs", "Drug history"],
  ["family", "Family history"],
  ["social", "Social history"],
  ["systems", "Review of systems"],
];
const SYSTEM_ORDER = Object.keys(SYSTEM_LABELS);
const capital = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

function fullClerking(c, session) {
  const covered = new Set(session.covered || []);
  const facts = factList(c).map((f, i) => ({ section: f.section, label: capital(f.topic || ""), text: f.says, got: covered.has(i) }));
  const titles = new Map(HISTORY_TITLES);
  // Known sections in clerking order, then anything a case adds (e.g. obstetric history) by first appearance.
  const keys = [...HISTORY_TITLES.map(([k]) => k), ...new Set(facts.map((f) => f.section).filter((k) => !titles.has(k)))];
  const history = keys
    .map((key) => ({
      key,
      title: titles.get(key) || `${capital(key)} history`,
      items: facts.filter((f) => f.section === key).map(({ label, text, got }) => ({ label, text, got })),
    }))
    .filter((s) => s.items.length);

  const examined = new Set(session.examined || []);
  const rank = (k) => (SYSTEM_ORDER.includes(k) ? SYSTEM_ORDER.indexOf(k) : SYSTEM_ORDER.length);
  const examination = Object.keys(c.examination)
    .sort((a, b) => rank(a) - rank(b))
    .map((key) => ({ key, label: SYSTEM_LABELS[key] || capital(key), text: c.examination[key], got: examined.has(key) }));

  const requested = new Set(session.requested || []);
  const investigations = Object.entries(c.investigations).map(([label, text]) => ({ label, text, got: requested.has(label) }));

  const count = (list) => ({ got: list.filter((x) => x.got).length, of: list.length });
  return {
    history,
    examination,
    investigations,
    counts: { history: count(history.flatMap((s) => s.items)), examination: count(examination), investigations: count(investigations) },
  };
}

module.exports = { fullClerking, HISTORY_TITLES };
