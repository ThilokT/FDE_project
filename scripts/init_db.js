/**
 * scripts/init_db.js
 * ──────────────────
 * Applies scripts/schema.sql to the configured Supabase PostgreSQL database.
 * Safe to run multiple times (idempotent).
 *
 * Usage: node scripts/init_db.js
 */

const fs = require("fs");
const path = require("path");
const pool = require("../app/db");

async function main() {
  const sqlPath = path.resolve(__dirname, "schema.sql");
  const sql = fs.readFileSync(sqlPath, "utf8");

  const client = await pool.connect();
  try {
    console.log("Applying schema from scripts/schema.sql...");
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
    console.log("Schema applied successfully.");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Failed to apply schema:", err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
