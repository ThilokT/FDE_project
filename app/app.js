/**
 * app/app.js
 * ──────────
 * Creates and configures the Express application.
 *
 * Phase 0 provides:
 *   - GET  /health  → 200 {"status":"ok"} or 503 if DB is down
 *   - GET  /        → landing page (placeholder)
 *   - Global error handler: friendly page + request_id for user,
 *     full traceback to stdout for debugging in Render logs.
 *   - cookie-session middleware (signed cookie holding only user_id)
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

const app = express();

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
// Signed cookie holding only user_id. No server-side session store needed.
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
 * Render uses this as the health-check path.
 */
app.get(
  "/health",
  asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
      res.json({ status: "ok", db: "ok" });
    } finally {
      client.release();
    }
  })
);

/**
 * GET /
 * Landing page — will redirect to dashboard once login is built.
 */
app.get("/", (req, res) => {
  res.render("index.html");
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

  // If the client asked for JSON (e.g. curl), return JSON.
  // Otherwise return a friendly HTML error page.
  if (req.accepts("json") && !req.accepts("html")) {
    return res
      .status(500)
      .json({ error: "Internal server error", request_id: requestId });
  }
  res.status(500).render("error.html", {
    status_code: 500,
    message: "Something went wrong.",
    request_id: requestId,
  });
});

// Export both app and asyncHandler (routes in later phases will need it).
module.exports = { app, asyncHandler };
