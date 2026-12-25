-- VisionLearn Milestone 1: tenant-scoped source provenance and rights registry.
-- Additive migration. No media is ingested and no model training is started.

CREATE TABLE IF NOT EXISTS "visionlearn_media_sources" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("uid") ON DELETE CASCADE,
  "title" text NOT NULL,
  "source_type" text NOT NULL,
  "source_uri" text,
  "publisher" text,
  "licence" text NOT NULL,
  "rag_allowed" boolean DEFAULT false NOT NULL,
  "training_allowed" boolean DEFAULT false NOT NULL,
  "status" text DEFAULT 'registered' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "visionlearn_media_sources_user_created_idx"
  ON "visionlearn_media_sources" ("user_id", "created_at");

CREATE INDEX IF NOT EXISTS "visionlearn_media_sources_user_status_idx"
  ON "visionlearn_media_sources" ("user_id", "status");
