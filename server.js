const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");

require("dotenv").config();

const { apiLimiter } = require("./middleware/rateLimiter");

const app = express();

const INSTANCE_STARTED_AT = new Date().toISOString();
const INSTANCE_ID = `${process.pid}-${Date.now()}`;

console.log("INSTANCE STARTED:", {
  instanceId: INSTANCE_ID,
  pid: process.pid,
  startedAt: INSTANCE_STARTED_AT,
  nodeVersion: process.version,
});

// Render and Vercel use reverse proxies.
// This must be configured before middleware that reads the client IP.
app.set("trust proxy", 1);

app.use(helmet());

app.use(
  express.json({
    limit: "8mb",
    // Keep the raw body for payment webhooks: Paystack signs the exact bytes it sends.
    verify: (req, _res, buf) => {
      if (req.originalUrl.startsWith("/api/billing/")) req.rawBody = buf;
    },
  }),
);

app.use(
  express.urlencoded({
    extended: true,
    limit: "8mb",
  }),
);

// Serve uploaded files if any route uses disk storage.
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  : ["http://localhost:5173", "http://localhost:5174"];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests without an Origin header, such as Postman,
    // Render health checks, and direct browser navigation.
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    console.error("CORS BLOCKED:", {
      origin,
      allowedOrigins,
    });

    return callback(new Error(`CORS: origin ${origin} not allowed`));
  },

  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],

  allowedHeaders: ["Content-Type", "Authorization"],

  credentials: true,
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

/*
  Global request logger.

  This logs when every request starts and when it finishes.
  A request that logs REQUEST START but never logs REQUEST END
  is hanging somewhere inside the backend.
*/
app.use((req, res, next) => {
  const startedAt = Date.now();

  const requestId = req.get("Rndr-Id") || req.get("X-Request-Id") || "none";

  const cloudflareRay = req.get("CF-Ray") || "none";

  console.log("REQUEST START:", {
    method: req.method,
    path: req.originalUrl,
    requestId,
    cloudflareRay,
    timestamp: new Date().toISOString(),
  });

  res.on("finish", () => {
    console.log("REQUEST END:", {
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - startedAt,
      requestId,
      cloudflareRay,
      timestamp: new Date().toISOString(),
    });
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      console.warn("REQUEST CLOSED BEFORE COMPLETION:", {
        method: req.method,
        path: req.originalUrl,
        durationMs: Date.now() - startedAt,
        requestId,
        cloudflareRay,
      });
    }
  });

  next();
});

/*
  Root endpoint.

  This confirms that Express is responding.
  It does not query MongoDB.
*/
app.get("/", (_req, res) => {
  res.status(200).json({
    message: "Exam Practice API is running",
    instanceId: INSTANCE_ID,
    startedAt: INSTANCE_STARTED_AT,
    timestamp: new Date().toISOString(),
  });
});

/*
  Health endpoint.

  Render should use /health as the Health Check Path.
  This checks both Express and MongoDB.
*/
app.get("/health", async (_req, res) => {
  const mongoState = mongoose.connection.readyState;

  const mongoStateDescriptions = {
    0: "disconnected",
    1: "connected",
    2: "connecting",
    3: "disconnecting",
  };

  const baseResponse = {
    instanceId: INSTANCE_ID,
    startedAt: INSTANCE_STARTED_AT,
    uptimeSeconds: Math.floor(process.uptime()),
    memory: process.memoryUsage(),
    mongoState,
    mongoStateDescription: mongoStateDescriptions[mongoState] || "unknown",
    timestamp: new Date().toISOString(),
  };

  if (mongoState !== 1) {
    return res.status(503).json({
      status: "unhealthy",
      ...baseResponse,
    });
  }

  try {
    await mongoose.connection.db.admin().ping();

    return res.status(200).json({
      status: "ok",
      ...baseResponse,
    });
  } catch (error) {
    console.error("HEALTH CHECK DATABASE ERROR:", error);

    return res.status(503).json({
      status: "unhealthy",
      ...baseResponse,
      mongoStateDescription: "database ping failed",
    });
  }
});

