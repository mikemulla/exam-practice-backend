const rateLimit = require("express-rate-limit");
const jwt = require("jsonwebtoken");

// Helper function to safely generate IP-based keys with IPv6 support
function ipKeyGenerator(req) {
  const xff = req.headers["x-forwarded-for"];
  if (xff) {
    return xff.split(",")[0].trim();
  }
  return req.ip;
}

// Many students share one internet address (campus Wi-Fi, mobile networks). Someone signed in
// gets a limit of their own, so a busy class can't use up each other's.
function signedInId(req) {
  const match = /^Bearer\s+(\S+)$/.exec(String(req.headers.authorization || "").trim());
  if (!match) return null;
  try {
    const d = jwt.verify(match[1], process.env.JWT_SECRET);
    if (d.role === "user" && d.userId) return `user:${d.userId}`;
    if (d.role === "admin") return `admin:${ipKeyGenerator(req)}`;
  } catch {
    /* expired or fake login: count it by address */
  }
  return null;
}

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: "Too many attempts. Please try again in 15 minutes." },
  keyGenerator: ipKeyGenerator,
});

// Student login and signup: 10 wrong tries for one email, so one person's typos don't lock out the
// whole campus, and a high ceiling for the address to stop password guessing across many emails.
const loginTries = (max, keyGenerator) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { message: "Too many attempts. Please try again in 15 minutes." },
  keyGenerator,
});
const studentLoginLimiter = [
  loginTries(100, ipKeyGenerator),
  loginTries(10, (req) => `${ipKeyGenerator(req)}|${String(req.body?.email || "").trim().toLowerCase().slice(0, 200)}`),
];

const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many password reset requests. Try again in an hour.",
  },
  keyGenerator: ipKeyGenerator,
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many reset attempts. Try again later." },
  keyGenerator: ipKeyGenerator,
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (signedInId(req) ? 180 : 400),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please slow down." },
  keyGenerator: (req) => signedInId(req) || ipKeyGenerator(req),
});

const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many admin requests. Please slow down." },
  keyGenerator: ipKeyGenerator,
});

const subjectRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many subject requests. Try again later." },
  keyGenerator: ipKeyGenerator,
});

module.exports = {
  authLimiter,
  studentLoginLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  apiLimiter,
  adminLimiter,
  subjectRequestLimiter,
};
