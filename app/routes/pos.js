/**
 * app/routes/pos.js
 * ─────────────────
 * HTTP routes for Purchase Orders:
 *   GET  /pos              list visible POs
 *   GET  /pos/new          new manual PO form (Creator)
 *   POST /pos              create manual PO (Creator)
 *   GET  /pos/:id          view/edit/review PO + history
 *   POST /pos/:id          update DRAFT/REJECTED PO (Creator & owner)
 *   PUT  /pos/:id          same as POST /pos/:id for REST callers
 *   POST /pos/:id/submit   submit DRAFT or resubmit REJECTED (Creator & owner)
 *   POST /pos/:id/approve  approve SUBMITTED PO (Approver, not creator)
 *   POST /pos/:id/reject   reject SUBMITTED PO with reason (Approver, not creator)
 */

const express = require("express");
const {
  requireAuth,
  requireCreator,
  requireApprover,
  wantsHtml,
  sendError,
} = require("../permissions");
const { extractPoInput } = require("../po_validators");
const {
  ServiceError,
  listPOsForUser,
  getPOForUser,
  createManualPO,
  updatePO,
  submitPO,
  decidePO,
} = require("../po_service");

const router = express.Router();

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

const FLASH_MESSAGES = {
  created: "Purchase Order saved as DRAFT.",
  saved: "Changes saved.",
  submitted: "Purchase Order submitted for approval.",
  approved: "Purchase Order approved.",
  rejected: "Purchase Order rejected.",
};

function buildDetailContext(data, user, extra = {}) {
  const { po, lineItems, history, validation } = data;
  const isOwner = po.created_by === user.id;
  const canEdit =
    Boolean(user.is_creator) &&
    isOwner &&
    (po.status === "DRAFT" || po.status === "REJECTED");
  const canDecide =
    Boolean(user.is_approver) && !isOwner && po.status === "SUBMITTED";

  return {
    po,
    lineItems,
    history,
    validation,
    errors: validation.errors || {},
    lineErrors: validation.lineErrors || [],
    canEdit,
    canDecide,
    ...extra,
  };
}

/**
 * GET /pos
 * List POs visible to the logged-in user.
 */
router.get(
  "/pos",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await listPOsForUser(req.user);
    if (!wantsHtml(req)) {
      return res.json(data);
    }
    return res.render("pos_list.html", data);
  })
);

/**
 * GET /pos/new
 * Manual PO creation form (Creator only).
 * Must be registered BEFORE /pos/:id.
 */
router.get("/pos/new", requireAuth, requireCreator, (req, res) => {
  return res.render("po_new.html", {
    form: { line_items: [{ sku: "", description: "", quantity: "", unit_price: "", line_total: "" }] },
    errors: {},
    lineErrors: [],
  });
});

/**
 * POST /pos
 * Create a new manual DRAFT PO (Creator only).
 */
router.post(
  "/pos",
  requireAuth,
  requireCreator,
  asyncHandler(async (req, res) => {
    const input = extractPoInput(req.body);
    try {
      const po = await createManualPO(req.user, input);
      if (!wantsHtml(req)) {
        return res.status(201).json({ ok: true, po });
      }
      return res.redirect(303, `/pos/${po.id}?flash=created`);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      if (!wantsHtml(req)) {
        return res.status(err.statusCode).json({
          error: err.message,
          errors: err.validation?.errors || {},
          lineErrors: err.validation?.lineErrors || [],
        });
      }
      if (err.statusCode === 403) {
        return sendError(req, res, 403, err.message);
      }
      return res.status(err.statusCode).render("po_new.html", {
        form: input,
        errors: err.validation?.errors || {},
        lineErrors: err.validation?.lineErrors || [],
        flash_error: err.message,
      });
    }
  })
);

/**
 * GET /pos/:id
 * Show PO details, edit form (if editable), approve/reject controls (if approvable),
 * validation highlights, and append-only action history.
 */
router.get(
  "/pos/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    try {
      const data = await getPOForUser(req.params.id, req.user);
      if (!wantsHtml(req)) {
        return res.json(data);
      }
      const flashKey = String(req.query.flash || "");
      const flash_success = FLASH_MESSAGES[flashKey] || null;
      return res.render(
        "po_detail.html",
        buildDetailContext(data, req.user, { flash_success })
      );
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      return sendError(req, res, err.statusCode, err.message);
    }
  })
);

/**
 * Shared handler for POST /pos/:id and PUT /pos/:id (Edit PO).
 */
