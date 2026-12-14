const mongoose = require("mongoose");

// A student's place in one system's reading (USMLE → Read by system): the sections they have
// marked as read, where they last were, and the passages they highlighted. Highlights also
// show in the notebook.
const usmleReadingSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    step: { type: String, default: "step1" },
    system: { type: String, required: true },
    done: { type: [String], default: [] },
    last: { type: String, default: null },
    highlights: {
      type: [
        {
          _id: false,
          hid: { type: String, required: true },
          section: { type: String, required: true },
          leaf: { type: String, required: true },
          start: { type: Number, required: true },
          end: { type: Number, required: true },
          text: { type: String, required: true },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
  },
  { timestamps: true },
);
usmleReadingSchema.index({ user: 1, system: 1 }, { unique: true });

module.exports = mongoose.models.UsmleReading || mongoose.model("UsmleReading", usmleReadingSchema);
