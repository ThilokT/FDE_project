/**
 * app/permissions.js
 * ──────────────────
 * Centralised authentication and role guards.
 *
 * Evaluation order enforced across the app:
 *   401 (unauthenticated)
 *   -> 403 (missing role)
 *   -> 404 (missing or hidden PO)
 *   -> 403 (own-PO approval guard)
 *   -> 409 (wrong status)
 *   -> 400/422 (bad input)
 *
 * All authorization checks happen here and in app/po_service.js on the
 * server — never only by hiding buttons in templates.
 */

const pool = require("./db");

/**
 * Returns true when the client explicitly asks for an HTML page
 * (e.g. a browser navigation).  Tools like curl send Accept: *\/*,
 * so they get clean HTTP status codes + JSON instead of redirects.
 */
function wantsHtml(req) {
  const accept = req.headers.accept || "";
  return accept.includes("text/html");
}

/**
 * Sends a consistent error response: JSON for API/curl callers,
 * friendly error.html with the exact HTTP status code for browsers.
 */
function sendError(req, res, statusCode, message) {
  if (!wantsHtml(req)) {
    return res.status(statusCode).json({ error: message });
  }
  return res.status(statusCode).render("error.html", {
    status_code: statusCode,
    message,
  });
}

/**
 * Global middleware: if the request carries a valid session cookie,
 * loads the user from the DB into req.user and res.locals.user.
 * Skips /health so health checks stay isolated to SELECT 1.
 */
async function attachCurrentUser(req, res, next) {
  if (req.path === "/health") {
    return next();
  }

  req.user = null;
  res.locals.user = null;

  const userId = req.session && req.session.userId;
  if (!userId) {
    return next();
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, username, is_creator, is_approver FROM users WHERE id = $1",
      [userId]
    );
    if (rows.length === 0) {
      // Stale or deleted user id — wipe invalid session cookie
      req.session = null;
      return next();
    }
    req.user = rows[0];
    res.locals.user = rows[0];
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * 401 guard: ensures req.user is present.
 * Browser GET requests for HTML pages redirect to /login;
 * all other requests (API, curl, POSTs) receive 401.
 */
function requireAuth(req, res, next) {
  if (req.user) {
    return next();
  }
  if (req.method === "GET" && wantsHtml(req)) {
    return res.redirect(302, "/login");
  }
  return res.status(401).json({ error: "Authentication required" });
}

/**
 * 403 role guard: requires is_creator = true.
 */
function requireCreator(req, res, next) {
  if (!req.user || !req.user.is_creator) {
    return sendError(req, res, 403, "Forbidden: Creator role required.");
  }
  return next();
}

/**
 * 403 role guard: requires is_approver = true.
 */
function requireApprover(req, res, next) {
  if (!req.user || !req.user.is_approver) {
    return sendError(req, res, 403, "Forbidden: Approver role required.");
  }
  return next();
}

module.exports = {
  wantsHtml,
  sendError,
  attachCurrentUser,
  requireAuth,
  requireCreator,
  requireApprover,
};
