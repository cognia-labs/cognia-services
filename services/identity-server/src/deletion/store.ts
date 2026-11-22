/**
 * The `account_deletion` table (migrations/0003_account_deletion.sql,
 * migrations/0005_deletion_lease_and_account_links.sql).
 */

export type DeletionStatus = "pending" | "purging" | "cancelled" | "purged"

/** How long a `purging` lease stays exclusive before another cron run may recover it. */
export const PURGE_LEASE_TTL_MS = 15 * 60 * 1000
/** Base retry backoff when a due purge fails; doubles per attempt up to `MAX_PURGE_BACKOFF_MS`. */
export const INITIAL_PURGE_BACKOFF_MS = 5 * 60 * 1000
export const MAX_PURGE_BACKOFF_MS = 6 * 60 * 60 * 1000

export class DeletionConflictError extends Error {
  readonly code: "deletion_in_progress"
  constructor(
    code: "deletion_in_progress",
    message = "account deletion is already in progress and can no longer be changed"
  ) {
    super(message)
    this.name = "DeletionConflictError"
    this.code = code
  }
}

export interface DeletionRecord {
  userId: string
  status: DeletionStatus
  requestId: string | null
  leaseId: string | null
  requestedAt: string
  purgeAfter: string
  purgingStartedAt: string | null
  attemptCount: number
  nextAttemptAt: string | null
  lastError: string | null
  cancelledAt: string | null
  purgedAt: string | null
}

export interface ClaimedDeletion {
  userId: string
  requestId: string | null
  leaseId: string
  attemptCount: number
}

interface Row {
  user_id: string
  status: DeletionStatus
  request_id: string | null
  lease_id: string | null
  requested_at: string
  purge_after: string
  purging_started_at: string | null
  attempt_count: number
  next_attempt_at: string | null
  last_error: string | null
  cancelled_at: string | null
  purged_at: string | null
}

function fromRow(row: Row): DeletionRecord {
  return {
    userId: row.user_id,
    status: row.status,
    requestId: row.request_id,
    leaseId: row.lease_id,
    requestedAt: row.requested_at,
    purgeAfter: row.purge_after,
    purgingStartedAt: row.purging_started_at,
    attemptCount: row.attempt_count ?? 0,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    cancelledAt: row.cancelled_at,
    purgedAt: row.purged_at,
  }
}

export function purgeBackoffMs(attemptCount: number): number {
  const exponent = Math.max(0, Math.min(attemptCount - 1, 10))
  return Math.min(INITIAL_PURGE_BACKOFF_MS * 2 ** exponent, MAX_PURGE_BACKOFF_MS)
}

export async function getDeletion(db: D1Database, userId: string): Promise<DeletionRecord | null> {
  const row = await db
    .prepare('SELECT * FROM "account_deletion" WHERE "user_id" = ?')
    .bind(userId)
    .first<Row>()
  return row ? fromRow(row) : null
}

/**
 * Start the cooling-off period. Idempotent while `pending`: asking again keeps
 * the original `request_id` and `purge_after`. Re-opening a `cancelled` row
 * mints a fresh `request_id` and resets retry state so no stale worker can
 * mistake the new request for an earlier one. Refuses when already `purging`.
 */
export async function requestDeletion(
  db: D1Database,
  userId: string,
  now: Date,
  coolingOffDays: number
): Promise<DeletionRecord> {
  const requestedAt = now.toISOString()
  const purgeAfter = new Date(now.getTime() + coolingOffDays * 24 * 60 * 60 * 1000).toISOString()
  const requestId = crypto.randomUUID()
  await db
    .prepare(
      `INSERT INTO "account_deletion" (
         "user_id", "status", "request_id", "requested_at", "purge_after", "attempt_count"
       )
       VALUES (?1, 'pending', ?2, ?3, ?4, 0)
       ON CONFLICT ("user_id") DO UPDATE SET
         "status" = 'pending',
         "request_id" = excluded."request_id",
         "lease_id" = NULL,
         "requested_at" = excluded."requested_at",
         "purge_after" = excluded."purge_after",
         "purging_started_at" = NULL,
         "attempt_count" = 0,
         "next_attempt_at" = NULL,
         "last_error" = NULL,
         "cancelled_at" = NULL
       WHERE "account_deletion"."status" = 'cancelled'`
    )
    .bind(userId, requestId, requestedAt, purgeAfter)
    .run()
  const current = (await getDeletion(db, userId))!
  if (current.status === "purging") {
    throw new DeletionConflictError("deletion_in_progress")
  }
  return current
}

/**
 * Cancel a pending request. Refuses with `DeletionConflictError` once a due
 * request has entered `purging` (including partial purges awaiting retry), and
 * returns `null` when nothing was `pending`.
 */
export async function cancelDeletion(
  db: D1Database,
  userId: string,
  now: Date
): Promise<DeletionRecord | null> {
  const result = await db
    .prepare(
      `UPDATE "account_deletion"
       SET "status" = 'cancelled',
           "cancelled_at" = ?1,
           "lease_id" = NULL,
           "purging_started_at" = NULL
       WHERE "user_id" = ?2 AND "status" = 'pending'`
    )
    .bind(now.toISOString(), userId)
    .run()
  if (result.meta.changes) return getDeletion(db, userId)
  const existing = await getDeletion(db, userId)
  if (existing?.status === "purging") {
    throw new DeletionConflictError("deletion_in_progress")
  }
  return null
}

