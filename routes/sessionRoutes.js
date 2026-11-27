const express = require("express");
const jwt = require("jsonwebtoken");
const { verifyUserToken } = require("../middleware/authMiddleware");

const LOGIN_DAYS = "7d";
const MAX_ONBOARDING_VERSION = 100;

function createSessionRouter({ User }) {
  const router = express.Router();
  router.use(verifyUserToken);

  // Keep active students logged in: swap a valid login for a fresh 7-day one.
  router.post("/refresh", async (req, res) => {
    try {
      const raw = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const issuedAt = (jwt.decode(raw)?.iat || 0) * 1000;
      const user = await User.findById(req.userId).select("passwordChangedAt sessionsRevokedAt");
      if (!user) return res.status(401).json({ message: "Please log in again." });
      // A password reset ends every login made before it.
      const cutoffs = [user.passwordChangedAt, user.sessionsRevokedAt].filter(Boolean).map((d) => new Date(d).getTime() - 1000);
      if (cutoffs.some((cutoff) => issuedAt < cutoff)) {
        return res.status(401).json({ message: "You were signed out. Please log in again." });
      }
      const token = jwt.sign({ userId: String(user._id), role: "user" }, process.env.JWT_SECRET, { expiresIn: LOGIN_DAYS });
      res.json({ token });
    } catch (error) {
      console.error("Refresh login error:", error);
      res.status(500).json({ message: "Couldn't refresh your login" });
    }
  });

  router.get("/onboarding", async (req, res) => {
    const user = await User.findById(req.userId).select("onboardingVersion");
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ version: Number(user.onboardingVersion || 0) });
  });

  router.put("/onboarding", async (req, res) => {
    const version = Number(req.body?.version);
    if (!Number.isInteger(version) || version < 0 || version > MAX_ONBOARDING_VERSION) {
      return res.status(400).json({ message: "Invalid version" });
    }
    await User.updateOne({ _id: req.userId }, { $set: { onboardingVersion: version } });
    res.json({ version });
  });

  // The app tells us whether it was opened from the home-screen icon.
  router.post("/ping", async (req, res) => {
    const installed = req.body?.display === "standalone";
    await User.updateOne({ _id: req.userId }, { $set: { lastInstalled: installed } });
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createSessionRouter };
