const crypto = require("crypto");
const express = require("express");

// Paid features, paid on Paystack's own page:
//  - ad-free: ₦1,000 for 30 days without ads
//  - AI credits: packs added to the student's bonus credits (User.tutorBonus), which never expire and are
//    used by the AI tutor and Bo on essays once the free daily credits run out (utils/tutorQuota.js).
// The secret key lives only in the server's environment (PAYSTACK_SECRET_KEY), never in the app.
//
// Test mode: while PAYSTACK_SECRET_KEY is a test key (sk_test_…), only the emails listed in
// PAYSTACK_TEST_USERS (comma-separated) can pay, using Paystack's test cards; every other student
// still sees "Payments open soon". Test payments are marked as tests and left out of the money totals.
// Going live: replace the key with the live one (sk_live_…). Nothing else changes.
//
// Webhooks: Paystack signs each one. We accept either signature:
//  - Paystack-Signature (current): "t=<seconds>,v1=<whk_id>:<hex>", an HMAC-SHA512 of "<t>.<raw body>" keyed with
//    the webhook signing secret (whsec_…, Paystack Dashboard → Developers → API configuration). Set it on Render as
//    PAYSTACK_WEBHOOK_SECRET; test and live mode each have their own.
//  - X-Paystack-Signature (older, deprecated by Paystack): an HMAC-SHA512 of the raw body keyed with the secret key.
const PRICE_NAIRA = 1000;
const PERIOD_DAYS = 30;
const DAY_MS = 86400000;
const CREDIT_PACKS = [
  { id: "c50", credits: 50, naira: 500 },
  { id: "c150", credits: 150, naira: 1000, best: true },
];

function httpError(status, message, extra = {}) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((e) => {
    if (!e.status || e.status >= 500) console.error("billing:", e.message);
    res.status(e.status || 500).json({ message: e.status ? e.message : "Something went wrong. Try again." });
  });

// The two Paystack calls we use. https://paystack.com/docs/api/transaction
function createPaystack({ secretKey, fetchImpl = globalThis.fetch }) {
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`https://api.paystack.co${path}`, {
        method,
        headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw httpError(502, "Couldn't reach Paystack. Check your connection and try again.");
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.status === false) throw httpError(502, json.message || "Paystack didn't accept the request.");
    return json.data;
  }
  return {
    initialize: (body) => call("POST", "/transaction/initialize", body),
    verify: (reference) => call("GET", `/transaction/verify/${encodeURIComponent(reference)}`),
  };
}

