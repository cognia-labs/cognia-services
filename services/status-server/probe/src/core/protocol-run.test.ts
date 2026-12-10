import { beforeEach, describe, expect, it } from "vitest"

import {
  acquireProbeRoom,
  PROBE_ROOM_CACHE_TTL_MS,
  resetCachedProbeRooms,
} from "./protocol-run"

describe("acquireProbeRoom", () => {
  beforeEach(() => {
    resetCachedProbeRooms()
  })

  it("reuses the same synthetic room per (signalingUrl, origin) within the TTL window", async () => {
    const t0 = 1_700_000_000_000
    const first = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, { nowMs: t0 })
    const second = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, {
      nowMs: t0 + 60_000,
    })
    const webProfile = await acquireProbeRoom(
      "wss://signaling.cognia.cn/signaling",
      "https://cognia.cn",
      { nowMs: t0 + 60_000 }
    )
    expect(second.descriptor.roomId).toBe(first.descriptor.roomId)
    expect(webProfile.descriptor.roomId).not.toBe(first.descriptor.roomId)
  })

  it("rotates the synthetic room once within the refresh margin before expiry", async () => {
    const t0 = 1_700_000_000_000
    const first = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, { nowMs: t0 })
    const rotated = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, {
      nowMs: t0 + PROBE_ROOM_CACHE_TTL_MS - 60_000,
    })
    expect(rotated.descriptor.roomId).not.toBe(first.descriptor.roomId)
  })

  it("creates a fresh throwaway room when reuse is disabled", async () => {
    const t0 = 1_700_000_000_000
    const first = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, {
      nowMs: t0,
      reuse: false,
    })
    const second = await acquireProbeRoom("wss://signaling.cognia.cn/signaling", null, {
      nowMs: t0 + 1_000,
      reuse: false,
    })
    expect(second.descriptor.roomId).not.toBe(first.descriptor.roomId)
  })
})