/*
  These logs are specifically for diagnosing the global API limiter.

  Interpretation:

  BEFORE LIMITER appears, but AFTER LIMITER does not:
  The request is getting stuck inside apiLimiter.

  BEFORE LIMITER and AFTER LIMITER both appear:
  The problem is later in the route or another middleware.

  Neither appears:
  The request did not reach Express.
*/
app.use("/api", (req, _res, next) => {
  console.log("BEFORE LIMITER:", {
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    timestamp: new Date().toISOString(),
  });

  next();
});

app.use("/api", apiLimiter);

app.use("/api", (req, _res, next) => {
  console.log("AFTER LIMITER:", {
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    timestamp: new Date().toISOString(),
  });

  next();
});

// Import routes.
const subjectRoutes = require("./routes/subjectRoutes");
const topicRoutes = require("./routes/topicRoutes");
const questionRoutes = require("./routes/questionRoutes");
const requestRoutes = require("./routes/requestRoutes");
const authRoutes = require("./routes/authRoutes");
const courseRoutes = require("./routes/courseRoutes");
const userAuthRoutes = require("./routes/userAuthRoutes");
const resultRoutes = require("./routes/resultRoutes");
const tutorRoutes = require("./routes/tutorRoutes");
const { createDefaultTestRouter } = require("./routes/testRoutes");
const { createDefaultLeaderboardRouter } = require("./routes/leaderboardRoutes");
const { createDefaultReportRouter } = require("./routes/reportRoutes");
const { createDefaultDigestRouter } = require("./routes/digestRoutes");
const { createSessionRouter } = require("./routes/sessionRoutes");
const { createDefaultAdminRouter } = require("./routes/adminRoutes");
const { createActivityHook, backfillLastSeen } = require("./utils/activity");
const { setUserActivityHook } = require("./middleware/authMiddleware");
const { isDigestWindow } = require("./utils/weeklyDigest");
const notificationRoutes = require("./routes/notificationRoutes");
const badgeRoutes = require("./routes/badgeRoutes");
const contactRoutes = require("./routes/contactRoutes");
const quickReviewRoutes = require("./routes/quickReviewRoutes");

// Register routes.
app.use("/api/quick-reviews", quickReviewRoutes);

app.use("/api/contact", contactRoutes);

app.use("/api/subjects", subjectRoutes);

app.use("/api/topics", topicRoutes);

app.use("/api/questions", questionRoutes);
app.use("/api/question-images", require("./routes/questionImageRoutes").createDefaultQuestionImageRouter());
app.use("/api/check-in-images", require("./routes/checkInImageRoutes").createDefaultCheckInImageRouter());

app.use("/api/requests", requestRoutes);

app.use("/api/auth", authRoutes);

app.use("/api/courses", courseRoutes);

app.use("/api/users", userAuthRoutes);

app.use("/api/results", resultRoutes);
app.use("/api/results", tutorRoutes);

app.use("/api/tests", createDefaultTestRouter());
app.use("/api/invites", require("./routes/inviteRoutes").createDefaultInviteRouter());
app.use("/api/challenges", require("./routes/challengeRoutes").createDefaultChallengeRouter());
app.use("/api/clerking", require("./routes/clerkingRoutes").createDefaultClerkingRouter());
app.use("/api/usmle", tutorRoutes.createUsmleTutorRouter());
app.use("/api/usmle", require("./routes/usmleRoutes").createDefaultUsmleRouter());
app.use("/api/billing", require("./routes/billingRoutes").createDefaultBillingRouter());
app.use("/api/support", require("./routes/supportRoutes").createDefaultSupportRouter());
app.use("/api/essays", require("./routes/essayRoutes").createDefaultEssayRouter());
app.use("/api/class-leads", require("./routes/classLeadRoutes").createDefaultClassLeadRouter());
app.use("/api/pictures", require("./routes/pictureRoutes").createDefaultPictureRouter());
app.use("/api/offline", require("./routes/offlineRoutes").createDefaultOfflineRouter());
app.use("/api/study-plan", require("./routes/studyPlanRoutes").createDefaultStudyPlanRouter());
app.use("/api/flashcards", require("./routes/flashcardRoutes").createDefaultFlashcardRouter());
app.use("/api/pq-insights", require("./routes/pqInsightRoutes").createDefaultPqInsightRouter());

