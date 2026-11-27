/**
 * app/po_validators.js
 * ────────────────────
 * Single source of truth for parsing and validating Purchase Orders.
 *
 * Used by:
 *   1. The PO review/detail page (to highlight failing fields)
 *   2. Every save and submit on the server (regardless of what the browser sent)
 *   3. Phase 4 & 5 PDF extraction (same money/date/math rules)
 *
 * Money is ALWAYS handled with Decimal (decimal.js), never JS float.
 * Dates are stored as ISO YYYY-MM-DD and formatted as DD-MM-YYYY for display.
 */

const Decimal = require("decimal.js");

const TOLERANCE = new Decimal("1");

const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

/**
 * Normalizes PO number: trimmed and uppercase.
 */
function normalizePoNumber(raw) {
  if (raw === null || raw === undefined) return "";
  return String(raw).trim().toUpperCase();
}

/**
 * Parses currency strings like '₹1,24,500.00', 'Rs. 124500', 'INR 1,24,500',
 * '124,500' into a positive Decimal. Throws if invalid or <= 0.
 */
function parseMoney(raw) {
  if (raw === null || raw === undefined) {
    throw new Error("Amount is required");
  }
  const str = String(raw).trim();
  if (!str) {
    throw new Error("Amount is required");
  }
  const cleaned = str
    .replace(/\b(rs|inr)\b\.?/gi, "")
    .replace(/₹|\/-/g, "")
    .replace(/,/g, "")
    .trim();

  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error(`Invalid number: ${raw}`);
  }
  const dec = new Decimal(cleaned);
  if (dec.lte(0)) {
    throw new Error("Must be greater than zero");
  }
  return dec;
}

/**
 * Parses a positive quantity/number into Decimal.
 */
function parsePositiveNumber(raw) {
  if (raw === null || raw === undefined) {
    throw new Error("Value is required");
  }
  const cleaned = String(raw).replace(/,/g, "").trim();
  if (!cleaned || !/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error(`Invalid number: ${raw}`);
  }
  const dec = new Decimal(cleaned);
  if (dec.lte(0)) {
    throw new Error("Must be greater than zero");
  }
  return dec;
}

/**
 * Validates calendar date components and returns "YYYY-MM-DD".
 */
function buildIsoDate(year, month, day) {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error("Invalid calendar date");
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new Error("Invalid calendar date");
  }
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return `${year}-${mm}-${dd}`;
}

/**
 * Parses dates assuming day-month-year:
 *   DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY, "15 Nov 2026", "15-Nov-2026",
 *   and also accepts ISO YYYY-MM-DD (from HTML <input type="date"> or APIs).
 * Returns ISO "YYYY-MM-DD".
 */
function parseDate(raw) {
  if (raw === null || raw === undefined) {
    throw new Error("Date is required");
  }
  const s = String(raw).replace(/\s+/g, " ").trim();
  if (!s) {
    throw new Error("Date is required");
  }

  // ISO YYYY-MM-DD
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    return buildIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // Day-first numeric: DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) {
    return buildIsoDate(Number(m[3]), Number(m[2]), Number(m[1]));
  }

  // Textual month: "15 Nov 2026", "15 November 2026", "15-Nov-2026"
  m = s.match(/^(\d{1,2})[\s-]+([a-zA-Z]+)[\s,-]+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (!mon) {
      throw new Error(`Unrecognised month in date: ${raw}`);
    }
    return buildIsoDate(Number(m[3]), mon, Number(m[1]));
  }

  throw new Error(`Unrecognised date format: ${raw}`);
}

/**
 * Formats an ISO "YYYY-MM-DD" string as "DD-MM-YYYY" for UI display.
 */
