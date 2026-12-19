const mongoose = require("mongoose");

// A student whose course and level has no subjects yet tells us how to reach their class:
// their course rep's phone number and/or a Google Drive link to past questions.
// One per student (sending again updates it).
const classLeadSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    courseId: { type: mongoose.Schema.Types.ObjectId, ref: "Course", required: true, index: true },
    level: { type: Number, required: true, enum: [100, 200, 300, 400, 500, 600] },
    repPhone: { type: String, default: "", trim: true }, // stored as +234XXXXXXXXXX
    driveLink: { type: String, default: "", trim: true },
    status: { type: String, enum: ["new", "contacted"], default: "new" },
  },
  { timestamps: true },
);

classLeadSchema.index({ courseId: 1, level: 1, createdAt: -1 });

module.exports = mongoose.model("ClassLead", classLeadSchema);