app.use("/api/leaderboard", createDefaultLeaderboardRouter());

app.use("/api/reports", createDefaultReportRouter());

// Remember when students were last active (for the admin Students page).
const activityHook = createActivityHook({
  User: require("./models/User"),
  UserActivityDay: require("./models/UserActivityDay"),
});
if (process.env.NODE_ENV !== "test") setUserActivityHook(activityHook);
// Invites and challenges for admins (mounted before /api/admin so it isn't caught there).
app.use("/api/admin/growth", require("./routes/adminGrowthRoutes").createDefaultAdminGrowthRouter());
app.use("/api/admin", createDefaultAdminRouter({ forgetSession: activityHook.forget }));

app.use("/api/me", createSessionRouter({ User: require("./models/User") }));

const digest = createDefaultDigestRouter();
app.use("/api/digest", digest.router);

// Weekly progress email: checks every hour and sends on Sunday evening (Lagos time).
// Students emailed in the last 6 days are skipped, so running more than once is safe.
// Set DIGEST_AUTO=off to disable (for example if an external scheduler calls /api/digest/run).
if (process.env.DIGEST_AUTO !== "off" && process.env.NODE_ENV !== "test") {
  const tick = () => {
    if (!isDigestWindow(new Date()) || !process.env.BREVO_API_KEY || !process.env.EMAIL_FROM_EMAIL) return;
    digest.run({ trigger: "schedule" }).catch((error) => console.error("Scheduled weekly email failed:", error));
  };
  setInterval(tick, 60 * 60 * 1000).unref();
  setTimeout(tick, 60 * 1000).unref();
}

// New Year card with each student's totals for the year: 1 January from 8am Lagos time (2 January for anyone left over).
// Each student gets it once. Set YEARCARD_AUTO=off to disable.
if (process.env.YEARCARD_AUTO !== "off" && process.env.NODE_ENV !== "test") {
  const { isYearCardWindow, runYearCards } = require("./utils/yearCard");
  const cardTick = () => {
    if (!isYearCardWindow(new Date()) || !process.env.BREVO_API_KEY || !process.env.EMAIL_FROM_EMAIL) return;
    runYearCards({
      User: require("./models/User"),
      TestResult: require("./models/TestResult"),
      DigestRun: require("./models/DigestRun"),
      sendEmail: require("./utils/emailClient").sendEmail,
    }).catch((error) => console.error("New Year cards failed:", error));
  };
  setInterval(cardTick, 10 * 60 * 1000).unref();
  setTimeout(cardTick, 60 * 1000).unref();
}

// Daily 7pm reminder notifications (web push). An outside scheduler can call
// POST /api/push/run at 7pm Lagos time; the hourly check below is a backup for when the server is awake.
const { createDefaultPushRouter } = require("./routes/pushRoutes");
const { isReminderWindow, pushConfigured } = require("./utils/pushReminders");
const push = createDefaultPushRouter();
app.use("/api/push", push.router);
if (process.env.PUSH_AUTO !== "off" && process.env.NODE_ENV !== "test") {
  const pushTick = () => {
    if (!pushConfigured() || !isReminderWindow(new Date())) return;
    push.run({ now: new Date() }).catch((error) => console.error("Daily reminders failed:", error));
  };
  setInterval(pushTick, 15 * 60 * 1000).unref();
  setTimeout(pushTick, 60 * 1000).unref();
}

