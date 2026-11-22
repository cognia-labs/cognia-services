/**
 * Purge the identities whose cooling-off period has ended (hourly cron).
 *
 * For each due person, atomically claimed into `status = 'purging'` first:
 *   1. every registered `AccountPurgeHook` runs (see below);
 *   2. their OAuth access tokens, refresh tokens and consents are deleted;
 *   3. Better Auth deletes their sessions, linked accounts and the user row;
 *   4. the deletion request is marked purged against the same lease & request.
 *
 * Claiming into `purging` before step 1 closes the cancel/re-request race (F6):
 * a request cancelled before claim is never claimed, and once claimed it can
 * no longer be cancelled even if a downstream step fails and retries later
 * with exponential backoff (F12).
 */

import { claimDueDeletions, markPurged, recordPurgeFailure } from "./store"

/**
 * Work that must happen before an identity disappears, keyed to data other
 * services hold for that person.
 */
export type AccountPurgeHook = (userId: string) => Promise<void>

/** The sync Worker's purge entrypoint (`SyncAdmin` in services/sync-server), over a service binding. */
export interface SyncAdminBinding {
  purgeSpace(userId: string): Promise<{ spaceId: string }>
}

/**
 * The hooks of this deployment. The encrypted sync space (ADR-0215 phase 2)
 * is deleted through `SYNC_ADMIN` when that binding exists.
 */
export function purgeHooksFor(env: { SYNC_ADMIN?: SyncAdminBinding }): AccountPurgeHook[] {
  const syncAdmin = env.SYNC_ADMIN
  if (!syncAdmin) return []
  return [
    async (userId) => {
      await syncAdmin.purgeSpace(userId)
    },
  ]
}

export interface PurgeDeps {
  db: D1Database
  deleteUser: (userId: string) => Promise<void>
  hooks?: readonly AccountPurgeHook[]
  now?: () => Date
  batchSize?: number
}

export interface PurgeReport {
  purged: string[]
  failed: { userId: string; error: string }[]
}

const OAUTH_TABLES = ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"] as const

export async function purgeDueDeletions(deps: PurgeDeps): Promise<PurgeReport> {
  const now = deps.now?.() ?? new Date()
  const hooks = deps.hooks ?? []
  const report: PurgeReport = { purged: [], failed: [] }
  const claims = await claimDueDeletions(deps.db, now, deps.batchSize ?? 25)
  for (const claim of claims) {
    const { userId } = claim
    try {
      for (const hook of hooks) await hook(userId)
      await deps.db.batch([
        ...OAUTH_TABLES.map((table) =>
          deps.db.prepare(`DELETE FROM "${table}" WHERE "userId" = ?`).bind(userId)
        ),
        deps.db.prepare('DELETE FROM "account_link_intent" WHERE "user_id" = ?').bind(userId),
      ])
      await deps.deleteUser(userId)
      const marked = await markPurged(deps.db, userId, now, claim)
      if (marked) {
        report.purged.push(userId)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await recordPurgeFailure(deps.db, claim, now, message)
      report.failed.push({ userId, error: message })
    }
  }
  return report
}
