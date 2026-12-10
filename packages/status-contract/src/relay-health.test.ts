import { describe, expect, it } from "vitest"

import { classifyHealthz, relayHealthUrl, relayProtocolMatches } from "./relay-health"

describe("relay-health (pure seam shared with the status service)", () => {
  it("maps signaling WebSocket URLs onto root /healthz", () => {
    expect(relayHealthUrl("wss://signaling.cognia.cn/signaling?rid=x#y")).toBe(
      "https://signaling.cognia.cn/healthz"
    )
    expect(relayHealthUrl("ws://127.0.0.1:7892/signaling")).toBe("http://127.0.0.1:7892/healthz")
    expect(relayHealthUrl("not a url")).toBeNull()
    expect(relayHealthUrl("ftp://example.com/signaling")).toBeNull()
  })

  it("classifies the current Worker body as a ready relay", () => {
    expect(
      classifyHealthz({
        ok: true,
        version: "0.1.0",
        backend: "worker",
        capabilities: { lanes: ["signal", "data"], relayDataLane: true, relayBinaryData: true },
      })
    ).toEqual({
      state: "ready",
      backend: "worker",
      version: "0.1.0",
      capabilities: { lanes: ["signal", "data"], relayDataLane: true, relayBinaryData: true },
    })
  })

  it("classifies missing capabilities or missing data lane as legacy and non-relays as not-a-relay", () => {
    expect(classifyHealthz({ ok: true, version: "0.1.0" })).toMatchObject({ state: "legacy" })
    expect(
      classifyHealthz({
        ok: true,
        version: "0.1.0",
        capabilities: { lanes: ["signal"], relayDataLane: false },
      })
    ).toMatchObject({ state: "legacy" })
    expect(classifyHealthz({ ok: false })).toEqual({ state: "not-a-relay" })
    expect(classifyHealthz("ok")).toEqual({ state: "not-a-relay" })
  })

  it("matches relays exposing the data lane capability", () => {
    expect(relayProtocolMatches({ lanes: ["signal", "data"], relayDataLane: true })).toBe(true)
    expect(relayProtocolMatches({ lanes: ["signal"], relayDataLane: false })).toBe(false)
    expect(relayProtocolMatches(undefined)).toBe(false)
  })
})
