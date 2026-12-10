// Shape of a clerking case, the marks for each section, and which postings each level sees.

const POSTINGS = {
  medicine: "Medicine",
  surgery: "Surgery",
  paediatrics: "Paediatrics",
  obgyn: "Obstetrics & Gynaecology",
};

// Marks per section, the same way a finals long case is marked (total 100).
const SECTIONS = {
  history: 25,
  examination: 20,
  summary: 10,
  differentials: 15,
  investigations: 15,
  management: 15,
};

// Main postings for each clinical level. Earlier postings stay open as "other postings".
const LEVEL_POSTINGS = {
  400: ["medicine", "surgery"],
  500: ["paediatrics", "obgyn"],
  600: ["medicine", "surgery"],
};

function postingsForLevel(level) {
  const lvl = Number(level);
  if (!(lvl >= 400)) return { main: [], other: [] };
  const main = LEVEL_POSTINGS[lvl] || LEVEL_POSTINGS[600];
  const earlier = Object.entries(LEVEL_POSTINGS)
    .filter(([l]) => Number(l) < lvl)
    .flatMap(([, list]) => list);
  const other = [...new Set(earlier)].filter((p) => !main.includes(p));
  return { main, other };
}

// A student sees a case if they've reached its earliest level (own level and earlier years).
function canSee(c, level) {
  return Number(level) >= Math.min(...c.levels);
}

// What the case picker may show. Never the diagnosis, findings, results or checklist.
function publicCase(c) {
  return {
    id: c.id,
    posting: c.posting,
    levels: c.levels,
    difficulty: c.difficulty,
    ward: c.ward,
    minutes: c.minutes,
    title: c.title,
    complaint: c.complaint,
    avatar: c.avatar,
    patient: { firstName: c.patient.firstName, age: c.patient.age, sex: c.patient.sex },
    speaker: c.speaker.role,
    opening: c.speaker.opening,
  };
}

// Examination systems a student can ask for, in the order a clerking goes.
const SYSTEM_LABELS = {
  general: "General",
  vitals: "Vital signs",
  cvs: "Cardiovascular",
  chest: "Respiratory",
  abdomen: "Abdomen",
  cns: "Neurological",
  fundi: "Fundoscopy",
  msk: "Bones & joints",
  pelvic: "Pelvic / vaginal",
  obstetric: "Obstetric",
  breast: "Breast",
  skin: "Skin",
  ent: "Ear, nose & throat",
  growth: "Growth & development",
  local: "Local examination",
};

// History sections, shown as chips that tick off as the student covers them.
const HISTORY_SECTIONS = [
  ["biodata", "Biodata"],
  ["complaint", "Complaint"],
  ["hpc", "History of complaint"],
  ["past", "Past history"],
  ["drugs", "Drugs"],
  ["family", "Family"],
  ["social", "Social"],
  ["systems", "Systems review"],
];

module.exports = { POSTINGS, SECTIONS, LEVEL_POSTINGS, SYSTEM_LABELS, HISTORY_SECTIONS, postingsForLevel, canSee, publicCase };