// Automatic check-in emails: once a day, only after an admin switches them on (Admin → Student emails).
const checkIns = require("./routes/checkInRoutes").createDefaultCheckInRouter();
app.use("/api/check-ins", checkIns.router);
app.use("/api/survey", require("./routes/surveyRoutes").createDefaultSurveyRouter());
if (process.env.CHECKIN_AUTO !== "off" && process.env.NODE_ENV !== "test") {
  const { isCheckInWindow } = require("./utils/autoCheckIn");
  const checkInTick = () => {
    if (!isCheckInWindow(new Date()) || !process.env.BREVO_API_KEY || !process.env.EMAIL_FROM_EMAIL) return;
    checkIns.run().catch((error) => console.error("Automatic check-ins failed:", error));
  };
  setInterval(checkInTick, 30 * 60 * 1000).unref();
  setTimeout(checkInTick, 2 * 60 * 1000).unref();
}

app.use("/api/notifications", notificationRoutes);

app.use("/api/badges", badgeRoutes);

/*
  Unknown route handler.

  This should remain after all valid routes.
*/
app.use((req, res) => {
  res.status(404).json({
    message: "Route not found",
    method: req.method,
    path: req.originalUrl,
  });
});

/*
  Central Express error handler.

  This should be the final Express middleware.
*/
app.use((error, req, res, _next) => {
  console.error("REQUEST ERROR:", {
    method: req.method,
    path: req.originalUrl,
    message: error.message,
    stack: error.stack,
    timestamp: new Date().toISOString(),
  });

  const status = error.status || error.statusCode || 500;

  const message =
    process.env.NODE_ENV === "production"
      ? "Something went wrong. Please try again."
      : error.message;

  if (res.headersSent) {
    return;
  }

  res.status(status).json({
    message,
  });
});

const PORT = process.env.PORT || 5000;

/*
  Start Express independently of MongoDB.

  This lets /health respond even if MongoDB is temporarily slow
  or disconnected.
*/
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});

/*
  MongoDB event monitoring.
*/
mongoose.connection.on("connected", () => {
  console.log("MONGODB EVENT: connected");
});

mongoose.connection.on("disconnected", () => {
  console.warn("MONGODB EVENT: disconnected");
});

mongoose.connection.on("reconnected", () => {
  console.log("MONGODB EVENT: reconnected");
});

mongoose.connection.on("error", (error) => {
  console.error("MONGODB EVENT: error", error);
});

/*
  Connect to MongoDB with explicit timeouts.

  These prevent a failed database connection from hanging indefinitely.
*/
mongoose
  .connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
    socketTimeoutMS: 45000,
    maxPoolSize: 10,
    minPoolSize: 0,
  })
  .then(() => {
    console.log("MongoDB connected");
    // Students active before tracking began get a "last seen" from their latest test.
    backfillLastSeen({ User: require("./models/User"), TestResult: require("./models/TestResult") })
      .then((n) => n && console.log(`Filled in last-seen for ${n} students`))
      .catch((error) => console.error("Last-seen backfill failed:", error.message));
  })
  .catch((error) => {
    console.error("MongoDB connection failed:", error);
  });

/*
  Process-level error logs.

  These help identify failures that Express cannot catch.
*/
process.on("uncaughtException", (error) => {
  console.error("UNCAUGHT EXCEPTION:", {
    message: error.message,
    stack: error.stack,
    timestamp: new Date().toISOString(),
  });
});

process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION:", {
    reason,
    timestamp: new Date().toISOString(),
  });
});

/*
  Graceful shutdown.

  Render sends SIGTERM when stopping or replacing an instance.
*/
let isShuttingDown = false;

const shutdown = async (signal) => {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;

  console.log(`${signal} received. Shutting down gracefully.`);

  server.close(async () => {
    try {
      await mongoose.connection.close();

      console.log("MongoDB connection closed");
    } catch (error) {
      console.error("Error while closing MongoDB connection:", error);
    } finally {
      process.exit(0);
    }
  });

  setTimeout(() => {
    console.error("Forced shutdown after 10 seconds");

    process.exit(1);
  }, 10000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("SIGINT", () => shutdown("SIGINT"));
