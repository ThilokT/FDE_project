/**
 * app/po_service.js
 * ─────────────────
 * Business logic, visibility checks, and atomic workflow transitions
 * for Purchase Orders.
 *
 * Permission evaluation order (enforced on the server):
 *   401 (handled in permissions.js)
 *   -> 403 (role)
 *   -> 404 (missing or hidden PO)
 *   -> 403 (own PO approval guard)
 *   -> 409 (wrong status / duplicate PO number)
 *   -> 400 (validation / empty rejection reason)
 *
 * Every workflow transition runs in a single PostgreSQL transaction:
 *   1. Atomic conditional UPDATE ... WHERE id=$1 AND status=$2 ... RETURNING id
 *   2. Re-read on 0 rows to pick exact 404/403/409
 *   3. Append-only INSERT into po_history
 */

const Decimal = require("decimal.js");
const { v4: uuidv4 } = require("uuid");
const pool = require("./db");
const {
  validatePO,
  formatDateDDMMYYYY,
  normalizePoNumber,
} = require("./po_validators");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ServiceError extends Error {
  constructor(statusCode, message, validation = null) {
    super(message);
    this.statusCode = statusCode;
    this.validation = validation;
  }
}

function isValidUuid(id) {
  return UUID_RE.test(String(id || ""));
}

/**
 * Formats a DB timestamp cleanly in IST (DD-MM-YYYY HH:MM:SS IST).
 */
