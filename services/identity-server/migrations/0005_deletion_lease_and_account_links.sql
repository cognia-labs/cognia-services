-- Harden account deletion lifecycle (F6, F12) and add explicit social-account
-- linking intents + uniqueness enforcement (G1, G2).
--
-- 1. Rebuild "account_deletion" to add the non-cancellable 'purging' lease
--    state, per-request token, lease id, retry count, and exponential backoff.
CREATE TABLE "account_deletion_v2" (
  "user_id" TEXT NOT NULL PRIMARY KEY,
  "status" TEXT NOT NULL CHECK ("status" IN ('pending', 'purging', 'cancelled', 'purged')),
  "request_id" TEXT,
  "lease_id" TEXT,
  "requested_at" TEXT NOT NULL,
  "purge_after" TEXT NOT NULL,
  "purging_started_at" TEXT,
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TEXT,
  "last_error" TEXT,
  "cancelled_at" TEXT,
  "purged_at" TEXT
);

INSERT INTO "account_deletion_v2" (
  "user_id",
  "status",
  "requested_at",
  "purge_after",
  "cancelled_at",
  "purged_at"
)
SELECT
  "user_id",
  "status",
  "requested_at",
  "purge_after",
  "cancelled_at",
  "purged_at"
FROM "account_deletion";

DROP TABLE "account_deletion";
ALTER TABLE "account_deletion_v2" RENAME TO "account_deletion";

CREATE INDEX "account_deletion_due_idx"
  ON "account_deletion" ("status", "next_attempt_at", "purge_after");

-- 2. One external social account can belong to at most one Cognia person.
CREATE UNIQUE INDEX IF NOT EXISTS "account_provider_subject_uidx"
  ON "account" ("providerId", "accountId");

-- 3. Short-lived explicit account-linking intents (src/account-links.ts).
CREATE TABLE "account_link_intent" (
  "state_hash" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "provider_id" TEXT NOT NULL,
  "oauth_code_verifier" TEXT NOT NULL,
  "id_token_nonce" TEXT,
  "claim_challenge" TEXT NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('pending', 'linked', 'failed')),
  "error_code" TEXT,
  "expires_at" INTEGER NOT NULL
);

CREATE INDEX "account_link_intent_expires_idx"
  ON "account_link_intent" ("expires_at");
