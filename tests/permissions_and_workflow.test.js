/**
 * tests/permissions_and_workflow.test.js
 * ──────────────────────────────────────
 * Integration tests covering the full 12-point Verification Matrix + PDF
 * upload edge cases via Supertest against the Express app and a REAL
 * isolated PostgreSQL schema on Supabase (dropped cleanly in afterAll).
 *
 * Storage calls (uploadPdf, createSignedUrl) are mocked in-memory so tests
 * never pollute the private po-pdfs bucket and can simulate storage failure
 * rollbacks deterministically.
 */

const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");
const request = require("supertest");

// Mock storage BEFORE requiring app so routes bind to the mocked storage module
jest.mock("../app/storage", () => {
  const actual = jest.requireActual("../app/storage");
  return {
    isPdfBuffer: actual.isPdfBuffer,
    uploadPdf: jest.fn(async () => {}),
    createSignedUrl: jest.fn(
      async (objPath, secs = 300) =>
        `https://example.supabase.co/storage/v1/object/sign/po-pdfs/${objPath}?expiresIn=${secs}`
    ),
  };
});

const pool = require("../app/db");
const storage = require("../app/storage");
const { app } = require("../app/app");

jest.setTimeout(30000);

const TEST_SCHEMA = `jest_test_${process.pid}_${Date.now()}`;
const ROOT = path.resolve(__dirname, "..");

const rawConnect = pool.connect.bind(pool);
const rawQuery = pool.query.bind(pool);

let adminClient = null;

async function loginAs(username, password = "TestPass123!") {
  const agent = request.agent(app);
  const res = await agent
    .post("/login")
    .set("Accept", "application/json")
    .send({ username, password });
  expect(res.status).toBe(200);
  return agent;
}

function validPoPayload(poNumber) {
  return {
    po_number: poNumber,
    po_date: "15-11-2026",
    vendor_name: "ABC Industries",
    document_total: "1000.00",
    line_items: [
      {
        sku: "MC-001",
        description: "Body Wash 200ml",
        quantity: "10",
        unit_price: "100.00",
        line_total: "1000.00",
      },
    ],
  };
}

beforeAll(async () => {
  // Redirect all pooled connections into an isolated temporary test schema
  pool.connect = async () => {
    const client = await rawConnect();
    await client.query(`SET search_path TO ${TEST_SCHEMA}, public`);
    return client;
  };
  pool.query = async (...args) => {
    const client = await pool.connect();
    try {
      return await client.query(...args);
    } finally {
      client.release();
    }
  };

  adminClient = await rawConnect();
  await adminClient.query(`CREATE SCHEMA ${TEST_SCHEMA}`);
  await adminClient.query(`SET search_path TO ${TEST_SCHEMA}, public`);

  const schemaSql = fs.readFileSync(
    path.join(ROOT, "scripts", "schema.sql"),
    "utf8"
  );
  await adminClient.query(schemaSql);

  const hash = await bcrypt.hash("TestPass123!", 4); // low cost for fast tests
  const users = [
    ["creator1", true, false],
    ["creator2", true, false],
    ["approver1", false, true],
    ["lead1", true, true],
  ];
  for (const [username, isCreator, isApprover] of users) {
    await adminClient.query(
      `INSERT INTO users (username, password_hash, is_creator, is_approver)
       VALUES ($1, $2, $3, $4)`,
      [username, hash, isCreator, isApprover]
    );
  }
});

afterAll(async () => {
  try {
    if (adminClient) {
      await adminClient.query("SET search_path TO public");
      await adminClient.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      adminClient.release();
    }
  } finally {
    pool.connect = rawConnect;
    pool.query = rawQuery;
    await pool.end();
  }
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Core B: health & error handling", () => {
  test("GET /health returns 200 ok when DB is reachable", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", db: "ok" });
  });
});