function formatTimestamp(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.day}-${map.month}-${map.year} ${map.hour}:${map.minute}:${map.second} IST`;
}

/**
 * Formats a DB PO row for template display (adds DD-MM-YYYY date).
 */
function formatPoRow(row) {
  if (!row) return null;
  return {
    ...row,
    po_date_display: row.po_date ? formatDateDDMMYYYY(row.po_date) : "",
    created_at_display: formatTimestamp(row.created_at),
    updated_at_display: formatTimestamp(row.updated_at),
    document_total_display:
      row.document_total !== null && row.document_total !== undefined
        ? new Decimal(row.document_total).toFixed(2)
        : "",
  };
}

/**
 * Formats a DB line item row cleanly using Decimal (no trailing .000 on integer qty).
 */
function formatLineRow(row) {
  return {
    ...row,
    quantity: new Decimal(row.quantity).toString(),
    unit_price: new Decimal(row.unit_price).toFixed(2),
    line_total: new Decimal(row.line_total).toFixed(2),
  };
}

/**
 * Lists POs visible to the user:
 *   - Creators see only their own POs.
 *   - Approvers see every non-DRAFT PO from all creators.
 *   - lead1 (Creator + Approver) sees both sets.
 */
async function listPOsForUser(user) {
  const { rows } = await pool.query(
    `
    SELECT po.id, po.po_number, po.po_date, po.vendor_name, po.document_total,
           po.status, po.created_by, u.username AS creator_username,
           po.extraction_method, po.created_at, po.updated_at
    FROM purchase_orders po
    JOIN users u ON u.id = po.created_by
    WHERE po.created_by = $1
       OR ($2::boolean = true AND po.status <> 'DRAFT')
    ORDER BY
      CASE WHEN po.status = 'SUBMITTED' THEN 0 ELSE 1 END,
      po.updated_at DESC,
      po.created_at DESC
    `,
    [user.id, Boolean(user.is_approver)]
  );

  const formatted = rows.map(formatPoRow);
  const myPOs = user.is_creator
    ? formatted.filter((p) => p.created_by === user.id)
    : [];
  const approvalQueue = user.is_approver
    ? formatted.filter((p) => p.status !== "DRAFT")
    : [];

  return { all: formatted, myPOs, approvalQueue };
}

/**
 * Fetches a single PO with its line items, append-only history, and live
 * validatePO() status. Throws 404 if missing or not visible to the user.
 */
async function getPOForUser(poId, user) {
  if (!isValidUuid(poId)) {
    throw new ServiceError(404, "Purchase order not found.");
  }

  const { rows: poRows } = await pool.query(
    `
    SELECT po.*, u.username AS creator_username
    FROM purchase_orders po
    JOIN users u ON u.id = po.created_by
    WHERE po.id = $1
    `,
    [poId]
  );

  if (poRows.length === 0) {
    throw new ServiceError(404, "Purchase order not found.");
  }

  const rawPo = poRows[0];
  const canSee =
    rawPo.created_by === user.id ||
    (user.is_approver && rawPo.status !== "DRAFT");

  if (!canSee) {
    // 404 hides existence of another creator's PO or unseen DRAFT
    throw new ServiceError(404, "Purchase order not found.");
  }

  const { rows: rawLines } = await pool.query(
    `
    SELECT id, po_id, line_order, sku, description, quantity, unit_price, line_total
    FROM po_line_items
    WHERE po_id = $1
    ORDER BY line_order ASC, id ASC
    `,
    [poId]
  );

  const { rows: rawHistory } = await pool.query(
    `
    SELECT h.*, u.username AS actor_username
    FROM po_history h
    JOIN users u ON u.id = h.actor_id
    WHERE h.po_id = $1
    ORDER BY h.created_at ASC, h.id ASC
    `,
    [poId]
  );

  const history = rawHistory.map((h) => ({
    ...h,
    created_at_display: formatTimestamp(h.created_at),
  }));

  const po = formatPoRow(rawPo);
  const lineItems = rawLines.map(formatLineRow);
  const validation = validatePO({
    po_number: po.po_number || "",
    po_date: po.po_date || "",
    vendor_name: po.vendor_name || "",
    document_total: po.document_total_display || "",
    line_items: lineItems,
  });

  return { po, lineItems, history, validation };
}

/**
 * Creates a new DRAFT PO manually (Creator only).
 */
async function createManualPO(user, rawInput) {
  if (!user.is_creator) {
    throw new ServiceError(403, "Forbidden: Creator role required.");
  }

  const validation = validatePO(rawInput);
  if (!validation.valid) {
    throw new ServiceError(
      400,
      "Please fix the highlighted validation errors.",
      validation
    );
  }

  const norm = validation.normalized;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `
      INSERT INTO purchase_orders
        (po_number, po_date, vendor_name, document_total, status, created_by, extraction_method)
      VALUES ($1, $2, $3, $4, 'DRAFT', $5, 'manual')
      RETURNING *
      `,
      [
        norm.po_number,
        norm.po_date,
        norm.vendor_name,
        norm.document_total,
        user.id,
      ]
    );

    const created = rows[0];

    for (const item of norm.line_items) {
      await client.query(
        `
        INSERT INTO po_line_items
          (po_id, line_order, sku, description, quantity, unit_price, line_total)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          created.id,
          item.line_order,
          item.sku,
          item.description,
          item.quantity,
          item.unit_price,
          item.line_total,
        ]
      );
    }

    await client.query("COMMIT");
    return formatPoRow(created);
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      // Unique constraint on po_number violated — never reveal owner or contents
      throw new ServiceError(409, "PO number already exists.", {
        ...validation,
        valid: false,
        errors: { ...validation.errors, po_number: "PO number already exists." },
      });
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates a PO while it is DRAFT or REJECTED (Creator & owner only).
 */
