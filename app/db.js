/**
 * app/db.js
 * ─────────
 * PostgreSQL connection pool using node-postgres (pg).
 *
 * Uses the SESSION POOLER URL from Supabase (port 5432, IPv4-only)
 * so it works on Render which has no outbound IPv6.
 *
 * connectionTimeoutMillis = 5000 keeps /health snappy: if the DB is
 * unreachable we fail fast instead of hanging.
 */

const { Pool } = require("pg");
const config = require("./config");

const pool = new Pool({
  connectionString: config.DATABASE_URL,
  connectionTimeoutMillis: 5000,  // fail fast if DB is down
  max: 5,                         // small pool for a free-tier DB
  idleTimeoutMillis: 30000,       // close idle connections after 30s
  ssl: { rejectUnauthorized: false }, // Supabase requires SSL
});

module.exports = pool;
