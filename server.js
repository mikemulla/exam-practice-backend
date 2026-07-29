const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");

require("dotenv").config();

const { apiLimiter } = require("./middleware/rateLimiter");

const app = express();

// Trust Render/Vercel proxies before middleware that reads client IP addresses.
app.set("trust proxy", 1);

app.use(helmet());
app.use(express.json({ limit: "8mb" }));
app.use(express.urlencoded({ extended: true, limit: "8mb" }));

// Serve uploaded files if any route uses disk storage now or later.
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  : ["http://localhost:5173", "http://localhost:5174"];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`CORS: origin ${origin} not allowed`));
  },

  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],

  allowedHeaders: ["Content-Type", "Authorization"],

  credentials: true,
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));

// Log completed requests so slow or failed routes can be identified.
app.use((req, res, next) => {
  const startedAt = Date.now();

  res.on("finish", () => {
    const duration = Date.now() - startedAt;

    console.log(
      `${new Date().toISOString()} ${req.method} ` +
        `${req.originalUrl} ${res.statusCode} ${duration}ms`,
    );
  });

  next();
});

// Apply the API rate limiter after trust proxy is configured.
app.use("/api", apiLimiter);

// Simple route that does not require MongoDB.
app.get("/", (_req, res) => {
  res.status(200).send("Exam Practice API is running");
});

// Health route that does not perform a database query.
app.get("/health", (_req, res) => {
  const mongoState = mongoose.connection.readyState;

  const mongoStateDescriptions = {
    0: "disconnected",
    1: "connected",
    2: "connecting",
    3: "disconnecting",
  };

  res.status(200).json({
    status: "ok",
    uptimeSeconds: Math.floor(process.uptime()),
    memory: process.memoryUsage(),
    mongoState,
    mongoStateDescription: mongoStateDescriptions[mongoState] || "unknown",
    timestamp: new Date().toISOString(),
  });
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
app.use("/api/requests", requestRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/users", userAuthRoutes);
app.use("/api/results", resultRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/badges", badgeRoutes);

// Handle unknown routes.
app.use((req, res) => {
  res.status(404).json({
    message: "Route not found",
    method: req.method,
    path: req.originalUrl,
  });
});

// Central error handler.
app.use((err, _req, res, _next) => {
  console.error("REQUEST ERROR:", err);

  const status = err.status || err.statusCode || 500;

  const message =
    process.env.NODE_ENV === "production"
      ? "Something went wrong. Please try again."
      : err.message;

  res.status(status).json({
    message,
  });
});

const PORT = process.env.PORT || 5000;

// Start Express independently so /health can respond even if MongoDB is slow.
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});

// Connect to MongoDB with explicit timeouts.
mongoose
  .connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
    socketTimeoutMS: 45000,
  })
  .then(() => {
    console.log("MongoDB connected");
  })
  .catch((error) => {
    console.error("MongoDB connection failed:", error);
  });

// Log unexpected failures.
process.on("uncaughtException", (error) => {
  console.error("UNCAUGHT EXCEPTION:", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION:", reason);
});

// Close connections cleanly when Render stops or replaces the service.
const shutdown = async (signal) => {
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
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10000).unref();
};

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  shutdown("SIGINT");
});