function formatDateDDMMYYYY(iso) {
  if (!iso) return "";
  const str = String(iso).slice(0, 10);
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return str;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/**
 * Converts HTML form fields or JSON body into a uniform structure for validatePO().
 */
function extractPoInput(body) {
  let rawLines = [];

  if (Array.isArray(body.line_items)) {
    rawLines = body.line_items;
  } else {
    const toArr = (v) => {
      if (v === undefined || v === null) return [];
      return Array.isArray(v) ? v : [v];
    };
    const skus = toArr(body.sku);
    const descs = toArr(body.description);
    const qtys = toArr(body.quantity);
    const prices = toArr(body.unit_price);
    const totals = toArr(body.line_total);
    const len = Math.max(skus.length, descs.length, qtys.length, prices.length, totals.length);

    for (let i = 0; i < len; i++) {
      const row = {
        sku: skus[i] ?? "",
        description: descs[i] ?? "",
        quantity: qtys[i] ?? "",
        unit_price: prices[i] ?? "",
        line_total: totals[i] ?? "",
      };
      // Skip completely empty rows in the HTML form
      const hasAny = Object.values(row).some((v) => String(v).trim() !== "");
      if (hasAny) {
        rawLines.push(row);
      }
    }
  }

  return {
    po_number: body.po_number ?? "",
    po_date: body.po_date ?? "",
    vendor_name: body.vendor_name ?? "",
    document_total: body.document_total ?? "",
    line_items: rawLines,
  };
}

/**
 * Validates a PO (header + line items) and computes math checks.
 * Never throws; returns a structured result object:
 *   {
 *     valid: boolean,
 *     errors: { po_number?, po_date?, vendor_name?, document_total? },
 *     warnings: string[],
 *     lineErrors: Array<{ description?, quantity?, unit_price?, line_total? }>,
 *     calculatedTotal: string | null,
 *     totalsMatch: boolean | null,
 *     normalized: { po_number, po_date, vendor_name, document_total, line_items }
 *   }
 */
function validatePO(input) {
  const errors = {};
  const warnings = [];
  const lineErrors = [];

  const poNumber = normalizePoNumber(input.po_number);
  if (!poNumber) {
    errors.po_number = "PO number is required.";
  }

  let poDateIso = null;
  if (!String(input.po_date || "").trim()) {
    errors.po_date = "PO date is required.";
  } else {
    try {
      poDateIso = parseDate(input.po_date);
    } catch (err) {
      errors.po_date = "Invalid date (expected DD-MM-YYYY or 15 Nov 2026).";
    }
  }

  const vendorName = String(input.vendor_name || "").trim();
  if (!vendorName) {
    errors.vendor_name = "Vendor name is required.";
  }

  let docTotalDec = null;
  if (!String(input.document_total ?? "").trim()) {
    errors.document_total = "PO total is required.";
  } else {
    try {
      docTotalDec = parseMoney(input.document_total);
    } catch (err) {
      errors.document_total = "PO total must be a valid positive amount.";
    }
  }

  const rawLines = Array.isArray(input.line_items) ? input.line_items : [];
  const normalizedLines = [];
  let sumLines = new Decimal(0);
  let allLinesHaveValidTotal = rawLines.length > 0;

  for (let i = 0; i < rawLines.length; i++) {
    const item = rawLines[i] || {};
    const lErr = {};

    const sku = String(item.sku || "").trim();
    const description = String(item.description || "").trim();
    if (!description) {
      lErr.description = "Description is required.";
    }

    let qtyDec = null;
    try {
      qtyDec = parsePositiveNumber(item.quantity);
    } catch {
      lErr.quantity = "Quantity must be positive.";
    }

    let priceDec = null;
    try {
      priceDec = parseMoney(item.unit_price);
    } catch {
      lErr.unit_price = "Unit price must be positive.";
    }

    let lineTotalDec = null;
    try {
      lineTotalDec = parseMoney(item.line_total);
    } catch {
      lErr.line_total = "Line total must be positive.";
      allLinesHaveValidTotal = false;
    }

    if (qtyDec && priceDec && lineTotalDec) {
      const expectedLine = qtyDec.times(priceDec);
      if (expectedLine.minus(lineTotalDec).abs().gt(TOLERANCE)) {
        lErr.line_total = `Qty × Price = ₹${expectedLine.toFixed(2)}, but line total is ₹${lineTotalDec.toFixed(2)} (diff > ₹1).`;
      }
    }

    if (lineTotalDec) {
      sumLines = sumLines.plus(lineTotalDec);
    }

    lineErrors.push(lErr);
    normalizedLines.push({
      line_order: i + 1,
      sku: sku || null,
      description,
      quantity: qtyDec ? qtyDec.toFixed(3).replace(/\.?0+$/, "") : String(item.quantity || ""),
      unit_price: priceDec ? priceDec.toFixed(2) : String(item.unit_price || ""),
      line_total: lineTotalDec ? lineTotalDec.toFixed(2) : String(item.line_total || ""),
    });
  }

  let calculatedTotal = null;
  let totalsMatch = null;

  if (rawLines.length === 0) {
    warnings.push("Line items not checked");
  } else if (allLinesHaveValidTotal) {
    calculatedTotal = sumLines.toFixed(2);
    if (docTotalDec) {
      totalsMatch = sumLines.minus(docTotalDec).abs().lte(TOLERANCE);
      if (!totalsMatch) {
        errors.document_total = `Sum of line totals is ₹${calculatedTotal}, which does not match PO total ₹${docTotalDec.toFixed(2)} (diff > ₹1).`;
      }
    }
  }

  const hasHeaderErrors = Object.keys(errors).length > 0;
  const hasLineErrors = lineErrors.some((le) => Object.keys(le).length > 0);

  return {
    valid: !hasHeaderErrors && !hasLineErrors,
    errors,
    warnings,
    lineErrors,
    calculatedTotal,
    totalsMatch,
    normalized: {
      po_number: poNumber,
      po_date: poDateIso,
      vendor_name: vendorName,
      document_total: docTotalDec ? docTotalDec.toFixed(2) : null,
      line_items: normalizedLines,
    },
  };
}

module.exports = {
  normalizePoNumber,
  parseMoney,
  parsePositiveNumber,
  parseDate,
  formatDateDDMMYYYY,
  extractPoInput,
  validatePO,
};
