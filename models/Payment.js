const mongoose = require("mongoose");

// A Paystack payment: 30 days without ads (₦1,000), or a pack of AI credits.
// Card details never touch Bambo: students pay on Paystack's page and we only keep the reference.
const paymentSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reference: { type: String, required: true, unique: true },
    purpose: { type: String, enum: ["ad_free", "ai_credits"], default: "ad_free" },
    credits: { type: Number, default: 0 }, // AI credits bought (purpose ai_credits)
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
