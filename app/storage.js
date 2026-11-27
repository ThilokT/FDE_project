/**
 * app/storage.js
 * ──────────────
 * Supabase Storage REST helper using axios (no Supabase JS SDK needed).
 *
 * Security & free-tier details:
 *   - Uses a PRIVATE bucket (po-pdfs). Files are never public.
 *   - New sb_secret_... keys are NOT JWTs, so they are sent in the
 *     `apikey` header only (never as Bearer). Legacy `eyJ...` service_role
 *     JWTs get both `apikey` and `Authorization: Bearer ...`.
 *   - Objects are named by PO UUID (`<uuid>.pdf`), never user filenames.
 *   - Original PDFs open via 5-minute (300s) signed URLs issued only after
 *     server-side permission checks pass.
 */

const axios = require("axios");
const config = require("./config");

function storageHeaders() {
  const headers = { apikey: config.SUPABASE_SECRET_KEY };
  if (config.SUPABASE_SECRET_KEY.startsWith("eyJ")) {
    headers.Authorization = `Bearer ${config.SUPABASE_SECRET_KEY}`;
  }
  return headers;
}

/**
 * Checks first 5 bytes for the %PDF- header signature.
 */
function isPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) {
    return false;
  }
  return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

/**
 * Uploads raw PDF bytes to Supabase Storage under `objectPath`.
 * Retries as multipart FormData if Supabase returns 400 on raw upload.
 */
async function uploadPdf(objectPath, buffer) {
  const url = `${config.SUPABASE_URL}/storage/v1/object/${config.SUPABASE_BUCKET}/${objectPath}`;
  try {
    await axios.post(url, buffer, {
      headers: {
        ...storageHeaders(),
        "Content-Type": "application/pdf",
        "x-upsert": "true",
      },
      timeout: 20000,
      maxBodyLength: 6 * 1024 * 1024,
    });
  } catch (err) {
    if (err.response && err.response.status === 400) {
      const form = new FormData();
      form.append(
        "file",
        new Blob([buffer], { type: "application/pdf" }),
        objectPath
      );
      await axios.post(url, form, {
        headers: {
          ...storageHeaders(),
          "x-upsert": "true",
        },
        timeout: 20000,
        maxBodyLength: 6 * 1024 * 1024,
      });
      return;
    }
    throw err;
  }
}

/**
 * Creates a short-lived signed URL (default 5 minutes = 300s) for a PDF.
 */
async function createSignedUrl(objectPath, expiresInSeconds = 300) {
  const url = `${config.SUPABASE_URL}/storage/v1/object/sign/${config.SUPABASE_BUCKET}/${objectPath}`;
  const res = await axios.post(
    url,
    { expiresIn: expiresInSeconds },
    {
      headers: {
        ...storageHeaders(),
        "Content-Type": "application/json",
      },
      timeout: 10000,
    }
  );

  const rel = res.data && res.data.signedURL;
  if (!rel) {
    throw new Error("Supabase Storage did not return signedURL");
  }
  if (rel.startsWith("http://") || rel.startsWith("https://")) {
    return rel;
  }
  if (rel.startsWith("/storage/v1")) {
    return `${config.SUPABASE_URL}${rel}`;
  }
  return `${config.SUPABASE_URL}/storage/v1${rel.startsWith("/") ? "" : "/"}${rel}`;
}

module.exports = {
  isPdfBuffer,
  uploadPdf,
  createSignedUrl,
};
