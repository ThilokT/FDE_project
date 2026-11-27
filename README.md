# PEP Brands — Purchase Order (PO) Approval Tool

**Name:** `<YOUR FULL NAME>`  
**Admission Number:** `<YOUR ADMISSION NUMBER>`  
**GitHub Repository:** `https://github.com/ThilokT/FDE_project` *(rename to `<AdmissionNumber>_mCaffeine_FDE` before submission)*  
**Live URL:** `<YOUR_RENDER_URL>` (e.g., `https://pep-po-approval.onrender.com`)  

---

## 1. Test Logins & Roles

All 4 accounts are seeded idempotently via `npm run db:seed` using `bcryptjs` password hashes:

| Username | Password | Roles | Purpose |
| :--- | :--- | :--- | :--- |
| `creator1` | `Pass123!` | Creator | Uploads/creates POs, edits own `DRAFT`/`REJECTED` POs, submits |
| `creator2` | `Pass123!` | Creator | Verifies creators cannot view or edit each other's POs (`404`) |
| `approver1` | `Pass123!` | Approver | Sees all non-`DRAFT` POs; approves or rejects with mandatory reason |
| `lead1` | `Pass123!` | Creator + Approver | Verifies self-approval is blocked on the server (`403`) |

---

## 2. Implemented Scope (Core A, Core B & Part 1)

* **Core A (Complete):** Session login/logout (`cookie-session`, `bcryptjs`), server-enforced role and ownership checks, state machine (`DRAFT` $\rightarrow$ `SUBMITTED` $\rightarrow$ `APPROVED` / `REJECTED` $\rightarrow$ `SUBMITTED`), atomic conditional `UPDATE ... WHERE status='SUBMITTED'` race guard, and append-only `po_history` protected by a PostgreSQL `BEFORE UPDATE OR DELETE` trigger.
* **Core B (Complete):** Deployed on Render free web service, Supabase PostgreSQL via Session Pooler (IPv4 port `5432`) with RLS enabled on all tables, private Supabase Storage bucket (`po-pdfs`) accessed via 5-minute signed URLs, `/health` DB probe (`200` / `503`), global error handler with `request_id`, and env-only secrets.
* **Part 1 — Digital PDF Reading (Levels 1 & 2 Complete):**
  * **Level 1 (`app/pdf_parser.js`):** Magic-byte (`%PDF-`) and $\le 5\text{ MB}$ enforcement, `pdfjs-dist` text extraction, readability gate, header parsing (`PO Number` / `P.O. #` / `Order No.`, `DD-MM-YYYY` / `DD.MM.YYYY` / `15 Nov 2026` dates, vendor, total), and review form.
  * **Level 2 (`app/pdf_parser.js`):** Line item extraction (`SKU`, `Description` including wrapped continuation lines, `Qty`, `Unit Price`, `Line Total`) and single-source-of-truth server validation (`validatePO()` in `app/po_validators.js`).
  * **Sample PDFs Verified:**
    * `sample_1_digital.pdf` — Clean digital extraction (`PO-2026-001`, 5 items incl. wrapped `MC-027`).
    * `sample_2_mismatch.pdf` — Flags `₹1,24,500.00` line sum vs `₹1,42,500.00` printed total and blocks submission.
    * `sample_3_resent.pdf` — Caught by DB `UNIQUE(po_number)` constraint; returns `409` `"PO number already exists."` without revealing owner or contents.
    * `sample_4_garbled.pdf` — Rejected by readability gate; creates empty `DRAFT` (`extraction_method='manual'`) with PDF attached and clear manual-entry banner.

---

## 3. Architecture & Upload Request Journey

### System Architecture

```mermaid
flowchart LR
  U["Browser / curl"] --> E["Express App (Render)"]
  E --> Auth["cookie-session + permissions.js"]
  E --> Parser["pdfjs-dist Parser + validatePO()"]
  E --> DB["Supabase Postgres (Session Pooler :5432)"]
  E --> S3["Supabase Storage (Private Bucket: po-pdfs)"]
```

### Upload Request Journey (`POST /pos/upload`)

