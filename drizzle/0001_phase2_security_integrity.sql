-- GOD-X Phase 2 Migration: Server-backed Emergency Stop policies and durable Kaggle staging/deduplication
-- Preserves all existing tables and records (additive, idempotent DDL).

CREATE TABLE IF NOT EXISTS "god_security_policies" (
  "scope_key" text PRIMARY KEY NOT NULL,
  "user_id" text,
  "emergency_stop" boolean DEFAULT false NOT NULL,
  "reason" text DEFAULT '' NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "god_security_policies_user_id_idx"
  ON "god_security_policies" ("user_id");

CREATE TABLE IF NOT EXISTS "kaggle_staged_runs" (
  "run_id" text PRIMARY KEY NOT NULL,
  "tenant_scope" text DEFAULT 'global' NOT NULL,
  "status" text DEFAULT 'staged' NOT NULL,
  "experiment_name" text NOT NULL,
  "notebook_slug" text NOT NULL,
  "model_name" text NOT NULL,
  "framework" text NOT NULL,
  "run_status" text NOT NULL,
  "payload_json" text NOT NULL,
  "caller_ip" text NOT NULL,
  "ingested_at" timestamp DEFAULT now() NOT NULL,
  "acknowledged_at" timestamp,
  "acknowledged_by" text
);

CREATE INDEX IF NOT EXISTS "kaggle_staged_runs_status_tenant_idx"
  ON "kaggle_staged_runs" ("status", "tenant_scope");

CREATE INDEX IF NOT EXISTS "kaggle_staged_runs_ingested_at_idx"
  ON "kaggle_staged_runs" ("ingested_at");

CREATE TABLE IF NOT EXISTS "kaggle_audit_events" (
  "id" text PRIMARY KEY NOT NULL,
  "tenant_scope" text DEFAULT 'global' NOT NULL,
  "event" text NOT NULL,
  "run_id" text,
  "status_code" integer NOT NULL,
  "caller_ip" text NOT NULL,
  "detail" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "kaggle_audit_events_tenant_created_idx"
  ON "kaggle_audit_events" ("tenant_scope", "created_at");