/**
 * Atomically claim up to `limit` due deletion rows into `status = 'purging'`.
 *
 * Eligible rows:
 * - `status = 'pending'` whose `purge_after <= now` and (`next_attempt_at` is null or due), or
 * - `status = 'purging'` whose previous lease has either released for backoff
 *   (`purging_started_at IS NULL` and `next_attempt_at <= now`) or expired
 *   (`purging_started_at <= now - PURGE_LEASE_TTL_MS`).
 *
 * Ordering by `COALESCE(next_attempt_at, purge_after)` ensures failing rows in
 * exponential backoff never block newly-due accounts behind them.
 */
export async function claimDueDeletions(
  db: D1Database,
  now: Date,
  limit: number
): Promise<ClaimedDeletion[]> {
  const nowIso = now.toISOString()
  const staleBeforeIso = new Date(now.getTime() - PURGE_LEASE_TTL_MS).toISOString()
  const { results } = await db
    .prepare(
      `SELECT "user_id", "request_id", "attempt_count"
       FROM "account_deletion"
       WHERE (
         "status" = 'pending'
         AND "purge_after" <= ?1
         AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?1)
       ) OR (
         "status" = 'purging'
         AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?1)
         AND ("purging_started_at" IS NULL OR "purging_started_at" <= ?2)
       )
       ORDER BY COALESCE("next_attempt_at", "purge_after"), "purge_after"
       LIMIT ?3`
    )
    .bind(nowIso, staleBeforeIso, limit)
    .all<{ user_id: string; request_id: string | null; attempt_count: number }>()

  const claimed: ClaimedDeletion[] = []
  for (const candidate of results) {
    const leaseId = crypto.randomUUID()
    const update = await db
      .prepare(
        `UPDATE "account_deletion"
         SET "status" = 'purging',
             "lease_id" = ?1,
             "purging_started_at" = ?2
         WHERE "user_id" = ?3
           AND ("request_id" IS ?4 OR "request_id" = ?4)
           AND (
             (
               "status" = 'pending'
               AND "purge_after" <= ?2
               AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?2)
             ) OR (
               "status" = 'purging'
               AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?2)
               AND ("purging_started_at" IS NULL OR "purging_started_at" <= ?5)
             )
           )`
      )
      .bind(leaseId, nowIso, candidate.user_id, candidate.request_id, staleBeforeIso)
      .run()
    if (update.meta.changes === 1) {
      claimed.push({
        userId: candidate.user_id,
        requestId: candidate.request_id,
        leaseId,
        attemptCount: candidate.attempt_count ?? 0,
      })
    }
  }
  return claimed
}

/** Read-only helper listing currently due user ids without claiming them. */
export async function dueDeletions(db: D1Database, now: Date, limit: number): Promise<string[]> {
  const nowIso = now.toISOString()
  const staleBeforeIso = new Date(now.getTime() - PURGE_LEASE_TTL_MS).toISOString()
  const { results } = await db
    .prepare(
      `SELECT "user_id" FROM "account_deletion"
       WHERE (
         "status" = 'pending'
         AND "purge_after" <= ?1
         AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?1)
       ) OR (
         "status" = 'purging'
         AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= ?1)
         AND ("purging_started_at" IS NULL OR "purging_started_at" <= ?2)
       )
       ORDER BY COALESCE("next_attempt_at", "purge_after"), "purge_after"
       LIMIT ?3`
    )
    .bind(nowIso, staleBeforeIso, limit)
    .all<{ user_id: string }>()
  return results.map((row) => row.user_id)
}

/**
 * Record a failed purge attempt on a claimed row: keep `status = 'purging'` so
 * an already-due / partially-purged account can never be cancelled, release the
 * active timestamp, and schedule exponential backoff via `next_attempt_at`.
 */
export async function recordPurgeFailure(
  db: D1Database,
  claim: ClaimedDeletion,
  now: Date,
  errorMessage: string
): Promise<void> {
  const nextAttemptCount = claim.attemptCount + 1
  const nextAttemptAt = new Date(now.getTime() + purgeBackoffMs(nextAttemptCount)).toISOString()
  await db
    .prepare(
      `UPDATE "account_deletion"
       SET "status" = 'purging',
           "lease_id" = NULL,
           "purging_started_at" = NULL,
           "attempt_count" = ?1,
           "next_attempt_at" = ?2,
           "last_error" = ?3
       WHERE "user_id" = ?4
         AND "status" = 'purging'
         AND "lease_id" = ?5`
    )
    .bind(nextAttemptCount, nextAttemptAt, errorMessage.slice(0, 500), claim.userId, claim.leaseId)
    .run()
}

export async function markPurged(
  db: D1Database,
  userId: string,
  now: Date,
  claim?: Pick<ClaimedDeletion, "requestId" | "leaseId">
): Promise<boolean> {
  const result = claim
    ? await db
        .prepare(
          `UPDATE "account_deletion"
           SET "status" = 'purged',
               "purged_at" = ?1,
               "lease_id" = NULL,
               "purging_started_at" = NULL,
               "next_attempt_at" = NULL,
               "last_error" = NULL
           WHERE "user_id" = ?2
             AND "status" = 'purging'
             AND "lease_id" = ?3
             AND ("request_id" IS ?4 OR "request_id" = ?4)`
        )
        .bind(now.toISOString(), userId, claim.leaseId, claim.requestId)
        .run()
    : await db
        .prepare(
          `UPDATE "account_deletion"
           SET "status" = 'purged',
               "purged_at" = ?1,
               "lease_id" = NULL,
               "purging_started_at" = NULL,
               "next_attempt_at" = NULL,
               "last_error" = NULL
           WHERE "user_id" = ?2 AND "status" IN ('pending', 'purging')`
        )
        .bind(now.toISOString(), userId)
        .run()
  return (result.meta.changes ?? 0) > 0
}