```mermaid
sequenceDiagram
  actor Creator
  participant Browser
  participant Express as Express (app/routes/pos.js)
  participant Parser as pdfjs-dist (app/pdf_parser.js)
  participant DB as Supabase Postgres
  participant Storage as Supabase Storage (po-pdfs)

  Creator->>Browser: Select PDF & click "Upload PDF"
  Browser->>Express: POST /pos/upload (multipart/form-data, session cookie)
  Express->>Express: requireAuth (401) -> requireCreator (403)
  Express->>Express: Multer <= 5 MB & magic bytes "%PDF-" (400 if invalid)
  Express->>Parser: parsePdf(buffer)
  Parser-->>Express: readable? text_layer + fields : manual + empty fields
  Express->>DB: BEGIN -> INSERT purchase_orders + po_line_items (DRAFT)
  alt Duplicate po_number (23505)
    DB-->>Express: Unique violation
    Express->>DB: ROLLBACK
    Express-->>Browser: 409 "PO number already exists." (no storage write)
  else Unique OK
    Express->>Storage: POST /storage/v1/object/po-pdfs/<po-uuid>.pdf
    alt Storage fails
      Storage-->>Express: HTTP error / timeout
      Express->>DB: ROLLBACK
      Express-->>Browser: 500 friendly page + request_id (logged to stdout)
    else Upload OK
      Express->>DB: COMMIT
      Express-->>Browser: 303 Redirect -> /pos/<po-uuid> (Review & Edit form)
    end
  end
```

---

## 4. Permissions, Status Codes & Where Each Check Lives

Every endpoint evaluates authorization on the server in strict order:  
**`401` (unauthenticated) $\rightarrow$ `403` (role) $\rightarrow$ `404` (missing/not visible) $\rightarrow$ `403` (own PO) $\rightarrow$ `409` (wrong status / duplicate) $\rightarrow$ `400` (bad input)**.

| Decision | Status | Why | Where in Code |
| :--- | :---: | :--- | :--- |
| Unauthenticated API / `curl` request | `401` | API clients do not send `Accept: text/html` and must get `401` | `requireAuth` in `app/permissions.js` |
| Unauthenticated browser `GET` | `302` | Browser navigation (`Accept: text/html`) redirects cleanly to `/login` | `requireAuth` in `app/permissions.js` |
| Wrong role (`creator1` approves; `approver1` edits) | `403` | Authenticated user lacks required role flag (`is_creator` / `is_approver`) | `requireCreator`, `requireApprover` in `app/permissions.js` |
| Missing PO, another creator's PO, or `DRAFT` viewed by Approver | `404` | Chosen `404` over `403` to hide existence of other users' POs | `getPOForUser`, `updatePO`, `submitPO`, `decidePO` in `app/po_service.js` |
| `lead1` approving/rejecting their own PO | `403` | User is an Approver and can see the PO, but self-approval is forbidden | `decidePO` (`created_by === user.id` & `WHERE created_by <> $3`) in `app/po_service.js` |
| Edit locked PO, double-approve, or duplicate `po_number` | `409` | Request conflicts with current state or DB `UNIQUE` constraint | `updatePO`, `submitPO`, `decidePO`, `23505` catch in `app/po_service.js` |
| Empty rejection reason, invalid math/money/date, >5 MB / non-PDF | `400` | Client input failed server validation (`validatePO`) | `validatePO` in `app/po_validators.js`, `decidePO`, `parseMultipartPdf` in `app/routes/pos.js` |

**Concurrency / Race Guard:** Approval uses a single atomic SQL update (`UPDATE purchase_orders SET status = $1 ... WHERE id = $2 AND status = 'SUBMITTED' AND created_by <> $3 RETURNING id`). Under simultaneous requests, PostgreSQL row locking guarantees exactly one `200` and one `409`.

**Database Immutability & RLS:** `po_history` has a `BEFORE UPDATE OR DELETE` trigger (`po_history_immutable()` in `scripts/schema.sql`) raising an exception on any mutation. Row-Level Security (RLS) is enabled on all 4 tables with no public policies so Supabase's auto-generated PostgREST API is blocked.

---

