/**
 * app/pdf_parser.js
 * ─────────────────
 * Extracts PO data from digital PDF text using pdfjs-dist.
 *
 * Built from the ACTUAL raw text of the 4 sample PDFs (see pdf_text_dump.md):
 *
 *   sample_1: "PO Number : PO-2026-001  PO Date : 15-11-2026"  (₹ prefix)
 *   sample_2: "P.O. # : PO-2026-003    PO Date : 20.11.2026"   (INR prefix)
 *   sample_3: "PO Number : PO-2026-001  PO Date : 15 Nov 2026"  (duplicate)
 *   sample_4: "×¸÷ ¿«°×¦¶ U«¿¦®¸÷¿°§¯ ..."                    (garbled)
 *
 * Flow:
 *   1. Extract text from PDF buffer via pdfjs-dist (Y-sorted lines).
 *   2. Readability gate: check printable-char ratio + anchor words.
 *      Fail → { readable: false } → caller creates DRAFT with manual entry.
 *   3. Level 1: Parse header fields (PO number, date, vendor, total).
 *   4. Level 2: Parse line items table (SKU, description, qty, unit price, amount).
 *      Handles wrapped descriptions (continuation lines without an SKU code).
 */

const fs = require("fs");
const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
const { parseMoney, parsePositiveNumber, parseDate } = require("./po_validators");

// ── 1. TEXT EXTRACTION ────────────────────────────────────────────────

/**
 * Extracts text from a PDF buffer.  Groups text items into lines by Y position.
 * Returns an array of line strings + the joined fullText.
 */
async function extractTextFromBuffer(buffer) {
  const data = new Uint8Array(buffer);
  const doc = await pdfjsLib.getDocument({
    data,
    useSystemFonts: true,
    verbosity: 0,
  }).promise;
  const allLines = [];

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    // Keep natural PDF stream order so multi-column header blocks (Vendor vs Delivery)
    // stay separated instead of merging across columns.
    const items = content.items.filter((it) => it.str !== undefined);

    let currentY = null;
    let currentLine = "";

    for (const item of items) {
      const y = Math.round(item.transform[5]);
      if (currentY === null || Math.abs(y - currentY) > 3) {
        if (currentLine) allLines.push(currentLine);
        currentLine = item.str;
        currentY = y;
      } else {
        if (
          currentLine &&
          !currentLine.endsWith(" ") &&
          !item.str.startsWith(" ")
        ) {
          currentLine += " ";
        }
        currentLine += item.str;
      }
    }
    if (currentLine) allLines.push(currentLine);
  }

  return { lines: allLines, fullText: allLines.join("\n") };
}

// ── 2. READABILITY GATE ───────────────────────────────────────────────

// Anchor words: at least 3 of these must appear in the text.
// Tuned against sample_4 (garbled: 0 hits) vs sample_1/2/3 (6+ hits).
const ANCHORS = [
  "purchase order",
  "po",
  "date",
  "vendor",
  "supplier",
  "total",
  "qty",
  "quantity",
  "price",
  "amount",
  "sku",
  "description",
];

/**
 * Returns true if the text looks like a readable PO document.
 * Checks:
 *   - At least 80 chars of text
 *   - >= 90% "sane" characters (alphanumeric, space, common punctuation)
 *   - >= 15 lowercase words of 2+ letters
 *   - >= 3 anchor words matched
 *
 * sample_4 (garbled): 383 chars, ~20% sane ratio, 0 anchor hits → FAIL
 * sample_1 (clean):   738 chars, ~98% sane ratio, 8 anchor hits → PASS
 */
function textIsUsable(text) {
  const t = text.trim();
  if (t.length < 80) return false;

  const sane = [...t].filter(
    (c) =>
      (c >= "a" && c <= "z") ||
      (c >= "A" && c <= "Z") ||
      (c >= "0" && c <= "9") ||
      " \t\n\r₹.,:/-#()&%".includes(c)
  ).length;
  if (sane / t.length < 0.9) return false;

  const low = t.toLowerCase();
  const wordCount = (low.match(/[a-z]{2,}/g) || []).length;
  if (wordCount < 15) return false;

  const anchorHits = ANCHORS.filter((a) => {
    const re = new RegExp(`\\b${a.replace(/\s+/g, "\\s+")}\\b`, "i");
    return re.test(low);
  });
  return anchorHits.length >= 3;
}

// ── 3. LEVEL 1: HEADER PARSING ───────────────────────────────────────

/**
 * Regex patterns built from the REAL sample text:
 *
 *   "PO Number : PO-2026-001"     → /(?:PO\s*(?:Number|No\.?)|P\.O\.\s*#|Order\s*No\.?)\s*[:\-]\s*(.+)/i
 *   "PO Date : 15-11-2026"        → /(?:PO\s*Date|Date)\s*[:\-]\s*(.+)/i
 *   "Vendor : ABC Industries"     → /(?:Vendor|Supplier)\s*[:\-]\s*(.+)/i
 *   "PO TOTAL : ₹2,54,200.00"    → /(?:PO\s*TOTAL|Grand\s*Total|Net\s*Total|Total\s*Amount|TOTAL)\s*[:\-]\s*(.+)/i
 */

