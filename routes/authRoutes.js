const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { authLimiter } = require("../middleware/rateLimiter");
const { clientIp } = require("../utils/clientIp");
const { verifyCode, base32Decode } = require("../utils/totp");
const { buildAdminAlert, alertAddress, lagosTime } = require("../utils/adminAlerts");
const { adminSessionVersion } = require("../middleware/authMiddleware");

const MAX_TRIES = 5; // wrong tries from anywhere within TRY_WINDOW_MS lock the login
const TRY_WINDOW_MS = 60 * 60 * 1000;
const LOCK_MS = 60 * 60 * 1000;
const WRONG_CODE_ALERT_GAP_MS = 60 * 60 * 1000;

// The admin login guard kept in MongoDB (one document).
function mongoGuardStore(AdminGuard = require("../models/AdminGuard")) {
  const KEY = "admin";
  return {
    async get() {
      const doc = await AdminGuard.findOneAndUpdate({ key: KEY }, { $setOnInsert: { key: KEY } }, { upsert: true, new: true }).lean();
      return doc;
    },
    set: (fields) => AdminGuard.updateOne({ key: KEY }, { $set: fields }),
    // A code works once: only claim a time step newer than the last one used.
    async claimStep(step) {
      const r = await AdminGuard.updateOne({ key: KEY, lastCodeStep: { $lt: step } }, { $set: { lastCodeStep: step } });
      return r.modifiedCount === 1;
    },
  };
}

function createAuthRouter({ store = mongoGuardStore(), compare = bcrypt.compare, sendEmail = (m) => require("../utils/emailClient").sendEmail(m), now = () => new Date(), limiter = authLimiter } = {}) {
  const router = express.Router();

  const notify = (kind, req, extra = {}) =>
    Promise.resolve()
      .then(() => {
        const mail = buildAdminAlert(kind, { at: now(), ip: clientIp(req), userAgent: req.get("user-agent"), ...extra });
        return sendEmail({ to: alertAddress(), ...mail });
      })
      .catch((e) => console.error("Admin alert email failed:", e.message));

  router.post("/admin-login", limiter, async (req, res) => {
    try {
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const code = String(req.body?.code ?? "").replace(/\s/g, "");
      const hash = process.env.ADMIN_PASSWORD_HASH;
      const secret = String(process.env.ADMIN_TOTP_SECRET || "").trim();
      const twoStep = Boolean(secret);

      if (!hash) return res.status(500).json({ message: "Admin login is not configured" });
      if (twoStep && (!base32Decode(secret) || base32Decode(secret).length < 10)) {
        return res.status(500).json({ message: "The authenticator setting on the server (ADMIN_TOTP_SECRET) isn't valid. Fix it on Render." });
      }
      if (!password) return res.status(400).json({ message: "Enter the admin password." });
      if (twoStep && !code) return res.status(400).json({ message: "Enter the 6-digit code from your authenticator app.", needCode: true });

      const at = now();
      const guard = (await store.get()) || {};
      if (guard.lockedUntil && new Date(guard.lockedUntil) > at) {
        return res.status(429).json({ message: `Admin login is locked until ${lagosTime(new Date(guard.lockedUntil))} (Lagos time) after too many wrong tries.`, lockedUntil: guard.lockedUntil });
      }

      const rightPassword = await compare(password, hash);
      const step = twoStep ? verifyCode(secret, code, { now: at.getTime() }) : 0;
      const ok = rightPassword && (!twoStep || step !== null);

      if (!ok) {
        const recent = (guard.failures || []).filter((f) => at - new Date(f.at) < TRY_WINDOW_MS);
        recent.push({ at, rightPassword: Boolean(rightPassword) });
        if (recent.length >= MAX_TRIES) {
          const lockedUntil = new Date(at.getTime() + LOCK_MS);
          await store.set({ failures: [], lockedUntil });
          notify("locked", req, { lockedUntil, tries: recent.length, rightPassword: recent.filter((f) => f.rightPassword).length });
          return res.status(429).json({ message: `Too many wrong tries. Admin login is locked until ${lagosTime(lockedUntil)} (Lagos time).`, lockedUntil });
        }
        const fields = { failures: recent };
        if (rightPassword && twoStep && (!guard.wrongCodeAlertAt || at - new Date(guard.wrongCodeAlertAt) > WRONG_CODE_ALERT_GAP_MS)) {
          fields.wrongCodeAlertAt = at;
          notify("wrong-code", req);
        }
        await store.set(fields);
        return res.status(401).json({ message: twoStep ? "That password or code isn't right." : "That password isn't right." });
      }

      if (twoStep && !(await store.claimStep(step))) {
        return res.status(401).json({ message: "That code was already used. Wait for the next code in your app, then try again." });
      }
      await store.set({ failures: [], lockedUntil: null });

      const token = jwt.sign(
        { role: "admin", adminId: process.env.ADMIN_ID || "primary-admin", sv: adminSessionVersion(), mfa: twoStep },
        process.env.JWT_SECRET,
        { expiresIn: "8h" },
      );
      notify("signin", req, { twoStep });
      res.json({ message: "Login successful", token });
    } catch (error) {
      console.error("Admin login error:", error);
      res.status(500).json({ message: "Admin login failed" });
    }
  });

  return router;
}

module.exports = createAuthRouter();
module.exports.createAuthRouter = createAuthRouter;
module.exports.mongoGuardStore = mongoGuardStore;
