-- scripts/schema.sql
-- ──────────────────
-- PostgreSQL schema for the PO Approval Tool.
-- Designed to be idempotent (safe to re-run).
--
-- Key invariants enforced by the database itself:
--   1. Money is NUMERIC(14,2), never float.
--   2. po_number is UNIQUE across all non-null POs (normalised trim + UPPER in app).
--      NULL is allowed ONLY while status = 'DRAFT' (for unreadable/manual scans).
--   3. po_history is strictly append-only via a BEFORE UPDATE OR DELETE trigger.
--   4. Rejections require a non-empty remark.
--   5. Row-Level Security (RLS) is enabled with no public policies, blocking
--      Supabase's auto-generated PostgREST API. The app connects as the postgres role.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users & Roles
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  is_creator    BOOLEAN NOT NULL DEFAULT FALSE,
  is_approver   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Purchase Orders
CREATE TABLE IF NOT EXISTS purchase_orders (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  po_number         TEXT UNIQUE,
  po_date           DATE,
  vendor_name       TEXT,
  document_total    NUMERIC(14, 2),
  status            TEXT NOT NULL DEFAULT 'DRAFT'
                    CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED')),
  created_by        INT NOT NULL REFERENCES users(id),
  pdf_path          TEXT,
  extraction_method TEXT NOT NULL DEFAULT 'manual'
                    CHECK (extraction_method IN ('text_layer', 'manual')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Allow NULL po_number only while in DRAFT (e.g. unreadable PDF needing manual fill)
  CONSTRAINT po_number_required_after_draft
    CHECK (status = 'DRAFT' OR (po_number IS NOT NULL AND length(btrim(po_number)) > 0))
);

CREATE INDEX IF NOT EXISTS idx_po_created_by ON purchase_orders(created_by);
CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status);

-- 3. PO Line Items
CREATE TABLE IF NOT EXISTS po_line_items (
  id          BIGSERIAL PRIMARY KEY,
  po_id       UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_order  INT NOT NULL DEFAULT 1,
  sku         TEXT,
  description TEXT NOT NULL,
  quantity    NUMERIC(14, 3) NOT NULL CHECK (quantity > 0),
  unit_price  NUMERIC(14, 2) NOT NULL CHECK (unit_price > 0),
  line_total  NUMERIC(14, 2) NOT NULL CHECK (line_total > 0)
);

CREATE INDEX IF NOT EXISTS idx_po_lines_po_id ON po_line_items(po_id);

-- 4. Append-Only Action History
CREATE TABLE IF NOT EXISTS po_history (
  id          BIGSERIAL PRIMARY KEY,
  po_id       UUID NOT NULL REFERENCES purchase_orders(id),
  actor_id    INT NOT NULL REFERENCES users(id),
  action      TEXT NOT NULL CHECK (action IN ('SUBMIT', 'RESUBMIT', 'APPROVE', 'REJECT')),
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  remark      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Rejections must include a non-empty reason
  CHECK (action <> 'REJECT' OR length(btrim(coalesce(remark, ''))) > 0)
);

CREATE INDEX IF NOT EXISTS idx_po_history_po_id ON po_history(po_id);

-- Prevent UPDATE or DELETE on po_history at the database level
CREATE OR REPLACE FUNCTION po_history_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'po_history is append-only';
END
$$;

DROP TRIGGER IF EXISTS po_history_no_mutation ON po_history;
CREATE TRIGGER po_history_no_mutation
  BEFORE UPDATE OR DELETE ON po_history
  FOR EACH ROW EXECUTE FUNCTION po_history_immutable();

-- Enable RLS on all tables (no permissive policies = locked down from anon/PostgREST)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE po_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE po_history ENABLE ROW LEVEL SECURITY;
