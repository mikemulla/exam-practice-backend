const mongoose = require("mongoose");

// Promotional / announcement images embedded in admin check-in emails.
// Served publicly by unguessable token at /api/check-in-images/:token so email clients can load them.
const checkInImageSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true, index: true },
    data: { type: String, required: true, select: false }, // base64
    contentType: { type: String, required: true },
    size: { type: Number, default: 0 },
    sha256: { type: String, required: true, unique: true },
    originalName: { type: String, default: "" },
  },
  { timestamps: true },
);

module.exports = mongoose.model("CheckInImage", checkInImageSchema);
