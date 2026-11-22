import { describe, expect, it } from "vitest"

import { testEnv } from "../../test/helpers"
import {
  DeletionConflictError,
  INITIAL_PURGE_BACKOFF_MS,
  PURGE_LEASE_TTL_MS,
  cancelDeletion,
  claimDueDeletions,
  dueDeletions,
  getDeletion,
  markPurged,
  recordPurgeFailure,
  requestDeletion,
} from "./store"

const T0 = new Date("2026-10-05T00:00:00.000Z")
const days = (n: number) => new Date(T0.getTime() + n * 24 * 60 * 60 * 1000)

describe("account deletion store", () => {
  it("starts a cooling-off period and keeps its date and request_id when asked again", async () => {
    const first = await requestDeletion(testEnv.DB, "usr_store_a", T0, 7)
    expect(first).toMatchObject({
      status: "pending",
      requestedAt: T0.toISOString(),
      purgeAfter: days(7).toISOString(),
    })
    expect(first.requestId).toBeTruthy()
    const again = await requestDeletion(testEnv.DB, "usr_store_a", days(3), 7)
    expect(again.purgeAfter).toBe(days(7).toISOString())
    expect(again.requestId).toBe(first.requestId)
  })

  it("cancels a pending request and mints a fresh request_id when reopened", async () => {
    const original = await requestDeletion(testEnv.DB, "usr_store_b", T0, 7)
    expect(await cancelDeletion(testEnv.DB, "usr_store_b", days(1))).toMatchObject({
      status: "cancelled",
    })
    expect(await cancelDeletion(testEnv.DB, "usr_store_b", days(1))).toBeNull()
    const restarted = await requestDeletion(testEnv.DB, "usr_store_b", days(2), 7)
    expect(restarted).toMatchObject({
      status: "pending",
      purgeAfter: days(9).toISOString(),
      cancelledAt: null,
    })
    expect(restarted.requestId).not.toBe(original.requestId)
  })

  it("claims due rows into non-cancellable purging and guards markPurged by lease & request", async () => {
    await requestDeletion(testEnv.DB, "usr_store_c", T0, 1)
    await requestDeletion(testEnv.DB, "usr_store_d", days(-1), 1)
    await requestDeletion(testEnv.DB, "usr_store_e", T0, 30)
    const due = await dueDeletions(testEnv.DB, days(1), 10)
    expect(due.indexOf("usr_store_d")).toBeLessThan(due.indexOf("usr_store_c"))
    expect(due).not.toContain("usr_store_e")

    const claimed = await claimDueDeletions(testEnv.DB, days(1), 10)
    const claimC = claimed.find((c) => c.userId === "usr_store_c")!
    expect(claimC).toBeDefined()

    // Once claimed into `purging`, both cancel and re-request refuse with 409 conflict.
    await expect(cancelDeletion(testEnv.DB, "usr_store_c", days(1))).rejects.toBeInstanceOf(
      DeletionConflictError
    )
    await expect(requestDeletion(testEnv.DB, "usr_store_c", days(1), 7)).rejects.toBeInstanceOf(
      DeletionConflictError
    )

    // A second concurrent worker cannot re-claim an active lease before PURGE_LEASE_TTL_MS.
    const concurrent = await claimDueDeletions(testEnv.DB, days(1), 10)
    expect(concurrent.find((c) => c.userId === "usr_store_c")).toBeUndefined()

    // Stale lease recovery works once PURGE_LEASE_TTL_MS elapses.
    const afterLeaseExpiry = new Date(days(1).getTime() + PURGE_LEASE_TTL_MS + 1_000)
    const reclaimed = await claimDueDeletions(testEnv.DB, afterLeaseExpiry, 10)
    const freshClaimC = reclaimed.find((c) => c.userId === "usr_store_c")!
    expect(freshClaimC).toBeDefined()

    // Old lease can no longer mark the row purged; only the current lease & requestId can.
    expect(await markPurged(testEnv.DB, "usr_store_c", afterLeaseExpiry, claimC)).toBe(false)
    expect(await markPurged(testEnv.DB, "usr_store_c", afterLeaseExpiry, freshClaimC)).toBe(true)

    expect(await getDeletion(testEnv.DB, "usr_store_c")).toMatchObject({
      status: "purged",
      purgedAt: afterLeaseExpiry.toISOString(),
    })
    expect(await requestDeletion(testEnv.DB, "usr_store_c", days(2), 7)).toMatchObject({
      status: "purged",
    })
  })

  it("backs off failing rows so newly due accounts behind them are not starved", async () => {
    const dueAt = days(1)
    for (let i = 0; i < 3; i++) {
      const uid = `usr_fail_slot_${i}`
      await requestDeletion(testEnv.DB, uid, days(-2), 1)
    }
    await requestDeletion(testEnv.DB, "usr_healthy_behind", days(0), 1)

    // Batch size 3 claims the 3 older rows first; assume all 3 fail and back off.
    const firstBatch = await claimDueDeletions(testEnv.DB, dueAt, 3)
    expect(firstBatch.map((c) => c.userId)).toEqual([
      "usr_fail_slot_0",
      "usr_fail_slot_1",
      "usr_fail_slot_2",
    ])
    for (const claim of firstBatch) {
      await recordPurgeFailure(testEnv.DB, claim, dueAt, "upstream timeout")
    }

    // 1 minute later (before the 5-minute backoff expires), the healthy row #4 is claimed!
    const nextTick = new Date(dueAt.getTime() + 60_000)
    const secondBatch = await claimDueDeletions(testEnv.DB, nextTick, 3)
    expect(secondBatch.map((c) => c.userId)).toContain("usr_healthy_behind")

    // Once backoff elapses, the failed rows become eligible again.
    const afterBackoff = new Date(dueAt.getTime() + INITIAL_PURGE_BACKOFF_MS + 1_000)
    const retryBatch = await claimDueDeletions(testEnv.DB, afterBackoff, 10)
    expect(retryBatch.map((c) => c.userId)).toEqual(
      expect.arrayContaining(["usr_fail_slot_0", "usr_fail_slot_1", "usr_fail_slot_2"])
    )
  })
})
