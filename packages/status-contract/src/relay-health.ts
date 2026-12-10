/**
 * Pure classification of a Cognia signaling rendezvous `/healthz` reply.
 */

export interface RelayCapabilities {
  lanes: string[]
  relayDataLane: boolean
  relayBinaryData?: boolean
}

/** The verdicts a health body alone can produce. */
export type RelayHealthState =
  /** A Cognia rendezvous that serves the application data lane. */
  | "ready"
  /** A Cognia rendezvous without a capabilities block or without the data lane. */
  | "legacy"
  /** Something that is not a Cognia rendezvous. */
  | "not-a-relay"

export interface RelayHealthClassification {
  state: RelayHealthState
  backend?: string
  version?: string
  capabilities?: RelayCapabilities
}

/**
 * `wss://host/signaling` becomes `https://host/healthz`. Both backends
 * mount `/healthz` at the root, whatever path the WebSocket is on.
 */
export function relayHealthUrl(signalingUrl: string): string | null {
  let url: URL
  try {
    url = new URL(signalingUrl.trim())
  } catch {
    return null
  }
  if (url.protocol === "wss:" || url.protocol === "https:") url.protocol = "https:"
  else if (url.protocol === "ws:" || url.protocol === "http:") url.protocol = "http:"
  else return null
  if (!url.hostname) return null
  url.pathname = "/healthz"
  url.search = ""
  url.hash = ""
  return url.toString()
}

interface HealthzBody {
  ok?: unknown
  backend?: unknown
  version?: unknown
  capabilities?: {
    lanes?: unknown
    relayDataLane?: unknown
    relayBinaryData?: unknown
  }
}

/** Pure classification of a health body, so the verdict is testable alone. */
export function classifyHealthz(body: unknown): RelayHealthClassification {
  if (!body || typeof body !== "object") return { state: "not-a-relay" }
  const health = body as HealthzBody
  if (health.ok !== true || typeof health.version !== "string") return { state: "not-a-relay" }
  const backend = typeof health.backend === "string" ? health.backend : undefined
  const raw = health.capabilities
  if (!raw || typeof raw !== "object") {
    return { state: "legacy", backend, version: health.version }
  }
  const lanes = Array.isArray(raw.lanes)
    ? raw.lanes.filter((lane): lane is string => typeof lane === "string")
    : []
  const capabilities: RelayCapabilities = {
    lanes,
    relayDataLane: raw.relayDataLane === true || lanes.includes("data"),
    ...(typeof raw.relayBinaryData === "boolean" ? { relayBinaryData: raw.relayBinaryData } : {}),
  }
  return {
    state: capabilities.relayDataLane ? "ready" : "legacy",
    backend,
    version: health.version,
    capabilities,
  }
}

/** Whether this client and the probed relay speak the expected data-lane capability. */
export function relayProtocolMatches(capabilities: RelayCapabilities | undefined): boolean {
  return capabilities?.relayDataLane === true
}