## 5. Readable vs. Unreadable PDFs & Adding OCR

### How Readable vs. Garbled/Scanned PDFs Are Distinguished
In `app/pdf_parser.js`, `extractTextFromBuffer()` reads the PDF text stream using `pdfjs-dist/legacy/build/pdf.js`. Then `textIsUsable(text)` enforces four gates:
1. **Minimum length:** at least `80` non-whitespace characters (rejects blank/image-only scans).
2. **Character sanity ratio:** at least `90%` of characters must be standard ASCII alphanumeric, whitespace, or common PO punctuation (`₹.,:/-#()&%`). `sample_4_garbled.pdf` contains glyphs like `×¸÷ ¿«°×¦¶`, scoring well under `90%`.
3. **Word count:** at least `15` alphabetic words of 2+ letters.
4. **Domain anchor words:** at least `3` PO keywords (`purchase order`, `po`, `date`, `vendor`, `supplier`, `total`, `qty`, `quantity`, `price`, `amount`, `sku`, `description`).

If any gate fails, the parser returns `{ readable: false, extraction_method: 'manual' }` with `null` fields and displays the *"Can't be read automatically"* banner.

### How I Would Add OCR (Out of Scope Here)
If `textIsUsable(fullText)` returns `false`, I would:
1. Render each PDF page to a PNG image buffer (e.g., via `pdfjs-dist` + `canvas` or `pdftoppm`).
2. Run an OCR engine (such as `tesseract.js` / Tesseract CLI or a cloud Vision API, checking vendor-data privacy policies first) on the page images to recover text lines.
3. Pass the OCR text into the exact same `parseHeader()`, `parseLineItems()`, and `validatePO()` pipeline—so typical OCR errors (`0`/`O`, `1`/`l`, dropped decimals, misread `₹`) are caught automatically by the $\text{Qty} \times \text{Price}$ and $\sum \text{Lines} = \text{PO Total}$ math checks before submission.

---

## 6. Key Decisions, Libraries & Limitations

* **Stack & Libraries:** Node.js 20, `express`, `nunjucks` (server-rendered HTML, minimal CSS), `pg` (raw SQL via Supabase IPv4 Session Pooler on port 5432), `bcryptjs`, `cookie-session`, `decimal.js` (exact decimal money math—no JS floats), `pdfjs-dist` (`3.11.174`), `axios` (Supabase Storage REST API), `multer` (in-memory upload buffer), `jest` + `supertest`. Built from scratch without a starter template.
* **Money & Dates:** Stored as `NUMERIC(14,2)` and `DATE` (`YYYY-MM-DD`) in PostgreSQL; `pg` OID `1082` is configured to return raw ISO strings to prevent timezone shift bugs, and the UI displays `DD-MM-YYYY`.

### Known Limitations & Next Steps
1. **Scanned PDFs / Varied Templates:** Scanned PDFs require manual entry, and digital PDFs with completely different table layouts (e.g., an extra `Sr.` column or multi-line wrapped vendor addresses) would need layout-coordinate column clustering or OCR fallback.
2. **Multi-Page Line Tables:** Current parser handles multi-page text extraction, though repeated table headers on page 2+ would benefit from explicit header-row skipping.
3. **Cold Starts on Free Tier:** Render free tier sleeps after 15 minutes of inactivity (~30–60s first-request wake-up); mitigated during evaluation with an external `/health` cron ping (`cron-job.org`) every 10 minutes.
4. **Next Steps:** Add Tesseract OCR fallback for scans, optional CSRF tokens for browser forms, and pagination/filtering on `/pos` as volume grows.

---

## 7. Running Locally & Testing

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.example .env   # fill DATABASE_URL, SUPABASE_URL, SUPABASE_SECRET_KEY, SESSION_SECRET

# 3. Initialize schema & seed the 4 test users
npm run db:init
npm run db:seed

# 4. Start the server (http://localhost:3000)
npm start

# 5. Run automated Jest + Supertest suite (24 tests using an isolated temp PG schema)
npm test

# 6. Run live HTTP smoke verification against a running server
npm run smoke -- http://localhost:3000 Pass123!
```
