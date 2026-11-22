import { describe, expect, it, vi } from "vitest"

import { call, signInAndGetTokens, SYNC_AUDIENCE, testEnv } from "../../test/helpers"
import { runScheduled } from "../index"
import { purgeDueDeletions, purgeHooksFor } from "./purge"
import {
  DeletionConflictError,
  INITIAL_PURGE_BACKOFF_MS,
  cancelDeletion,
  getDeletion,
  markPurged,
  requestDeletion,
} from "./store"

async function rowCount(table: string, userId: string): Promise<number> {
  const column = table === "user" ? "id" : "userId"
  const row = await testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" = ?`)
    .bind(userId)
    .first<{ n: number }>()
  return row!.n
}

describe("purgeDueDeletions", () => {
  it("has no purge hooks where no sync Worker is bound", () => {
    expect(purgeHooksFor({})).toEqual([])
  })

  it("deletes the sync space through SYNC_ADMIN when it is bound", async () => {
    const purgeSpace = vi.fn(async (userId: string) => ({ spaceId: `space-of-${userId}` }))
    const hooks = purgeHooksFor({ SYNC_ADMIN: { purgeSpace } })
    expect(hooks).toHaveLength(1)
    await hooks[0]!("usr_abc")
    expect(purgeSpace).toHaveBeenCalledWith("usr_abc")
    const failing = purgeHooksFor({
      SYNC_ADMIN: { purgeSpace: async () => Promise.reject(new Error("down")) },
    })
    await expect(failing[0]!("usr_abc")).rejects.toThrow("down")
  })

  it("runs hooks, then removes tokens, consents, sessions, accounts and the user", async () => {
    const { userId, tokens } = await signInAndGetTokens()
    const now = new Date()
    await requestDeletion(testEnv.DB, userId, new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000), 7)
    expect(await rowCount("oauthRefreshToken", userId)).toBeGreaterThan(0)

    const order: string[] = []
    const report = await purgeDueDeletions({
      db: testEnv.DB,
      deleteUser: async (id) => {
        order.push(`deleteUser:${id}`)
        await testEnv.DB.prepare('DELETE FROM "user" WHERE "id" = ?').bind(id).run()
      },
      hooks: [async (id) => void order.push(`hook:${id}`)],
      now: () => now,
    })
    expect(report).toEqual({ purged: [userId], failed: [] })
    expect(order).toEqual([`hook:${userId}`, `deleteUser:${userId}`])
    for (const table of [
      "oauthAccessToken",
      "oauthRefreshToken",
      "oauthConsent",
      "session",
      "account",
      "user",
    ]) {
      expect(await rowCount(table, userId), table).toBe(0)
    }
    expect(await getDeletion(testEnv.DB, userId)).toMatchObject({ status: "purged" })

    // The refresh token is dead.
    const refresh = await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "cognia-app",
        refresh_token: tokens.refresh_token!,
        resource: SYNC_AUDIENCE,
      }),
    })
    expect(refresh.ok).toBe(false)
  })

  it("keeps a failed due purge in non-cancellable purging with backoff and finishes on retry", async () => {
    const { userId } = await signInAndGetTokens()
    const now = new Date()
    await requestDeletion(testEnv.DB, userId, new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000), 7)

    let syncPurged = false
    const firstRun = await purgeDueDeletions({
      db: testEnv.DB,
      deleteUser: async () => {
        throw new Error("d1 transient write failure")
      },
      hooks: [
        async () => {
          syncPurged = true
        },
      ],
      now: () => now,
    })
    expect(syncPurged).toBe(true)
    expect(firstRun.failed).toEqual([{ userId, error: "d1 transient write failure" }])
    const afterFailure = await getDeletion(testEnv.DB, userId)
    expect(afterFailure).toMatchObject({
      status: "purging",
      attemptCount: 1,
      lastError: "d1 transient write failure",
    })
    expect(await rowCount("user", userId)).toBe(1)

    // Partial purge cannot be cancelled!
    await expect(cancelDeletion(testEnv.DB, userId, now)).rejects.toBeInstanceOf(
      DeletionConflictError
    )

    // Retrying after backoff completes the purge.
    const retryAt = new Date(now.getTime() + INITIAL_PURGE_BACKOFF_MS + 1_000)
    const secondRun = await purgeDueDeletions({
      db: testEnv.DB,
      deleteUser: async (id) => {
        await testEnv.DB.prepare('DELETE FROM "user" WHERE "id" = ?').bind(id).run()
      },
      now: () => retryAt,
    })
    expect(secondRun.purged).toContain(userId)
    expect(await getDeletion(testEnv.DB, userId)).toMatchObject({ status: "purged" })
  })

  it("refuses DELETE /api/account/deletion while purge is mid-flight (F6 race)", async () => {
    const { userId, tokens } = await signInAndGetTokens()
    const now = new Date()
    await requestDeletion(testEnv.DB, userId, new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000), 7)

    let cancelStatusDuringPurge = 0
    const report = await purgeDueDeletions({
      db: testEnv.DB,
      hooks: [
        async () => {
          const response = await call("/api/account/deletion", {
            method: "DELETE",
            headers: { authorization: `Bearer ${tokens.access_token}` },
          })
          cancelStatusDuringPurge = response.status
        },
      ],
      deleteUser: async (id) => {
        await testEnv.DB.prepare('DELETE FROM "user" WHERE "id" = ?').bind(id).run()
      },
      now: () => now,
    })

    expect(cancelStatusDuringPurge).toBe(409)
    expect(report.purged).toContain(userId)
    expect(await getDeletion(testEnv.DB, userId)).toMatchObject({ status: "purged" })
  })

  it("never lets a cancelled-and-reopened request with a future cooling-off date be purged early (F6 re-request race)", async () => {
    const { userId } = await signInAndGetTokens()
    const now = new Date()
    const oldRequest = await requestDeletion(
      testEnv.DB,
      userId,
      new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000),
      7
    )
    // User cancels before cron runs, then submits a new deletion request with a fresh 7-day window.
    await cancelDeletion(testEnv.DB, userId, now)
    const reopened = await requestDeletion(testEnv.DB, userId, now, 7)
    expect(reopened.requestId).not.toBe(oldRequest.requestId)

    // Cron runs now: must not touch the reopened request.
    const report = await purgeDueDeletions({
      db: testEnv.DB,
      deleteUser: vi.fn(),
      now: () => now,
    })
    expect(report.purged).not.toContain(userId)

    // Even a stale worker holding the old requestId + fake leaseId cannot mark the reopened row purged.
    expect(
      await markPurged(testEnv.DB, userId, now, {
        requestId: oldRequest.requestId,
        leaseId: "stale-lease",
      })
    ).toBe(false)
    expect(await getDeletion(testEnv.DB, userId)).toMatchObject({
      status: "pending",
      requestId: reopened.requestId,
    })
    expect(await rowCount("user", userId)).toBe(1)
  })

  it("does not touch a request still inside its cooling-off period", async () => {
    const { userId } = await signInAndGetTokens()
    await requestDeletion(testEnv.DB, userId, new Date(), 7)
    const report = await purgeDueDeletions({ db: testEnv.DB, deleteUser: vi.fn() })
    expect(report.purged).not.toContain(userId)
  })
})

describe("the scheduled handler", () => {
  it("purges due accounts with Better Auth's own deletion", async () => {
    const { userId } = await signInAndGetTokens()
    await requestDeletion(testEnv.DB, userId, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), 7)
    const report = await runScheduled(testEnv)
    expect(report.purged).toContain(userId)
    expect(await rowCount("user", userId)).toBe(0)
    expect(await rowCount("session", userId)).toBe(0)
  })

  it("still purges due accounts when ephemeral table cleanup fails (F12)", async () => {
    const { userId } = await signInAndGetTokens()
    await requestDeletion(testEnv.DB, userId, new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), 7)

    const originalPrepare = testEnv.DB.prepare.bind(testEnv.DB)
    const spy = vi.spyOn(testEnv.DB, "prepare").mockImplementation((query: string) => {
      if (query.includes('"app_return"')) {
        return {
          bind: () => ({
            run: async () => {
              throw new Error("app_return cleanup failed")
            },
          }),
        } as unknown as D1PreparedStatement
      }
      return originalPrepare(query)
    })
    try {
      const report = await runScheduled(testEnv)
      expect(report.purged).toContain(userId)
      expect(await rowCount("user", userId)).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })
})
