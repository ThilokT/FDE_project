/**
 * scripts/dump_pdf_text.js
 * ────────────────────────
 * Extracts raw text from every PDF in the project root using pdfjs-dist
 * and prints it to stdout for parser development.
 *
 * Usage: node scripts/dump_pdf_text.js
 */

const fs = require("fs");
const path = require("path");
const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");

async function extractText(pdfPath) {
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjsLib.getDocument({ data, useSystemFonts: true }).promise;

  const result = { pages: [], fullText: "" };

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();

    // Build lines by grouping text items that share the same Y coordinate
    const items = content.items.filter((it) => it.str !== undefined);
    const lines = [];
    let currentY = null;
    let currentLine = "";

    for (const item of items) {
      const y = Math.round(item.transform[5]); // Y position
      if (currentY === null || Math.abs(y - currentY) > 3) {
        if (currentLine) lines.push(currentLine);
        currentLine = item.str;
        currentY = y;
      } else {
        // Same line — add space separator if needed
        if (currentLine && !currentLine.endsWith(" ") && !item.str.startsWith(" ")) {
          currentLine += " ";
        }
        currentLine += item.str;
      }
    }
    if (currentLine) lines.push(currentLine);

    const pageText = lines.join("\n");
    result.pages.push({ pageNum: i, lines, text: pageText });
    result.fullText += (result.fullText ? "\n" : "") + pageText;
  }

  return result;
}

async function main() {
  const rootDir = path.resolve(__dirname, "..");
  const pdfFiles = fs
    .readdirSync(rootDir)
    .filter((f) => f.startsWith("sample_") && f.endsWith(".pdf"))
    .sort();

  if (pdfFiles.length === 0) {
    console.error("No sample_*.pdf files found in project root.");
    process.exitCode = 1;
    return;
  }

  for (const file of pdfFiles) {
    const filePath = path.join(rootDir, file);
    console.log(`\n${"=".repeat(80)}`);
    console.log(`FILE: ${file}`);
    console.log(`${"=".repeat(80)}`);
    try {
      const result = await extractText(filePath);
      console.log(`Pages: ${result.pages.length}`);
      console.log(`Total chars: ${result.fullText.length}`);
      console.log(`\n--- RAW TEXT ---`);
      console.log(result.fullText);
      console.log(`--- END ---`);
    } catch (err) {
      console.error(`ERROR extracting ${file}: ${err.message}`);
    }
  }
}

main().catch(console.error);
