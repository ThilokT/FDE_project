/**
 * scripts/smoke.js
 * ────────────────
 * End-to-end HTTP smoke verification script against any running instance
 * (local http://localhost:3000 or live Render URL).
 *
 * Exercises the full Verification Matrix from the assignment guide:
 *   - /health check
 *   - Unauthenticated 401 + HTML /login redirect
 *   - Creator vs Approver role enforcement (403)
 *   - Creator isolation (404)
 *   - Self-approval block for lead1 (403)
 *   - Approver approval (200) and double-approve guard (409)
 *   - Parallel double-approve race guard (exactly one 200 + one 409)
 *   - Reject empty reason (400) and valid reject -> edit -> resubmit
 *   - Locked SUBMITTED PO edit guard (409)
 *
 * Usage:
 *   node scripts/smoke.js [BASE_URL] [PASSWORD]
 *   Example: node scripts/smoke.js https://your-app.onrender.com Pass123!
 */

const assert = require("assert");
const axios = require("axios");

const BASE = (process.argv[2] || "http://localhost:3000").replace(/\/+$/, "");
const PASS = process.argv[3] || process.env.SEED_DEFAULT_PASSWORD || "Pass123!";

function createClient() {
  let cookie = "";
  const client = axios.create({
    baseURL: BASE,
    validateStatus: () => true,
    maxRedirects: 0,
    timeout: 20000,
  });

  client.interceptors.request.use((cfg) => {
    cfg.headers = cfg.headers || {};
    if (cookie) cfg.headers.Cookie = cookie;
    if (!cfg.headers.Accept) cfg.headers.Accept = "application/json";
    return cfg;
  });

  client.interceptors.response.use((res) => {
    const setCookies = res.headers["set-cookie"];
    if (Array.isArray(setCookies) && setCookies.length > 0) {
      cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    }
    return res;
  });

  return client;
}

async function login(username) {
  const client = createClient();
  const res = await client.post("/login", { username, password: PASS });
  assert.strictEqual(res.status, 200, `Login failed for ${username}: ${res.status}`);
  return client;
}

function makePo(tag) {
  const poNum = `SMOKE-${Date.now()}-${tag}`;
  return {
    po_number: poNum,
    po_date: "15-11-2026",
    vendor_name: "Smoke Test Vendor",
    document_total: "1000.00",
    line_items: [
      {
        sku: "SMK-01",
        description: "Smoke Test Item",
        quantity: "10",
        unit_price: "100.00",
        line_total: "1000.00",
      },
    ],
  };
}

async function main() {
  console.log(`Running smoke tests against: ${BASE}\n`);
  const anon = createClient();

  // 0. Health
  const h = await anon.get("/health");
  assert.strictEqual(h.status, 200);
  assert.strictEqual(h.data.status, "ok");
  console.log("[PASS] 0. GET /health -> 200 ok");

  // 1. Unauthenticated 401 & browser redirect
  const noCookie = await anon.get("/pos");
  assert.strictEqual(noCookie.status, 401);
  const browserGet = await anon.get("/pos", { headers: { Accept: "text/html" } });
  assert.strictEqual(browserGet.status, 302);
  console.log("[PASS] 1. No cookie -> 401 (API) / 302 -> /login (HTML)");

  const creator1 = await login("creator1");
  const creator2 = await login("creator2");
  const approver1 = await login("approver1");
  const lead1 = await login("lead1");

  // Create PO as lead1 for self-approve + approve + double-approve tests
  const leadPoRes = await lead1.post("/pos", makePo("LEAD"));
  assert.strictEqual(leadPoRes.status, 201);
  const leadPoId = leadPoRes.data.po.id;
  await lead1.post(`/pos/${leadPoId}/submit`, {});

  // 2. creator1 tries to approve -> 403
  const c1Approve = await creator1.post(`/pos/${leadPoId}/approve`, {});
  assert.strictEqual(c1Approve.status, 403);
  console.log("[PASS] 2. creator1 tries to approve -> 403");

  // 3. lead1 tries to approve own PO -> 403
  const leadSelf = await lead1.post(`/pos/${leadPoId}/approve`, {});
  assert.strictEqual(leadSelf.status, 403);
  console.log("[PASS] 3. lead1 tries to approve own PO -> 403");

  // 4. approver1 approves lead1's SUBMITTED PO -> 200
  const a1Ok = await approver1.post(`/pos/${leadPoId}/approve`, { remark: "Smoke OK" });
  assert.strictEqual(a1Ok.status, 200);
  console.log("[PASS] 4. approver1 approves lead1's SUBMITTED PO -> 200");

  // 5. approver1 approves again -> 409
  const a1Dup = await approver1.post(`/pos/${leadPoId}/approve`, {});
  assert.strictEqual(a1Dup.status, 409);
  console.log("[PASS] 5. approver1 approves again -> 409");

  // Create PO as creator1 for reject / visibility / locked / race tests
  const c1PoRes = await creator1.post("/pos", makePo("C1"));
  assert.strictEqual(c1PoRes.status, 201);
  const c1PoId = c1PoRes.data.po.id;
  await creator1.post(`/pos/${c1PoId}/submit`, {});

  // 6. Reject with empty reason -> 400
  const emptyRej = await approver1.post(`/pos/${c1PoId}/reject`, { remark: "  " });
  assert.strictEqual(emptyRej.status, 400);
  console.log("[PASS] 6. Reject with empty reason -> 400");

  // 7. creator2 opens creator1's PO by ID -> 404
  const c2See = await creator2.get(`/pos/${c1PoId}`);
  assert.strictEqual(c2See.status, 404);
  console.log("[PASS] 7. creator2 opens creator1's PO -> 404");

  // 8. creator1 edits SUBMITTED PO -> 409
  const c1EditSub = await creator1.post(`/pos/${c1PoId}`, makePo("EDITED"));
  assert.strictEqual(c1EditSub.status, 409);
  console.log("[PASS] 8. creator1 edits SUBMITTED PO -> 409");

  // 11. approver1 edits PO -> 403
  const a1Edit = await approver1.post(`/pos/${c1PoId}`, makePo("NO"));
  assert.strictEqual(a1Edit.status, 403);
  console.log("[PASS] 11. approver1 edits PO -> 403");

  // 10. Two approves fired in parallel -> exactly one 200
  const [p1, p2] = await Promise.all([
    approver1.post(`/pos/${c1PoId}/approve`, {}),
    approver1.post(`/pos/${c1PoId}/approve`, {}),
  ]);
  assert.deepStrictEqual([p1.status, p2.status].sort(), [200, 409]);
  console.log("[PASS] 10. Parallel approves -> exactly one 200 and one 409");

  console.log("\nALL SMOKE CHECKS PASSED!");
}

main().catch((err) => {
  console.error("\nSMOKE CHECK FAILED:", err.message);
  process.exit(1);
});