async function handleUpdatePo(req, res) {
  const input = extractPoInput(req.body);
  try {
    const po = await updatePO(req.params.id, req.user, input);
    if (!wantsHtml(req)) {
      return res.json({ ok: true, po });
    }
    return res.redirect(303, `/pos/${po.id}?flash=saved`);
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    if (!wantsHtml(req)) {
      return res.status(err.statusCode).json({
        error: err.message,
        errors: err.validation?.errors || {},
        lineErrors: err.validation?.lineErrors || [],
      });
    }
    if (err.statusCode === 400 || err.statusCode === 409) {
      // Try re-rendering the PO edit page with the user's submitted values
      try {
        const data = await getPOForUser(req.params.id, req.user);
        if (data.po.status === "DRAFT" || data.po.status === "REJECTED") {
          const mergedPo = {
            ...data.po,
            po_number: input.po_number,
            po_date: input.po_date,
            po_date_display: input.po_date,
            vendor_name: input.vendor_name,
            document_total_display: input.document_total,
          };
          const mergedValidation =
            err.validation && Array.isArray(err.validation.warnings)
              ? err.validation
              : {
                  ...data.validation,
                  valid: false,
                  errors: err.validation?.errors || {},
                };
          return res.status(err.statusCode).render(
            "po_detail.html",
            buildDetailContext(
              {
                ...data,
                po: mergedPo,
                lineItems: input.line_items,
                validation: mergedValidation,
              },
              req.user,
              {
                errors: mergedValidation.errors || {},
                lineErrors: mergedValidation.lineErrors || [],
                flash_error: err.message,
              }
            )
          );
        }
      } catch {
        // Fall through to generic error page if PO isn't accessible
      }
    }
    return sendError(req, res, err.statusCode, err.message);
  }
}

router.post("/pos/:id", requireAuth, requireCreator, asyncHandler(handleUpdatePo));
router.put("/pos/:id", requireAuth, requireCreator, asyncHandler(handleUpdatePo));

/**
 * POST /pos/:id/submit
 * Submit DRAFT or resubmit REJECTED PO.
 */
router.post(
  "/pos/:id/submit",
  requireAuth,
  requireCreator,
  asyncHandler(async (req, res) => {
    try {
      const result = await submitPO(req.params.id, req.user, req.body.remark);
      if (!wantsHtml(req)) {
        return res.json({ ok: true, ...result });
      }
      return res.redirect(303, `/pos/${req.params.id}?flash=submitted`);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      if (!wantsHtml(req)) {
        return res.status(err.statusCode).json({
          error: err.message,
          errors: err.validation?.errors || {},
          lineErrors: err.validation?.lineErrors || [],
        });
      }
      if (err.statusCode === 400) {
        try {
          const data = await getPOForUser(req.params.id, req.user);
          return res.status(400).render(
            "po_detail.html",
            buildDetailContext(data, req.user, {
              flash_error: err.message,
            })
          );
        } catch {
          // fall through
        }
      }
      return sendError(req, res, err.statusCode, err.message);
    }
  })
);

/**
 * POST /pos/:id/approve
 * Approve SUBMITTED PO (Approver who did not create it).
 */
router.post(
  "/pos/:id/approve",
  requireAuth,
  requireApprover,
  asyncHandler(async (req, res) => {
    try {
      const result = await decidePO(
        req.params.id,
        req.user,
        "APPROVE",
        req.body.remark
      );
      if (!wantsHtml(req)) {
        return res.json({ ok: true, ...result });
      }
      return res.redirect(303, `/pos/${req.params.id}?flash=approved`);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      return sendError(req, res, err.statusCode, err.message);
    }
  })
);

/**
 * POST /pos/:id/reject
 * Reject SUBMITTED PO with mandatory non-empty reason (Approver, not creator).
 */
router.post(
  "/pos/:id/reject",
  requireAuth,
  requireApprover,
  asyncHandler(async (req, res) => {
    try {
      const result = await decidePO(
        req.params.id,
        req.user,
        "REJECT",
        req.body.remark
      );
      if (!wantsHtml(req)) {
        return res.json({ ok: true, ...result });
      }
      return res.redirect(303, `/pos/${req.params.id}?flash=rejected`);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      if (!wantsHtml(req)) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      if (err.statusCode === 400) {
        try {
          const data = await getPOForUser(req.params.id, req.user);
          return res.status(400).render(
            "po_detail.html",
            buildDetailContext(data, req.user, {
              flash_error: err.message,
            })
          );
        } catch {
          // fall through
        }
      }
      return sendError(req, res, err.statusCode, err.message);
    }
  })
);

module.exports = router;