async function updatePO(poId, user, rawInput) {
  if (!user.is_creator) {
    throw new ServiceError(403, "Forbidden: Creator role required.");
  }
  if (!isValidUuid(poId)) {
    throw new ServiceError(404, "Purchase order not found.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      "SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE",
      [poId]
    );
    if (rows.length === 0 || rows[0].created_by !== user.id) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "Purchase order not found.");
    }

    const existing = rows[0];
    if (existing.status !== "DRAFT" && existing.status !== "REJECTED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        `Cannot edit PO while status is ${existing.status}. Only DRAFT or REJECTED POs can be edited.`
      );
    }

    const validation = validatePO(rawInput);
    if (!validation.valid) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        400,
        "Please fix the highlighted validation errors.",
        validation
      );
    }

    const norm = validation.normalized;
    const { rows: updatedRows } = await client.query(
      `
      UPDATE purchase_orders
      SET po_number = $1,
          po_date = $2,
          vendor_name = $3,
          document_total = $4,
          updated_at = now()
      WHERE id = $5
        AND created_by = $6
        AND status IN ('DRAFT', 'REJECTED')
      RETURNING *
      `,
      [
        norm.po_number,
        norm.po_date,
        norm.vendor_name,
        norm.document_total,
        poId,
        user.id,
      ]
    );

    if (updatedRows.length === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(409, "PO status changed concurrently; edit refused.");
    }

    await client.query("DELETE FROM po_line_items WHERE po_id = $1", [poId]);
    for (const item of norm.line_items) {
      await client.query(
        `
        INSERT INTO po_line_items
          (po_id, line_order, sku, description, quantity, unit_price, line_total)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          poId,
          item.line_order,
          item.sku,
          item.description,
          item.quantity,
          item.unit_price,
          item.line_total,
        ]
      );
    }

    await client.query("COMMIT");
    return formatPoRow(updatedRows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      throw new ServiceError(409, "PO number already exists.", {
        errors: { po_number: "PO number already exists." },
      });
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically submits (DRAFT -> SUBMITTED) or resubmits (REJECTED -> SUBMITTED)
 * a PO after re-running validatePO() on the server.
 */
async function submitPO(poId, user, remark = null) {
  if (!user.is_creator) {
    throw new ServiceError(403, "Forbidden: Creator role required.");
  }
  if (!isValidUuid(poId)) {
    throw new ServiceError(404, "Purchase order not found.");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      "SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE",
      [poId]
    );
    if (rows.length === 0 || rows[0].created_by !== user.id) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "Purchase order not found.");
    }

    const po = rows[0];
    if (po.status !== "DRAFT" && po.status !== "REJECTED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        `Cannot submit PO while status is ${po.status}.`
      );
    }

    const { rows: rawLines } = await client.query(
      "SELECT * FROM po_line_items WHERE po_id = $1 ORDER BY line_order ASC, id ASC",
      [poId]
    );
    const lineItems = rawLines.map(formatLineRow);

    // Re-run validation on stored values before allowing submission
    const validation = validatePO({
      po_number: po.po_number || "",
      po_date: po.po_date || "",
      vendor_name: po.vendor_name || "",
      document_total:
        po.document_total !== null && po.document_total !== undefined
          ? new Decimal(po.document_total).toFixed(2)
          : "",
      line_items: lineItems,
    });

    if (!validation.valid) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        400,
        "Cannot submit PO until all required fields and math checks pass.",
        validation
      );
    }

    const fromStatus = po.status;
    const action = fromStatus === "DRAFT" ? "SUBMIT" : "RESUBMIT";

    const { rows: updated } = await client.query(
      `
      UPDATE purchase_orders
      SET status = 'SUBMITTED', updated_at = now()
      WHERE id = $1
        AND created_by = $2
        AND status = $3
      RETURNING id
      `,
      [poId, user.id, fromStatus]
    );

    if (updated.length === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(409, "PO could not be submitted (status changed).");
    }

    const cleanRemark = String(remark || "").trim() || null;
    await client.query(
      `
      INSERT INTO po_history (po_id, actor_id, action, from_status, to_status, remark)
      VALUES ($1, $2, $3, $4, 'SUBMITTED', $5)
      `,
      [poId, user.id, action, fromStatus, cleanRemark]
    );

    await client.query("COMMIT");
    return { id: poId, action, status: "SUBMITTED" };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically approves or rejects a SUBMITTED PO.
 * Enforces exact order:
 *   403 (role) -> 404 (missing/hidden DRAFT) -> 403 (own PO) -> 409 (wrong status) -> 400 (empty reject reason)
 * Uses atomic conditional UPDATE ... WHERE id=$1 AND status='SUBMITTED' AND created_by <> $2
 * so two concurrent approvals cannot both succeed.
 */
async function decidePO(poId, user, decision, remark = null) {
  if (!user.is_approver) {
    throw new ServiceError(403, "Forbidden: Approver role required.");
  }
  if (!isValidUuid(poId)) {
    throw new ServiceError(404, "Purchase order not found.");
  }

  const toStatus = decision === "APPROVE" ? "APPROVED" : "REJECTED";
  const cleanRemark = String(remark || "").trim() || null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Pre-check to enforce exact 404 -> 403 (own PO) -> 409 (status) -> 400 (input) order
    const { rows: preRows } = await client.query(
      "SELECT id, status, created_by FROM purchase_orders WHERE id = $1",
      [poId]
    );
    if (
      preRows.length === 0 ||
      (preRows[0].status === "DRAFT" && preRows[0].created_by !== user.id)
    ) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "Purchase order not found.");
    }
    if (preRows[0].created_by === user.id) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        403,
        "Forbidden: You cannot approve or reject a PO you created."
      );
    }
    if (preRows[0].status !== "SUBMITTED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        `Cannot ${decision.toLowerCase()} PO while status is ${preRows[0].status}.`
      );
    }
    if (decision === "REJECT" && !cleanRemark) {
      await client.query("ROLLBACK");
      throw new ServiceError(400, "Rejection reason is required.");
    }

    // Atomic conditional update: guards against parallel double-approve race conditions
    const { rows: updated } = await client.query(
      `
      UPDATE purchase_orders
      SET status = $1, updated_at = now()
      WHERE id = $2
        AND status = 'SUBMITTED'
        AND created_by <> $3
      RETURNING id
      `,
      [toStatus, poId, user.id]
    );

    if (updated.length === 0) {
      // Lost race or state changed — re-read inside same transaction to pick exact error
      const { rows: reRows } = await client.query(
        "SELECT id, status, created_by FROM purchase_orders WHERE id = $1",
        [poId]
      );
      await client.query("ROLLBACK");
      if (
        reRows.length === 0 ||
        (reRows[0].status === "DRAFT" && reRows[0].created_by !== user.id)
      ) {
        throw new ServiceError(404, "Purchase order not found.");
      }
      if (reRows[0].created_by === user.id) {
        throw new ServiceError(
          403,
          "Forbidden: You cannot approve or reject a PO you created."
        );
      }
      throw new ServiceError(
        409,
        `Cannot ${decision.toLowerCase()} PO while status is ${reRows[0].status}.`
      );
    }

    await client.query(
      `
      INSERT INTO po_history (po_id, actor_id, action, from_status, to_status, remark)
      VALUES ($1, $2, $3, 'SUBMITTED', $4, $5)
      `,
      [poId, user.id, decision, toStatus, cleanRemark]
    );

    await client.query("COMMIT");
    return { id: poId, action: decision, status: toStatus };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Creates a DRAFT PO from an uploaded PDF inside a single transaction:
 *   1. Insert DB row (catches duplicate po_number BEFORE touching storage)
 *   2. Insert any parsed line items
 *   3. Upload PDF buffer to Supabase Storage under <uuid>.pdf
 *   4. Commit; any storage error rolls back the DB transaction
 */
async function createPOFromPdfUpload(user, pdfBuffer, parsedData, uploadFn) {
  if (!user.is_creator) {
    throw new ServiceError(403, "Forbidden: Creator role required.");
  }

  const poId = uuidv4();
  const pdfPath = `${poId}.pdf`;
  const extractionMethod = parsedData?.extraction_method || "manual";
  const poNumber = parsedData?.po_number
    ? normalizePoNumber(parsedData.po_number)
    : null;
  const poDate = parsedData?.po_date || null;
  const vendorName = parsedData?.vendor_name
    ? String(parsedData.vendor_name).trim()
    : null;
  const documentTotal = parsedData?.document_total || null;
  const lineItems = Array.isArray(parsedData?.line_items)
    ? parsedData.line_items
    : [];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `
      INSERT INTO purchase_orders
        (id, po_number, po_date, vendor_name, document_total, status, created_by, pdf_path, extraction_method)
      VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6, $7, $8)
      RETURNING *
      `,
      [
        poId,
        poNumber || null,
        poDate || null,
        vendorName || null,
        documentTotal || null,
        user.id,
        pdfPath,
        extractionMethod,
      ]
    );

    for (let i = 0; i < lineItems.length; i++) {
      const item = lineItems[i];
      await client.query(
        `
        INSERT INTO po_line_items
          (po_id, line_order, sku, description, quantity, unit_price, line_total)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          poId,
          item.line_order || i + 1,
          item.sku || null,
          item.description,
          item.quantity,
          item.unit_price,
          item.line_total,
        ]
      );
    }

    await uploadFn(pdfPath, pdfBuffer);
    await client.query("COMMIT");
    return formatPoRow(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      throw new ServiceError(409, "PO number already exists.");
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  ServiceError,
  listPOsForUser,
  getPOForUser,
  createManualPO,
  createPOFromPdfUpload,
  updatePO,
  submitPO,
  decidePO,
};
