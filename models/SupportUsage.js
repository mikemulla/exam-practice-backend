const mongoose = require("mongoose");

// How many assistant replies the whole site used on one day (a cost ceiling).
const supportUsageSchema = new mongoose.Schema({
  day: { type: String, required: true, unique: true }, // YYYY-MM-DD
  aiCalls: { type: Number, default: 0 },
});

module.exports = mongoose.models.SupportUsage || mongoose.model("SupportUsage", supportUsageSchema);
