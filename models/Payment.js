const mongoose = require("mongoose");

// A Paystack payment. Today the only thing on sale is 30 days without ads (₦1,000).
// Card details never touch Bambo: students pay on Paystack's page and we only keep the reference.
const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reference: { type: String, required: true, unique: true },
    purpose: { type: String, enum: ["ad_free"], default: "ad_free" },
    amountKobo: { type: Number, required: true }, // ₦1,000 = 100000 kobo
    currency: { type: String, default: "NGN" },
    periodDays: { type: Number, default: 30 },
    status: { type: String, enum: ["pending", "success", "failed"], default: "pending" },
    channel: { type: String, default: "" }, // card, bank_transfer, ussd…
    paidAt: { type: Date, default: null },
    grantedFrom: { type: Date, default: null },
    grantedUntil: { type: Date, default: null }, // ads are off until this time
    failReason: { type: String, default: "" },
    mode: { type: String, enum: ["test", "live"], default: "live" }, // test = made with a Paystack test key and test card
  },
  { timestamps: true },
);
paymentSchema.index({ user: 1, status: 1, grantedUntil: -1 });
paymentSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.models.Payment || mongoose.model("Payment", paymentSchema);
