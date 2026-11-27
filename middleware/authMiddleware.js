const jwt = require("jsonwebtoken");

// Optional hook (set in server.js) that records student activity and
// rejects logins an admin has revoked. Returns true/false or a Promise of it.
let userActivityHook = null;
function setUserActivityHook(fn) {
  userActivityHook = typeof fn === "function" ? fn : null;
}

function getBearerToken(req) {
  const authHeader = req.headers.authorization;

  if (!authHeader || typeof authHeader !== "string") return null;

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
    return null;
  }

  return parts[1];
}

function verifyAdminToken(req, res, next) {
  const token = getBearerToken(req);

  if (!token) {
    return res.status(401).json({ message: "No token provided" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }

    req.adminId = decoded.adminId || "primary-admin";
    next();
  } catch (error) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
}

function verifyUserToken(req, res, next) {
  const token = getBearerToken(req);

  if (!token) {
    return res.status(401).json({ message: "No token provided" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (!decoded.userId || decoded.role !== "user") {
      return res.status(403).json({ message: "Invalid user token" });
    }

    req.userId = decoded.userId;
  } catch (error) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }

  if (!userActivityHook) return next();
  const revoked = () => res.status(401).json({ message: "You were signed out. Please log in again." });
  let verdict;
  try {
    verdict = userActivityHook(req, jwt.decode(token));
  } catch {
    return next();
  }
  if (verdict && typeof verdict.then === "function") {
    return verdict.then((ok) => (ok === false ? revoked() : next()), () => next());
  }
  return verdict === false ? revoked() : next();
}

module.exports = { verifyAdminToken, verifyUserToken, setUserActivityHook };
