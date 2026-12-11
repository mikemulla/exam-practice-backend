const mongoose = require("mongoose");

// One student clerking one case. Turns are private to the student.
const turnSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["student", "patient"], required: true },
    text: { type: String, required: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

// Examinations and test results in the order they happened, so they show inside the chat.
const eventSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["exam", "lab"], required: true },
    key: { type: String, required: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

// The viva after marking: a short conversation with the consultant. A consultant turn reacts
// to the student's last reply (text, grade) and asks the next question (ask).
const vivaTurnSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["student", "consultant"], required: true },
    text: { type: String, default: "" },
    ask: { type: String, default: "" },
    grade: { type: String, enum: ["correct", "partly", "wrong", "question"], default: null },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const schema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    caseId: { type: String, required: true },
    language: { type: String, enum: ["english", "pidgin", "mixed"], default: "english" },
    // guided: history sections tick as they're covered, 1-tap test chips. blind: no hints until marked.
    mode: { type: String, enum: ["guided", "blind"], default: "guided" },
    // abandoned: the student chose "Start over"; the case stays in their history but can't be continued.
    status: { type: String, enum: ["clerking", "presented", "marked", "abandoned"], default: "clerking" },
    // The Present form, saved as they type so they can leave and finish it later (or on another device).
    draft: { type: mongoose.Schema.Types.Mixed, default: null },
    draftAt: { type: Date, default: null },
    turns: { type: [turnSchema], default: [] },
    covered: { type: [Number], default: [] }, // which history facts the patient has told
    examined: { type: [String], default: [] }, // systems examined
    requested: { type: [String], default: [] }, // investigation names requested
    events: { type: [eventSchema], default: [] },
    aiCalls: { type: Number, default: 0 },
    // After presenting:
    consultantId: { type: String, default: null },
    presentation: { type: mongoose.Schema.Types.Mixed, default: null },
    marking: { type: mongoose.Schema.Types.Mixed, default: null }, // items, sections, feedback, missed, viva
    score: { type: Number, default: null },
    vivaReply: { type: mongoose.Schema.Types.Mixed, default: null }, // older sessions only: { answer, reply, grade, at }, one reply
    vivaTurns: { type: [vivaTurnSchema], default: [] }, // the viva conversation after the opening question (marking.viva)
    vivaDone: { type: Boolean, default: false },
    busyUntil: { type: Date, default: () => new Date(0) },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
schema.index({ userId: 1, caseId: 1, startedAt: -1 });

module.exports = mongoose.model("ClerkingSession", schema);
