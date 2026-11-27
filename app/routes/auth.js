/**
 * app/routes/auth.js
 * ──────────────────
 * Login, logout, dashboard, and current-user info routes.
 */

const express = require("express");
const bcrypt = require("bcryptjs");

const pool = require("../db");
const { requireAuth, wantsHtml } = require("../permissions");

const router = express.Router();

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

/**
 * GET /login
 * Shows login form, or redirects logged-in users to /dashboard.
 */
router.get("/login", (req, res) => {
  if (req.user) {
    return res.redirect(302, "/dashboard");
  }
  return res.render("login.html");
});

/**
 * POST /login
 * Validates username + password against bcrypt hash in PostgreSQL.
 * Stores only user.id in the signed session cookie.
 */
router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    if (!username || !password) {
      if (!wantsHtml(req)) {
        return res
          .status(400)
          .json({ error: "Username and password are required" });
      }
      return res.status(400).render("login.html", {
        flash_error: "Username and password are required.",
        username,
      });
    }

    const { rows } = await pool.query(
      "SELECT id, username, password_hash, is_creator, is_approver FROM users WHERE username = $1",
      [username]
    );

    const user = rows[0];
    const valid = user && (await bcrypt.compare(password, user.password_hash));

    if (!valid) {
      if (!wantsHtml(req)) {
        return res
          .status(401)
          .json({ error: "Invalid username or password" });
      }
      return res.status(401).render("login.html", {
        flash_error: "Invalid username or password.",
        username,
      });
    }

    // Store ONLY the user id in the signed cookie
    req.session.userId = user.id;

    if (!wantsHtml(req)) {
      return res.json({
        ok: true,
        user: {
          id: user.id,
          username: user.username,
          is_creator: user.is_creator,
          is_approver: user.is_approver,
        },
      });
    }
    return res.redirect(302, "/dashboard");
  })
);

/**
 * POST /logout
 * Clears the signed session cookie.
 */
router.post("/logout", (req, res) => {
  req.session = null;
  if (!wantsHtml(req)) {
    return res.json({ ok: true });
  }
  return res.redirect(302, "/login");
});

/**
 * GET /dashboard
 * Authenticated landing page showing user's roles.
 * Will list POs once Phase 2 is built.
 */
router.get("/dashboard", requireAuth, (req, res) => {
  res.render("dashboard.html");
});

/**
 * GET /me
 * JSON endpoint returning the current authenticated user.
 */
router.get("/me", requireAuth, (req, res) => {
  res.json(req.user);
});

module.exports = router;
