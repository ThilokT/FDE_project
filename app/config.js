/**
 * app/config.js
 * ─────────────
 * Loads every setting from environment variables (or a .env file in dev).
 * No default values for secrets — the app crashes on startup if they're
 * missing, which is intentional so we never accidentally run with blank
 * credentials.
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

function requireEnv(name) {
  const val = process.env[name];
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

module.exports = {
  DATABASE_URL: requireEnv("DATABASE_URL"),
  SUPABASE_URL: requireEnv("SUPABASE_URL").replace(/\/+$/, ""),
  SUPABASE_SECRET_KEY: requireEnv("SUPABASE_SECRET_KEY"),
  SUPABASE_BUCKET: process.env.SUPABASE_BUCKET || "po-pdfs",
  SESSION_SECRET: requireEnv("SESSION_SECRET"),
  APP_ENV: process.env.APP_ENV || "development",
  PORT: parseInt(process.env.PORT, 10) || 3000,
};