// Match PO number label variants:
//   "PO Number :", "PO No:", "P.O. # :", "Order No.:", "Purchase Order No.:"
const RE_PO_NUMBER =
  /(?:(?:Purchase\s*Order|Order|PO)\s*(?:Number|No\.?|#)|P\.O\.\s*#)\s*[:–\-]\s*(.+)/i;

// Match date label ("PO Date :", "Order Date :", "Date :"):
const RE_PO_DATE = /(?:PO\s*Date|Order\s*Date|Date)\s*[:–\-]\s*(.+)/i;

// Match vendor label:
const RE_VENDOR = /(?:Vendor|Supplier)\s*[:–\-]\s*(.+)/i;

// Match PO total label (word boundary avoids matching "Subtotal"):
const RE_PO_TOTAL =
  /\b(?:PO\s*TOTAL|Grand\s*Total|Net\s*Total|Total\s*Amount|TOTAL)\s*[:–\-]\s*(.+)/i;

/**
 * Extracts a money value from a captured group that may contain trailing text.
 * e.g. "₹2,54,200.00" or "INR 1,42,500.00" or "Rs. 60000"
 * Returns the matched money string or null.
 */
function extractMoneyFromCapture(raw) {
  if (!raw) return null;
  // Grab leading currency symbol/prefix + digits + commas + optional decimal
  const m = raw.match(/(?:₹|Rs\.?\s*|INR\s*)?[\d,]+(?:\.\d+)?/);
  return m ? m[0].trim() : null;
}

/**
 * Level 1: Extract PO Number, PO Date, Vendor, and Document Total from lines.
 */
function parseHeader(lines) {
  const result = {
    po_number: null,
    po_date: null,
    vendor_name: null,
    document_total: null,
  };

  for (const line of lines) {
    const trimmed = line.trim();

    // PO Number — may appear on same line as PO Date, so check both
    if (!result.po_number) {
      const m = trimmed.match(RE_PO_NUMBER);
      if (m) {
        // The captured group might contain "PO-2026-001 PO Date : 15-11-2026"
        // Stop at double-space or a Date label
        const val = m[1].trim();
        const split = val.split(/\s{2,}|(?=(?:PO\s*|Order\s*)?Date\s*[:–\-])/i);
        result.po_number = split[0].trim() || null;
      }
    }

    // PO Date — same line may have been partially consumed above
    if (!result.po_date) {
      const m = trimmed.match(RE_PO_DATE);
      if (m) {
        const raw = m[1].trim();
        try {
          result.po_date = parseDate(raw);
        } catch {
          // Never pass non-ISO strings to PostgreSQL DATE column
          result.po_date = null;
        }
      }
    }

    // Vendor — stop before any right-column label on the same line (e.g. Delivery :, Date :)
    if (!result.vendor_name) {
      const m = trimmed.match(RE_VENDOR);
      if (m) {
        const val = m[1].trim();
        const split = val.split(
          /\s{2,}|(?=(?:Delivery|Payment|Ship\s*To|Bill\s*To|PO\s*Date|Order\s*Date|Date)\s*[:–\-])/i
        );
        result.vendor_name = split[0].trim() || null;
      }
    }

    // PO Total
    if (!result.document_total) {
      const m = trimmed.match(RE_PO_TOTAL);
      if (m) {
        const moneyStr = extractMoneyFromCapture(m[1].trim());
        if (moneyStr) {
          try {
            result.document_total = parseMoney(moneyStr).toFixed(2);
          } catch {
            // Never pass unparsed strings to PostgreSQL NUMERIC column
            result.document_total = null;
          }
        }
      }
    }
  }

  return result;
}

// ── 4. LEVEL 2: LINE ITEMS PARSING ───────────────────────────────────

/**
 * Finds the table header line ("SKU Description Qty Unit Price Amount")
 * and returns its index, or -1.
 */
function findTableHeaderIndex(lines) {
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].toLowerCase();
    // All samples have "SKU" and "Description" and "Qty" on the header line
    if (
      low.includes("sku") &&
      low.includes("description") &&
      (low.includes("qty") || low.includes("quantity"))
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Regex to match a line item row.
 * Built from the REAL sample lines:
 *   "MC-001 Body Wash 200ml 500 ₹120.00 ₹60,000.00"
 *   "MC-014 Coffee Face Scrub 100g 300 INR 95.00 INR 28,500.00"
 *   "HY-118 Vitamin C Face Serum 30ml 400 ₹245.50 ₹98,200.00"
 *
 * Pattern:
 *   SKU (letters-digits or letters+digits, e.g. MC-001, HY-203)
 *   Description (free text, greedy but non-greedy enough to leave numbers)
 *   Qty (integer)
 *   Unit Price (currency prefix + number with commas)
 *   Line Total / Amount (currency prefix + number with commas)
 *
 * The regex uses a lookahead for the numeric tail: qty + price + amount.
 */
const RE_LINE_ITEM =
  /^([A-Z]{1,6}[-\s_]?\d{1,6})\s+(.+?)\s+(\d+(?:\.\d+)?)\s+(?:₹|Rs\.?\s*|INR\s*)?([\d,]+(?:\.\d+)?)\s+(?:₹|Rs\.?\s*|INR\s*)?([\d,]+(?:\.\d+)?)\s*$/;

/**
 * Checks if a line is a "continuation" of a wrapped description.
 * Continuation lines do NOT start with an SKU-like code and are NOT
 * the PO Total or Terms or other footer lines.
 *
 * From sample_1: "and Walnut Shell 250g" is a continuation of MC-027.
 */
function isContinuationLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // If it looks like a new SKU row, PO TOTAL, Terms, Authorised, or SIGNED — not a continuation
  if (/^[A-Z]{1,6}[-\s_]?\d{1,6}\s/.test(trimmed)) return false;
  if (/^(PO\s*TOTAL|Grand\s*Total|Net\s*Total|Total|Terms|Authorised|SIGNED)/i.test(trimmed)) return false;
  if (/^(Delivery|Payment)\s*:/i.test(trimmed)) return false;
  return true;
}

/**
 * Level 2: Parse line items from the table section of the text.
 * Handles wrapped descriptions by joining continuation lines.
 *
 * Returns an array of { sku, description, quantity, unit_price, line_total }.
 */
function parseLineItems(lines) {
  const headerIdx = findTableHeaderIndex(lines);
  if (headerIdx === -1) return [];

  const items = [];
  let pendingItem = null;

  // Start from the line after the table header
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // Stop at PO TOTAL or other footer lines
    if (/^(PO\s*TOTAL|Grand\s*Total|Net\s*Total|Total\s*Amount|TOTAL)\s*[:–\-]/i.test(line)) break;
    if (/^(Terms|Authorised|SIGNED)/i.test(line)) break;

    const m = line.match(RE_LINE_ITEM);
    if (m) {
      let qty, unitPrice, lineTotal;
      try {
        qty = parsePositiveNumber(m[3]).toFixed(3).replace(/\.?0+$/, "");
        unitPrice = parseMoney(m[4]).toFixed(2);
        lineTotal = parseMoney(m[5]).toFixed(2);
      } catch {
        // Skip rows with non-positive / unparseable numeric cells so DB CHECK (> 0) won't crash
        if (pendingItem) items.push(pendingItem);
        pendingItem = null;
        continue;
      }

      if (pendingItem) items.push(pendingItem);
      pendingItem = {
        sku: m[1].trim(),
        description: m[2].trim(),
        quantity: qty,
        unit_price: unitPrice,
        line_total: lineTotal,
      };
    } else if (pendingItem && isContinuationLine(line)) {
      // Wrapped description line — append to previous item's description
      pendingItem.description += " " + line;
    } else {
      // Unrecognised line — flush pending and stop (we've left the table)
      if (pendingItem) items.push(pendingItem);
      pendingItem = null;
      break;
    }
  }

  // Flush last pending item
  if (pendingItem) items.push(pendingItem);

  return items;
}

// ── 5. PUBLIC API ────────────────────────────────────────────────────

/**
 * Full PDF parsing pipeline.
 *
 * Returns:
 *   {
 *     readable: boolean,
 *     extraction_method: 'text_layer' | 'manual',
 *     po_number, po_date, vendor_name, document_total,  (Level 1)
 *     line_items: [...],                                  (Level 2)
 *     raw_text: string,                                   (for debugging)
 *   }
 *
 * If readable is false, all fields except raw_text are null/empty —
 * the caller shows a banner and falls back to manual entry.
 */
async function parsePdf(buffer) {
  const { lines, fullText } = await extractTextFromBuffer(buffer);

  if (!textIsUsable(fullText)) {
    return {
      readable: false,
      extraction_method: "manual",
      po_number: null,
      po_date: null,
      vendor_name: null,
      document_total: null,
      line_items: [],
      raw_text: fullText,
    };
  }

  const header = parseHeader(lines);
  const lineItems = parseLineItems(lines);

  // Add line_order to each item
  const numberedItems = lineItems.map((item, idx) => ({
    ...item,
    line_order: idx + 1,
  }));

  return {
    readable: true,
    extraction_method: "text_layer",
    po_number: header.po_number,
    po_date: header.po_date,
    vendor_name: header.vendor_name,
    document_total: header.document_total,
    line_items: numberedItems,
    raw_text: fullText,
  };
}

module.exports = {
  extractTextFromBuffer,
  textIsUsable,
  parseHeader,
  parseLineItems,
  parsePdf,
};
