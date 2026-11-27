/**
 * tests/pdf_parser.test.js
 * ────────────────────────
 * Unit tests for money/date parsers, validatePO(), and pdf_parser.js
 * against all 4 real sample PDFs in the repository root.
 */

const fs = require("fs");
const path = require("path");
const {
  parseMoney,
  parseDate,
  formatDateDDMMYYYY,
  validatePO,
} = require("../app/po_validators");
const {
  parsePdf,
  parseHeader,
  parseLineItems,
  textIsUsable,
} = require("../app/pdf_parser");

const ROOT = path.resolve(__dirname, "..");

describe("po_validators: money, dates, and math checks", () => {
  test("parseMoney handles INR, Rs., ₹, and commas identically using Decimal", () => {
    expect(parseMoney("₹1,24,500.00").toFixed(2)).toBe("124500.00");
    expect(parseMoney("Rs. 124500").toFixed(2)).toBe("124500.00");
    expect(parseMoney("INR 1,24,500").toFixed(2)).toBe("124500.00");
    expect(parseMoney("124,500").toFixed(2)).toBe("124500.00");
    expect(parseMoney("₹245.50/-").toFixed(2)).toBe("245.50");
  });

  test("parseMoney rejects zero, negative, and garbage values", () => {
    expect(() => parseMoney("0")).toThrow();
    expect(() => parseMoney("-100")).toThrow();
    expect(() => parseMoney("abc")).toThrow();
    expect(() => parseMoney("")).toThrow();
  });

  test("parseDate handles day-first formats and converts to ISO YYYY-MM-DD", () => {
    expect(parseDate("15-11-2026")).toBe("2026-11-15");
    expect(parseDate("15/11/2026")).toBe("2026-11-15");
    expect(parseDate("15.11.2026")).toBe("2026-11-15");
    expect(parseDate("15 Nov 2026")).toBe("2026-11-15");
    expect(parseDate("2026-11-15")).toBe("2026-11-15");
    expect(formatDateDDMMYYYY("2026-11-15")).toBe("15-11-2026");
  });

  test("parseDate rejects impossible calendar dates", () => {
    expect(() => parseDate("31-02-2026")).toThrow();
    expect(() => parseDate("15-13-2026")).toThrow();
    expect(() => parseDate("not a date")).toThrow();
  });

  test("validatePO enforces line math and PO total math within ₹1", () => {
    const good = validatePO({
      po_number: " po-2026-1 ",
      po_date: "15-11-2026",
      vendor_name: "ABC Industries",
      document_total: "₹1,24,500.00",
      line_items: [
        { sku: "MC-001", description: "Body Wash", quantity: "500", unit_price: "120", line_total: "60000" },
        { sku: "MC-014", description: "Scrub", quantity: "300", unit_price: "95", line_total: "28500" },
        { sku: "HY-203", description: "Sunscreen", quantity: "200", unit_price: "180", line_total: "36000" },
      ],
    });
    expect(good.valid).toBe(true);
    expect(good.normalized.po_number).toBe("PO-2026-1");
    expect(good.normalized.po_date).toBe("2026-11-15");
    expect(good.totalsMatch).toBe(true);

    // Line math off by ₹2
    const badLine = validatePO({
      po_number: "PO-1",
      po_date: "15-11-2026",
      vendor_name: "ABC",
      document_total: "1002",
      line_items: [
        { sku: "A1", description: "Item", quantity: "10", unit_price: "100", line_total: "1002" },
      ],
    });
    expect(badLine.valid).toBe(false);
    expect(badLine.lineErrors[0].line_total).toBeDefined();

    // PO total off by > ₹1
    const badTotal = validatePO({
      po_number: "PO-1",
      po_date: "15-11-2026",
      vendor_name: "ABC",
      document_total: "1200",
      line_items: [
        { sku: "A1", description: "Item", quantity: "10", unit_price: "100", line_total: "1000" },
      ],
    });
    expect(badTotal.valid).toBe(false);
    expect(badTotal.errors.document_total).toBeDefined();
  });

  test("validatePO emits 'Line items not checked' when no line items exist", () => {
    const res = validatePO({
      po_number: "PO-99",
      po_date: "15-11-2026",
      vendor_name: "Vendor X",
      document_total: "5000",
      line_items: [],
    });
    expect(res.valid).toBe(true);
    expect(res.warnings).toContain("Line items not checked");
  });
});

