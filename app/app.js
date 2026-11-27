/**
 * app/app.js
 * ──────────
 * Creates and configures the Express application.
 *
 * Separated from server.js so tests can require the app without
 * starting the HTTP listener.
 */

const express = require("express");
const nunjucks = require("nunjucks");
const cookieSession = require("cookie-session");
const { v4: uuidv4 } = require("uuid");

const config = require("./config");
const pool = require("./db");
const { attachCurrentUser, sendError, wantsHtml } = require("./permissions");
const authRoutes = require("./routes/auth");
const posRoutes = require("./routes/pos");

const app = express();

// Render (and most cloud proxies) terminate HTTPS at the load balancer and
// forward HTTP to Node. Trusting the first proxy ensures secure cookies work.
app.set("trust proxy", 1);

// ── Template engine ──
// Nunjucks is Jinja2 for Node.js — same {% extends %}, {% block %} syntax.
nunjucks.configure("templates", {
  autoescape: true,
  express: app,
  noCache: config.APP_ENV === "development",
});

// ── Body parsing ──
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// ── Session ──
// Signed cookie holding only userId. No server-side session store needed.
app.use(
  cookieSession({
    name: "session",
    keys: [config.SESSION_SECRET],
    httpOnly: true,
    secure: config.APP_ENV === "production",
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  })
);

// Populate req.user / res.locals.user on every non-health request
app.use(attachCurrentUser);

// ── Helper: wraps async route handlers so thrown errors reach the
//    global error handler instead of crashing the process. ──
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// ── Routes ──

/**
 * GET /health
 * Liveness + readiness probe.
 * Returns 200 if the app can reach the database, 503 otherwise.
 */
app.get("/health", async (req, res) => {
  try {
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
      return res.json({ status: "ok", db: "ok" });
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(`${new Date().toISOString()}  ERROR  health: database unreachable`, err.message);
    return res.status(503).json({ status: "error", db: "unreachable" });
  }
});

/**
 * GET /
 * Redirects authenticated users to /dashboard; otherwise shows landing page.
 */
app.get("/", (req, res) => {
  if (req.user) {
    return res.redirect(302, "/pos");
  }
  return res.render("index.html");
});

app.use(authRoutes);
app.use(posRoutes);

// ── 404 handler ──
app.use((req, res) => {
  return sendError(req, res, 404, "Page not found.");
});

// ── Global error handler ──
// Must have exactly 4 params so Express recognises it as an error handler.
// Every unhandled error gets a unique request_id: the user sees a friendly
// page with that id; the full stack trace goes to stdout (Render log viewer).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const requestId = uuidv4().slice(0, 12);
  const timestamp = new Date().toISOString();
  console.error(
    `${timestamp}  ERROR  request_id=${requestId}  path=${req.path}`,
    err
  );

  if (!wantsHtml(req)) {
    return res
      .status(500)
      .json({ error: "Internal server error", request_id: requestId });
  }
  return res.status(500).render("error.html", {
    status_code: 500,
    message: "Something went wrong.",
    request_id: requestId,
  });
});

module.exports = { app, asyncHandler };
