CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE "rag_collections" (
    store_name VARCHAR(63) PRIMARY KEY,
    collection_name TEXT NOT NULL,
    scope VARCHAR(16) NOT NULL,
    user_id TEXT,
    session_id TEXT,
    role_id TEXT,
    attributes_json TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
CREATE TABLE "rag_documents" (
  "collection" VARCHAR(63) NOT NULL,
  "id" VARCHAR(255) NOT NULL,
  "text" TEXT,
  "vector" vector(1536),
  "metadata" JSONB,
  "created_at" TIMESTAMPTZ DEFAULT NOW(),
  "fragment_ordinal" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("collection", "id", "fragment_ordinal")
);
CREATE INDEX IF NOT EXISTS "rag_created_at_1d5aeff9448c4c94_asc" ON "rag_documents" ("collection", (CASE WHEN jsonb_typeof("metadata"->'createdAt') = 'string' THEN "metadata"->>'createdAt' END) COLLATE "C" ASC NULLS LAST, "id" COLLATE "C" ASC) WHERE "fragment_ordinal" = 0;
CREATE INDEX IF NOT EXISTS "rag_created_at_1d5aeff9448c4c94_desc" ON "rag_documents" ("collection", (CASE WHEN jsonb_typeof("metadata"->'createdAt') = 'string' THEN "metadata"->>'createdAt' END) COLLATE "C" DESC NULLS LAST, "id" COLLATE "C" DESC) WHERE "fragment_ordinal" = 0;
