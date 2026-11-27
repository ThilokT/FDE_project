/**
 * scripts/seed.js
 * ───────────────
 * Idempotent seed script for the 4 required test users:
 *   - creator1  (creator)
 *   - creator2  (creator)
 *   - approver1 (approver)
 *   - lead1     (creator + approver)
 *
 * Reads per-user passwords from env vars (SEED_CREATOR1_PASSWORD, etc.)
 * or SEED_DEFAULT_PASSWORD, falling back to a default test password if unset.
 *
 * Usage: node scripts/seed.js
 */

const bcrypt = require("bcryptjs");
const pool = require("../app/db");

const DEFAULT_PASS = process.env.SEED_DEFAULT_PASSWORD || "Pass123!";

const SEED_USERS = [
  {
    username: "creator1",
    password: process.env.SEED_CREATOR1_PASSWORD || DEFAULT_PASS,
    is_creator: true,
    is_approver: false,
  },
  {
    username: "creator2",
    password: process.env.SEED_CREATOR2_PASSWORD || DEFAULT_PASS,
    is_creator: true,
    is_approver: false,
  },
  {
    username: "approver1",
    password: process.env.SEED_APPROVER1_PASSWORD || DEFAULT_PASS,
    is_creator: false,
    is_approver: true,
  },
  {
    username: "lead1",
    password: process.env.SEED_LEAD1_PASSWORD || DEFAULT_PASS,
    is_creator: true,
    is_approver: true,
  },
];

async function main() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const u of SEED_USERS) {
      const hash = await bcrypt.hash(u.password, 10);
      await client.query(
        `
        INSERT INTO users (username, password_hash, is_creator, is_approver)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (username) DO UPDATE SET
          password_hash = EXCLUDED.password_hash,
          is_creator    = EXCLUDED.is_creator,
          is_approver   = EXCLUDED.is_approver
        `,
        [u.username, hash, u.is_creator, u.is_approver]
      );
      console.log(
        `Seeded user: ${u.username} (creator=${u.is_creator}, approver=${u.is_approver})`
      );
    }

    await client.query("COMMIT");
    console.log("Seed complete.");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Failed to seed users:", err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
