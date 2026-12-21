require("dotenv").config();
const http = require("http");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

const authRoutes = require("./routes/authRoutes");
const adminRoutes = require("./routes/adminRoutes");
const userRoutes = require("./routes/userRoutes");
const spocRoutes = require("./routes/spocRoutes");
const mentorRoutes = require("./routes/mentorRoutes");
const peerRoutes = require("./routes/peerRoutes");
const blackboxRoutes = require("./routes/blackboxRoutes");
const soundRoutes = require("./routes/soundRoutes");
const { initSocket } = require("./socket");
const saaraRoutes = require("./routes/saaraRoutes");
const rtcRoutes = require("./routes/rtcRoutes");

const app = express();
const server = http.createServer(app);
initSocket(server);

// Trust first proxy (required if deploying behind Render, Railway, Nginx, or Vercel so IP rate limiting works accurately)
app.set("trust proxy", 1);

// 1. Security HTTP Headers (XSS, clickjacking, MIME-sniffing protection)
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Allows audio/media streaming to frontend
  })
);


// 2. Restricted CORS
const envOrigins = (process.env.CLIENT_URL || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = Array.from(
  new Set([
    ...envOrigins,
    "https://aurenity.in",
    "https://www.aurenity.in",
    "http://localhost:5500",
    "http://127.0.0.1:5500",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
  ])
);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("CORS policy: Origin not allowed"));
    },
    credentials: true,
  })
);

// 3. Rate Limiters
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 150, // Max 150 requests per IP per 15 mins
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) => req.path === "/health",
  message: { message: "Too many requests from this IP. Please try again in 15 minutes." },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10, // Max 10 failed auth attempts per IP per 15 mins
  skipSuccessfulRequests: true,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many login or registration attempts. Please wait 15 minutes." },
});

const sensitiveActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 25, // Max 25 payment/booking/upload requests per 15 mins
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Rate limit exceeded for sensitive actions. Please slow down." },
});

// Apply global rate limiter to all incoming HTTP requests
app.use(globalLimiter);

// 4. Body Parsers (tightened from 50mb to 2mb for JSON; Multer handles large audio files on /sounds)
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

app.get("/health", (req, res) => res.json({ status: "ok" }));

// Sound Therapy routes (mounted FIRST so Multer intercepts /admin/sounds before legacy adminRoutes)
app.use("/api/admin/sounds", sensitiveActionLimiter);
app.use("/api", soundRoutes);
app.use("/", soundRoutes);

// Auth routes (strict brute-force limiter)
app.use("/api/auth", authLimiter, authRoutes);
app.use("/auth", authLimiter, authRoutes);

// Sensitive wallet & booking endpoints
app.use(
  [
    "/api/user/wallet",
    "/user/wallet",
    "/api/user/appointments",
    "/api/user/blackbox/book",
    "/api/user/blackbox/payment",
    "/user/blackbox/book",
    "/user/blackbox/payment",
  ],
  sensitiveActionLimiter
);

// Admin & User routes
app.use("/api/admin", adminRoutes);
app.use("/admin", adminRoutes);

app.use("/api/user", userRoutes);
app.use("/user", userRoutes);

// Role-specific routes
app.use("/api/spoc", spocRoutes);
app.use("/spoc", spocRoutes);

app.use("/api/mentor", mentorRoutes);
app.use("/mentor", mentorRoutes);

app.use("/api/peer", peerRoutes);
app.use("/peer", peerRoutes);

app.use("/api/blackbox", blackboxRoutes);
app.use("/blackbox", blackboxRoutes);

app.use("/api/rtc", rtcRoutes);
app.use("/rtc", rtcRoutes);

app.use("/api/user/saara", saaraRoutes);

app.use((req, res) => {
  console.warn(`404 Route Not Found: ${req.method} ${req.originalUrl}`);
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ message: err.message || "Internal server error" });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Eternia server + Socket.io running on port ${PORT}`));