describe("pdf_parser: real sample PDFs and edge cases", () => {
  test("sample_1_digital.pdf extracts header, all 5 lines (incl. wrapped MC-027), and passes validatePO", async () => {
    const buf = fs.readFileSync(path.join(ROOT, "sample_1_digital.pdf"));
    const parsed = await parsePdf(buf);

    expect(parsed.readable).toBe(true);
    expect(parsed.extraction_method).toBe("text_layer");
    expect(parsed.po_number).toBe("PO-2026-001");
    expect(parsed.po_date).toBe("2026-11-15");
    expect(parsed.vendor_name).toBe("ABC Industries");
    expect(parsed.document_total).toBe("254200.00");
    expect(parsed.line_items).toHaveLength(5);
    expect(parsed.line_items[3].sku).toBe("MC-027");
    expect(parsed.line_items[3].description).toBe(
      "Coffee Body Scrub with Arabica Extract and Walnut Shell 250g"
    );

    const v = validatePO(parsed);
    expect(v.valid).toBe(true);
    expect(v.totalsMatch).toBe(true);
  });

  test("sample_2_mismatch.pdf extracts P.O. #, DD.MM.YYYY, INR lines, and flags ₹1,24,500 vs ₹1,42,500", async () => {
    const buf = fs.readFileSync(path.join(ROOT, "sample_2_mismatch.pdf"));
    const parsed = await parsePdf(buf);

    expect(parsed.readable).toBe(true);
    expect(parsed.po_number).toBe("PO-2026-003");
    expect(parsed.po_date).toBe("2026-11-20");
    expect(parsed.vendor_name).toBe("XYZ Cosmetics LLP");
    expect(parsed.document_total).toBe("142500.00");
    expect(parsed.line_items).toHaveLength(3);

    const v = validatePO(parsed);
    expect(v.valid).toBe(false);
    expect(v.calculatedTotal).toBe("124500.00");
    expect(v.totalsMatch).toBe(false);
    expect(v.errors.document_total).toMatch(/124500\.00.*142500\.00/);
  });

  test("sample_3_resent.pdf extracts PO-2026-001 and '15 Nov 2026' date", async () => {
    const buf = fs.readFileSync(path.join(ROOT, "sample_3_resent.pdf"));
    const parsed = await parsePdf(buf);

    expect(parsed.readable).toBe(true);
    expect(parsed.po_number).toBe("PO-2026-001");
    expect(parsed.po_date).toBe("2026-11-15");
    expect(parsed.line_items).toHaveLength(5);
  });

  test("sample_4_garbled.pdf fails readability gate and falls back to manual with empty fields", async () => {
    const buf = fs.readFileSync(path.join(ROOT, "sample_4_garbled.pdf"));
    const parsed = await parsePdf(buf);

    expect(parsed.readable).toBe(false);
    expect(parsed.extraction_method).toBe("manual");
    expect(parsed.po_number).toBeNull();
    expect(parsed.po_date).toBeNull();
    expect(parsed.vendor_name).toBeNull();
    expect(parsed.document_total).toBeNull();
    expect(parsed.line_items).toEqual([]);
  });

  test("parseHeader & parseLineItems handle alternate labels and wrapped numeric lines", () => {
    const h = parseHeader([
      "Order No. : ORD-77 Date : 15/11/2026",
      "Supplier : Test Vendor Delivery : Warehouse",
      "Subtotal : 100.00",
      "Grand Total : Rs. 120.00",
    ]);
    expect(h.po_number).toBe("ORD-77");
    expect(h.po_date).toBe("2026-11-15");
    expect(h.vendor_name).toBe("Test Vendor");
    expect(h.document_total).toBe("120.00");

    const lines = parseLineItems([
      "SKU Description Qty Unit Price Amount",
      "SKU-10 Cream 2 60.00 120.00",
      "250g Jar",
      "PO TOTAL : 120.00",
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0].description).toBe("Cream 250g Jar");
    expect(textIsUsable("short")).toBe(false);
  });
});