describe("Core A Verification Matrix (1-12)", () => {
  test("#1 Unauthenticated requests get 401 for API and redirect for browser GET HTML", async () => {
    const rApi = await request(app).get("/pos").set("Accept", "application/json");
    expect(rApi.status).toBe(401);

    const rCurl = await request(app).get("/me").set("Accept", "*/*");
    expect(rCurl.status).toBe(401);

    const rPost = await request(app).post("/pos").send({});
    expect(rPost.status).toBe(401);

    const rHtml = await request(app)
      .get("/pos")
      .set("Accept", "text/html");
    expect(rHtml.status).toBe(302);
    expect(rHtml.headers.location).toBe("/login");
  });

  test("#2 creator1 tries to approve a PO -> 403", async () => {
    const c1 = await loginAs("creator1");
    const createRes = await c1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-PERM-002"));
    expect(createRes.status).toBe(201);
    const poId = createRes.body.po.id;

    await c1
      .post(`/pos/${poId}/submit`)
      .set("Accept", "application/json")
      .send({});

    const appRes = await c1
      .post(`/pos/${poId}/approve`)
      .set("Accept", "application/json")
      .send({});
    expect(appRes.status).toBe(403);
  });

  test("#3, #4, #5 lead1 self-approval -> 403; approver1 approves -> 200; second approve -> 409", async () => {
    const lead1 = await loginAs("lead1");
    const approver1 = await loginAs("approver1");

    const createRes = await lead1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-SELF-003"));
    expect(createRes.status).toBe(201);
    const poId = createRes.body.po.id;

    // #3b Even in DRAFT, lead1 trying to approve own PO gets 403 (own PO before status)
    const selfDraft = await lead1
      .post(`/pos/${poId}/approve`)
      .set("Accept", "application/json")
      .send({});
    expect(selfDraft.status).toBe(403);

    const subRes = await lead1
      .post(`/pos/${poId}/submit`)
      .set("Accept", "application/json")
      .send({});
    expect(subRes.status).toBe(200);

    // #3 lead1 cannot approve or reject own SUBMITTED PO
    const selfSub = await lead1
      .post(`/pos/${poId}/approve`)
      .set("Accept", "application/json")
      .send({});
    expect(selfSub.status).toBe(403);

    const selfReject = await lead1
      .post(`/pos/${poId}/reject`)
      .set("Accept", "application/json")
      .send({ remark: "Testing" });
    expect(selfReject.status).toBe(403);

    // #4 approver1 approves lead1's SUBMITTED PO -> 200
    const okRes = await approver1
      .post(`/pos/${poId}/approve`)
      .set("Accept", "application/json")
      .send({ remark: "Looks good" });
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe("APPROVED");

    // #5 approver1 approves it again -> 409
    const dupApp = await approver1
      .post(`/pos/${poId}/approve`)
      .set("Accept", "application/json")
      .send({});
    expect(dupApp.status).toBe(409);
  });

  test("#6 Reject with empty reason -> 400; valid reject -> REJECTED; creator edits & resubmits", async () => {
    const c1 = await loginAs("creator1");
    const a1 = await loginAs("approver1");

    const createRes = await c1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-REJ-006"));
    const poId = createRes.body.po.id;

    await c1.post(`/pos/${poId}/submit`).set("Accept", "application/json").send({});

    // Empty and whitespace-only remarks must be rejected with 400
    const emptyRej = await a1
      .post(`/pos/${poId}/reject`)
      .set("Accept", "application/json")
      .send({ remark: "   " });
    expect(emptyRej.status).toBe(400);

    // Valid reject succeeds
    const validRej = await a1
      .post(`/pos/${poId}/reject`)
      .set("Accept", "application/json")
      .send({ remark: "Rate too high" });
    expect(validRej.status).toBe(200);
    expect(validRej.body.status).toBe("REJECTED");

    // Creator fixes same PO and resubmits -> RESUBMIT action logged
    const editRes = await c1
      .post(`/pos/${poId}`)
      .set("Accept", "application/json")
      .send(validPoPayload("PO-REJ-006"));
    expect(editRes.status).toBe(200);

    const resubRes = await c1
      .post(`/pos/${poId}/submit`)
      .set("Accept", "application/json")
      .send({ remark: "Updated rate" });
    expect(resubRes.status).toBe(200);
    expect(resubRes.body.action).toBe("RESUBMIT");

    const detail = await c1.get(`/pos/${poId}`).set("Accept", "application/json");
    expect(detail.body.history.map((h) => h.action)).toEqual([
      "SUBMIT",
      "REJECT",
      "RESUBMIT",
    ]);
  });

  test("#7 creator2 opening creator1's PO (or PDF) -> 404; approver1 opening DRAFT -> 404", async () => {
    const c1 = await loginAs("creator1");
    const c2 = await loginAs("creator2");
    const a1 = await loginAs("approver1");

    const createRes = await c1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-ISOL-007"));
    const poId = createRes.body.po.id;

    const c2Get = await c2.get(`/pos/${poId}`).set("Accept", "application/json");
    expect(c2Get.status).toBe(404);

    const c2Pdf = await c2.get(`/pos/${poId}/pdf`).set("Accept", "application/json");
    expect(c2Pdf.status).toBe(404);

    const c2Edit = await c2
      .post(`/pos/${poId}`)
      .set("Accept", "application/json")
      .send(validPoPayload("PO-ISOL-007"));
    expect(c2Edit.status).toBe(404);

    const a1Draft = await a1.get(`/pos/${poId}`).set("Accept", "application/json");
    expect(a1Draft.status).toBe(404);
  });

  test("#8 & #11 creator1 cannot edit SUBMITTED PO (409); approver1 cannot create or edit PO (403)", async () => {
    const c1 = await loginAs("creator1");
    const a1 = await loginAs("approver1");

    // #11 approver1 cannot create or edit
    const a1Create = await a1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-APP-NO"));
    expect(a1Create.status).toBe(403);

    const createRes = await c1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-LOCK-008"));
    const poId = createRes.body.po.id;

    await c1.post(`/pos/${poId}/submit`).set("Accept", "application/json").send({});

    // #8 creator1 editing SUBMITTED PO -> 409
    const c1EditSub = await c1
      .post(`/pos/${poId}`)
      .set("Accept", "application/json")
      .send(validPoPayload("PO-LOCK-008"));
    expect(c1EditSub.status).toBe(409);

    // #11 approver1 editing SUBMITTED PO -> 403
    const a1Edit = await a1
      .post(`/pos/${poId}`)
      .set("Accept", "application/json")
      .send(validPoPayload("PO-LOCK-008"));
    expect(a1Edit.status).toBe(403);
  });

  test("#10 Concurrent parallel approvals -> exactly one 200 and one 409", async () => {
    const c1 = await loginAs("creator1");
    const a1 = await loginAs("approver1");

    const createRes = await c1
      .post("/pos")
      .set("Accept", "application/json")
      .send(validPoPayload("PO-RACE-010"));
    const poId = createRes.body.po.id;

    await c1.post(`/pos/${poId}/submit`).set("Accept", "application/json").send({});

    const [r1, r2] = await Promise.all([
      a1.post(`/pos/${poId}/approve`).set("Accept", "application/json").send({}),
      a1.post(`/pos/${poId}/approve`).set("Accept", "application/json").send({}),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const detail = await a1.get(`/pos/${poId}`).set("Accept", "application/json");
    const approves = detail.body.history.filter((h) => h.action === "APPROVE");
    expect(approves).toHaveLength(1);
  });

  test("#12 UPDATE and DELETE on po_history are blocked by DB trigger", async () => {
    await expect(
      pool.query("UPDATE po_history SET remark = 'tampered'")
    ).rejects.toThrow(/po_history is append-only/);

    await expect(pool.query("DELETE FROM po_history")).rejects.toThrow(
      /po_history is append-only/
    );
  });
});

describe("Part 1 PDF upload, sample verification, and storage rollback", () => {
  test("#9 Sample 1 succeeds; Sample 3 duplicate returns 409 without leaking owner or uploading PDF", async () => {
    const c1 = await loginAs("creator1");
    const c2 = await loginAs("creator2");

    const up1 = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", path.join(ROOT, "sample_1_digital.pdf"));
    expect(up1.status).toBe(201);
    expect(up1.body.readable).toBe(true);
    expect(up1.body.po.po_number).toBe("PO-2026-001");
    expect(up1.body.po.extraction_method).toBe("text_layer");
    expect(storage.uploadPdf).toHaveBeenCalledTimes(1);

    // Owner gets signed URL
    const pdfRes = await c1
      .get(`/pos/${up1.body.po.id}/pdf`)
      .set("Accept", "application/json");
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.body.signed_url).toContain(up1.body.po.id);
    expect(pdfRes.body.expires_in).toBe(300);

    // creator2 uploads sample_3_resent.pdf -> duplicate PO-2026-001 blocked
    storage.uploadPdf.mockClear();
    const up3 = await c2
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", path.join(ROOT, "sample_3_resent.pdf"));
    expect(up3.status).toBe(409);
    expect(up3.body.error).toBe("PO number already exists.");
    expect(up3.body.error).not.toContain("creator1");
    expect(up3.body.error).not.toContain("ABC Industries");
    expect(storage.uploadPdf).not.toHaveBeenCalled();
  });

  test("Sample 2 flags mismatch and blocks submit until fixed; Sample 4 falls back to manual", async () => {
    const c1 = await loginAs("creator1");

    const up2 = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", path.join(ROOT, "sample_2_mismatch.pdf"));
    expect(up2.status).toBe(201);
    const id2 = up2.body.po.id;

    // Submit must be blocked because 124500 != 142500
    const badSubmit = await c1
      .post(`/pos/${id2}/submit`)
      .set("Accept", "application/json")
      .send({});
    expect(badSubmit.status).toBe(400);
    expect(badSubmit.body.errors.document_total).toBeDefined();

    // Sample 4 creates manual DRAFT with empty fields
    const up4 = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", path.join(ROOT, "sample_4_garbled.pdf"));
    expect(up4.status).toBe(201);
    expect(up4.body.readable).toBe(false);
    expect(up4.body.po.extraction_method).toBe("manual");
    expect(up4.body.po.po_number).toBeNull();
  });

  test("Non-PDF magic bytes and >5 MB files are refused with 400", async () => {
    const c1 = await loginAs("creator1");

    const fakePdf = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", Buffer.from("not a pdf"), "fake.pdf");
    expect(fakePdf.status).toBe(400);

    const hugeBuf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(5 * 1024 * 1024 + 1024, "a"),
    ]);
    const bigRes = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", hugeBuf, "huge.pdf");
    expect(bigRes.status).toBe(400);
    expect(bigRes.body.error).toMatch(/5 MB/i);
  });

  test("Storage upload failure rolls back the DB transaction cleanly", async () => {
    const c1 = await loginAs("creator1");
    storage.uploadPdf.mockRejectedValueOnce(new Error("Simulated storage outage"));

    const beforeCountRes = await pool.query("SELECT count(*) FROM purchase_orders");
    const beforeCount = Number(beforeCountRes.rows[0].count);

    const res = await c1
      .post("/pos/upload")
      .set("Accept", "application/json")
      .attach("pdf", Buffer.from("%PDF-1.4\nminimal"), "rollback.pdf");
    expect(res.status).toBe(500);

    const afterCountRes = await pool.query("SELECT count(*) FROM purchase_orders");
    expect(Number(afterCountRes.rows[0].count)).toBe(beforeCount);
  });
});
