const mongoose = require("mongoose");

// A picture library for questions. Each picture is stored once under a unique name,
// and any number of questions can point to it with Question.imageName.
const questionImageSchema = new mongoose.Schema(
  {
    // Lower-case letters, numbers, - and _, for example "anat-b3-histo-07".
    name: { type: String, required: true, unique: true, trim: true, lowercase: true, maxlength: 80 },
    data: { type: String, required: true, select: false }, // base64
    contentType: { type: String, required: true },
    size: { type: Number, default: 0 },
    // Fingerprint of the file, so the same picture is never stored twice.
    sha256: { type: String, required: true, unique: true },
    originalName: { type: String, default: "" },
  },
  { timestamps: true },
);

module.exports = mongoose.model("QuestionImage", questionImageSchema);