function createBillingRouter({
  Payment, User = null, authenticate, authenticateAdmin, paystack = null, secretKey = "",
  appUrl = "https://www.bamboapp.me", now = () => new Date(), price = PRICE_NAIRA, periodDays = PERIOD_DAYS, testers = [],
  webhookSecret = "", log = (...a) => console.warn(...a), packs = CREDIT_PACKS, allowance = null,
}) {
  const router = express.Router();
  const enabled = () => Boolean(paystack && secretKey);
  const testMode = String(secretKey).startsWith("sk_test_");
  const testerEmails = new Set((testers || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean));
  const kobo = price * 100;

  // Can this student pay? Everyone once live; only the listed testers while the key is a test key.
  async function canPay(userId, email) {
    if (!enabled()) return false;
    if (!testMode) return true;
    if (!testerEmails.size || !User) return false;
    const e = email !== undefined ? email : (await User.findById(userId).select("email").lean())?.email;
    return testerEmails.has(String(e || "").trim().toLowerCase());
  }

  // Once the live key is in, test payments (no real money) no longer remove ads.
  async function adFreeUntil(userId) {
    const filter = { user: userId, status: "success", purpose: { $ne: "ai_credits" } };
    if (!testMode) filter.mode = { $ne: "test" };
    const p = await Payment.findOne(filter).sort({ grantedUntil: -1 }).select("grantedUntil").lean();
    return p?.grantedUntil && new Date(p.grantedUntil) > now() ? new Date(p.grantedUntil) : null;
  }
  // The student's AI credits: free ones left today (reset daily) and bonus ones (bought or from invites).
  async function creditStatus(userId) {
    const user = User ? await User.findById(userId).select("email tutorBonus").lean() : null;
    const bonus = Math.max(0, Number(user?.tutorBonus || 0));
    const a = allowance ? await allowance(userId, bonus) : { leftToday: 0, dailyLimit: 0, bonus };
    const payments = await canPay(userId, user?.email || "");
    return {
      packs: packs.map((p) => ({ ...p })),
      payments, testMode: payments && testMode,
      credits: { leftToday: a.leftToday, dailyLimit: a.dailyLimit, bonus: a.bonus, left: a.leftToday + a.bonus },
    };
  }

  async function status(userId) {
    const until = await adFreeUntil(userId);
    const payments = await canPay(userId);
    return { adFree: Boolean(until), adFreeUntil: until, priceNaira: price, periodDays, payments, testMode: payments && testMode };
  }

  // Mark a payment paid and add 30 days, starting from today or from the end of the time already bought.
  // Safe to run twice for the same reference (the return page and Paystack's webhook can both arrive).
  async function grant(reference, data) {
    const pay = await Payment.findOne({ reference }).lean();
    if (!pay) return null;
    if (pay.status === "success") return pay;
    if (!data || data.status !== "success") {
      if (data && ["failed", "reversed"].includes(data.status)) {
        await Payment.updateOne({ reference, status: "pending" }, { $set: { status: "failed", failReason: String(data.gateway_response || data.status).slice(0, 200) } });
      }
      return null;
    }
    if (data.reference !== reference || Number(data.amount) < pay.amountKobo || String(data.currency || "NGN").toUpperCase() !== pay.currency) {
      await Payment.updateOne({ reference, status: { $ne: "success" } }, { $set: { status: "failed", failReason: "Amount or currency didn't match." } });
      return null;
    }
    const paidAt = data.paid_at ? new Date(data.paid_at) : now();
    if (pay.purpose === "ai_credits") {
      // Only the call that marks it paid adds the credits, so the webhook and the return page can't both add them.
      const done = await Payment.findOneAndUpdate(
        { reference, status: { $ne: "success" } },
        { $set: { status: "success", paidAt, channel: String(data.channel || ""), failReason: "" } },
        { returnDocument: "after" },
      ).lean();
      if (done && User) await User.updateOne({ _id: pay.user }, { $inc: { tutorBonus: pay.credits || 0 } });
      return done || Payment.findOne({ reference }).lean();
    }
    const base = (await adFreeUntil(pay.user)) || now();
    const until = new Date(base.getTime() + pay.periodDays * DAY_MS);
    const done = await Payment.findOneAndUpdate(
      { reference, status: { $ne: "success" } },
      { $set: { status: "success", paidAt, channel: String(data.channel || ""), grantedFrom: base, grantedUntil: until, failReason: "" } },
      { returnDocument: "after" },
    ).lean();
    return done || Payment.findOne({ reference }).lean();
  }

  const sameHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  // The current header: t=<seconds>,v1=<key id>:<signature>[,v1=…] (two v1 values while a secret is being rotated).
  function newSignatureOk(header, raw) {
    if (!header || !webhookSecret) return false;
    let t = null;
    const sigs = [];
    for (const part of header.split(",")) {
      const i = part.indexOf("=");
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k === "t") t = Number(v);
      if (k === "v1") sigs.push(v.slice(v.indexOf(":") + 1).toLowerCase());
    }
    if (!Number.isFinite(t) || Math.abs(now().getTime() / 1000 - t) > 300) return false;
    const want = crypto.createHmac("sha512", webhookSecret).update(`${t}.`).update(raw).digest("hex");
    return sigs.some((sig) => sameHex(sig, want));
  }
  function oldSignatureOk(header, raw) {
    if (!header) return false;
    return sameHex(header.toLowerCase(), crypto.createHmac("sha512", secretKey).update(raw).digest("hex"));
  }

  // ---- Paystack calls this when a payment succeeds. No login: the signature proves it is Paystack. ----
  router.post("/paystack/webhook", wrap(async (req, res) => {
    if (!secretKey) return res.status(404).end();
    const raw = req.rawBody;
    const fresh = String(req.get("paystack-signature") || "");
    const old = String(req.get("x-paystack-signature") || "");
    if (!raw || (!fresh && !old)) return res.status(400).end();
    if (!newSignatureOk(fresh, raw) && !oldSignatureOk(old, raw)) {
      // Say which check failed, so it can be fixed from Render's logs. Never logs a key or a signature.
      const keyIds = [...fresh.matchAll(/v1=([^:,]+):/g)].map((m) => m[1]);
      log("billing: webhook signature rejected", JSON.stringify({
        newHeader: Boolean(fresh), newKeyIds: keyIds, webhookSecretSet: Boolean(webhookSecret),
        webhookSecretMode: webhookSecret ? (webhookSecret.startsWith("whsec_") ? "ok-prefix" : "wrong-prefix") : "none",
        oldHeader: Boolean(old), oldLength: old.length, keyMode: testMode ? "test" : "live",
        eventMode: String(req.body?.data?.domain || "?"), bodyBytes: raw.length,
        matchesReserialised: Boolean(old) && oldSignatureOk(old, Buffer.from(JSON.stringify(req.body || {}))),
      }));
      return res.status(401).end();
    }
    const event = req.body || {};
    if (event.event === "charge.success" && event.data?.reference) await grant(String(event.data.reference), event.data);
    res.status(200).json({ ok: true });
  }));

  // ---- Admin: what has been paid ----
  router.get("/admin/payments", authenticateAdmin, wrap(async (req, res) => {
    const status = ["success", "pending", "failed"].includes(req.query.status) ? req.query.status : null;
    const list = await Payment.find(status ? { status } : {}).sort({ createdAt: -1 }).limit(300).lean();
    // Test payments (made with Paystack's test cards before going live) don't count as money in.
    const all = (await Payment.find({ status: "success" }).select("user amountKobo paidAt grantedUntil mode purpose credits").lean()).filter((p) => p.mode !== "test");
    const t = now();
    const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
    const naira = (ps) => ps.reduce((s, p) => s + (p.amountKobo || 0), 0) / 100;
    // Paystack's local fee: 1.5%, plus ₦100 only on payments of ₦2,500 or more, capped at ₦2,000.
    const fee = (p) => { const n = (p.amountKobo || 0) / 100; return Math.min(2000, n * 0.015 + (n >= 2500 ? 100 : 0)); };
    const users = User && list.length
      ? await User.find({ _id: { $in: [...new Set(list.map((p) => String(p.user)))] } }).select("fullName email").lean()
      : [];
    const umap = new Map(users.map((u) => [String(u._id), u]));
    const thisMonth = all.filter((p) => p.paidAt && new Date(p.paidAt) >= monthStart);
    res.json({
      payments: enabled(), mode: !enabled() ? "off" : testMode ? "test" : "live", testers: testMode ? testerEmails.size : 0, priceNaira: price, periodDays,
      totals: {
        paidCount: all.length,
        revenueNaira: naira(all),
        afterFeesNaira: Math.round(naira(all) - all.reduce((s, p) => s + fee(p), 0)),
        thisMonthNaira: naira(thisMonth),
        thisMonthCount: thisMonth.length,
        activeAdFree: new Set(all.filter((p) => p.purpose !== "ai_credits" && p.grantedUntil && new Date(p.grantedUntil) > t).map((p) => String(p.user))).size,
        creditsSold: all.filter((p) => p.purpose === "ai_credits").reduce((s, p) => s + (p.credits || 0), 0),
      },
      list: list.map((p) => {
        const u = umap.get(String(p.user));
        return {
          id: String(p._id), reference: p.reference, status: p.status, mode: p.mode || "live", purpose: p.purpose || "ad_free", credits: p.credits || 0,
          amountNaira: (p.amountKobo || 0) / 100, channel: p.channel,
          createdAt: p.createdAt, paidAt: p.paidAt, grantedUntil: p.grantedUntil, failReason: p.failReason,
          user: { id: String(p.user), name: u?.fullName || "", email: u?.email || "" },
        };
      }),
    });
  }));

  // ---- Students ----
  router.get("/me", authenticate, wrap(async (req, res) => res.json(await status(req.userId))));

  // Open a Paystack payment page for one thing on sale.
  async function startPayment(req, res, { purpose, amountKobo, credits = 0, days = 0, prefix, page }) {
    if (!enabled()) throw httpError(503, "Payments aren't open yet. Check back soon.");
    const user = User ? await User.findById(req.userId).select("email").lean() : null;
    if (!(await canPay(req.userId, user?.email || ""))) throw httpError(503, "Payments aren't open yet. Check back soon.");
    const recent = await Payment.find({ user: req.userId, status: "pending", createdAt: { $gte: new Date(now().getTime() - 3600000) } }).select("_id").lean();
    if (recent.length >= 6) throw httpError(429, "Too many payment attempts. Wait a little and try again.");
    if (!user?.email) throw httpError(400, "Your account needs an email address before you can pay.");
    const reference = `BMB-${prefix}-${now().getTime().toString(36)}-${crypto.randomBytes(5).toString("hex")}`.toUpperCase();
    await Payment.create({ user: req.userId, reference, purpose, credits, amountKobo, currency: "NGN", periodDays: days, mode: testMode ? "test" : "live" });
    const data = await paystack.initialize({
      email: user.email, amount: amountKobo, currency: "NGN", reference,
      callback_url: `${appUrl}/${page}`,
      metadata: { purpose, credits, userId: String(req.userId), cancel_action: `${appUrl}/${page}?cancelled=1` },
    });
    if (!data?.authorization_url) throw httpError(502, "Paystack didn't return a payment page. Try again.");
    res.status(201).json({ authorizationUrl: data.authorization_url, reference });
  }
  // The student is back from Paystack: ask Paystack whether it went through.
  async function verifyPayment(req) {
    const reference = String(req.body?.reference || "").trim().slice(0, 80);
    const pay = reference ? await Payment.findOne({ reference, user: req.userId }).lean() : null;
    if (!pay) throw httpError(404, "We couldn't find that payment.");
    let result = pay;
    if (pay.status !== "success" && enabled()) {
      const data = await paystack.verify(reference);
      result = (await grant(reference, data)) || (await Payment.findOne({ reference }).lean());
    }
    return { reference, status: result.status, purpose: pay.purpose || "ad_free", credits: pay.credits || 0 };
  }

  router.post("/ad-free/start", authenticate, wrap(async (req, res) => {
    await startPayment(req, res, { purpose: "ad_free", amountKobo: kobo, days: periodDays, prefix: "AF", page: "ad-free" });
  }));

  // The student lands back on /ad-free?reference=…; ask Paystack whether it went through.
  router.post("/ad-free/verify", authenticate, wrap(async (req, res) => {
    const payment = await verifyPayment(req);
    res.json({ ...(await status(req.userId)), payment: { reference: payment.reference, status: payment.status } });
  }));

  // ---- AI credits ----
  router.get("/credits", authenticate, wrap(async (req, res) => res.json(await creditStatus(req.userId))));
  router.post("/credits/start", authenticate, wrap(async (req, res) => {
    const pack = packs.find((p) => p.id === String(req.body?.pack || ""));
    if (!pack) throw httpError(400, "Pick a credit pack.");
    await startPayment(req, res, { purpose: "ai_credits", amountKobo: pack.naira * 100, credits: pack.credits, prefix: "CR", page: "credits" });
  }));
  router.post("/credits/verify", authenticate, wrap(async (req, res) => {
    const payment = await verifyPayment(req);
    res.json({ ...(await creditStatus(req.userId)), payment });
  }));

  return router;
}

function createDefaultBillingRouter() {
  const { verifyUserToken, verifyAdminToken } = require("../middleware/authMiddleware");
  const secretKey = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  return createBillingRouter({
    Payment: require("../models/Payment"),
    User: require("../models/User"),
    authenticate: verifyUserToken,
    authenticateAdmin: verifyAdminToken,
    secretKey,
    paystack: secretKey ? createPaystack({ secretKey }) : null,
    appUrl: String(process.env.APP_URL || "https://www.bamboapp.me").replace(/\/+$/, ""),
    testers: String(process.env.PAYSTACK_TEST_USERS || "").split(","),
    webhookSecret: String(process.env.PAYSTACK_WEBHOOK_SECRET || "").trim(),
    allowance: (userId, bonus) => require("../utils/tutorQuota").tutorAllowance(userId, bonus),
  });
}

module.exports = { createBillingRouter, createDefaultBillingRouter, createPaystack, PRICE_NAIRA, PERIOD_DAYS, CREDIT_PACKS };
