/**
 * The sync API's routes (protocol §5.6). Anything not listed is a 404 before
 * authentication; `:id` matches a `req_` id only.
 */

import { isRequestId } from "@cognia/sync-protocol"

export type RouteName =
  | "health"
  | "space"
  | "genesis"
  | "registry.read"
  | "registry.append"
  | "envelopes.self"
  | "envelopes.recovery"
  | "requests.list"
  | "requests.create"
  | "requests.get"
  | "requests.cancel"
  | "requests.nonce"
  | "requests.reveal"
  | "requests.deny"
  | "ops.push"
  | "ops.pull"
  | "socket.ticket"

interface RouteSpec {
  method: "GET" | "POST" | "DELETE"
  path: string
  name: RouteName
}

export const ROUTES: readonly RouteSpec[] = [
  { method: "GET", path: "/health", name: "health" },
  { method: "GET", path: "/space", name: "space" },
  { method: "POST", path: "/space/genesis", name: "genesis" },
  { method: "GET", path: "/registry", name: "registry.read" },
  { method: "POST", path: "/registry", name: "registry.append" },
  { method: "GET", path: "/envelopes/self", name: "envelopes.self" },
  { method: "GET", path: "/envelopes/recovery", name: "envelopes.recovery" },
  { method: "GET", path: "/enroll/requests", name: "requests.list" },
  { method: "POST", path: "/enroll/requests", name: "requests.create" },
  { method: "GET", path: "/enroll/requests/:id", name: "requests.get" },
  { method: "DELETE", path: "/enroll/requests/:id", name: "requests.cancel" },
  { method: "POST", path: "/enroll/requests/:id/nonce", name: "requests.nonce" },
  { method: "POST", path: "/enroll/requests/:id/reveal", name: "requests.reveal" },
  { method: "POST", path: "/enroll/requests/:id/deny", name: "requests.deny" },
  { method: "POST", path: "/ops", name: "ops.push" },
  { method: "GET", path: "/ops", name: "ops.pull" },
  { method: "POST", path: "/socket/ticket", name: "socket.ticket" },
]

/**
 * The live socket (protocol §6). Not in {@link ROUTES}: a browser cannot put
 * a bearer token on a WebSocket, so it presents a single-use ticket instead,
 * and the space it names checks it.
 */
export const SOCKET_PATH = "/socket"

export interface MatchedRoute {
  name: RouteName
  requestId: string | null
}

export function matchRoute(method: string, pathname: string): MatchedRoute | null {
  const upper = method.toUpperCase()
  const got = pathname.split("/")
  for (const route of ROUTES) {
    if (route.method !== upper) continue
    const want = route.path.split("/")
    if (want.length !== got.length) continue
    let requestId: string | null = null
    const ok = want.every((segment, index) => {
      if (segment !== ":id") return segment === got[index]
      requestId = got[index]!
      return isRequestId(requestId)
    })
    if (ok) return { name: route.name, requestId }
  }
  return null
}

/** Whether `pathname` matches any route regardless of HTTP method (for CORS OPTIONS preflight). */
export function isKnownRoutePath(pathname: string): boolean {
  if (pathname === SOCKET_PATH) return true
  const got = pathname.split("/")
  return ROUTES.some((route) => {
    const want = route.path.split("/")
    if (want.length !== got.length) return false
    return want.every((segment, index) =>
      segment === ":id" ? isRequestId(got[index]!) : segment === got[index]
    )
  })
}

/** Routes that need only the bearer token; every other authenticated route also needs a device proof. */
export const BEARER_ONLY: ReadonlySet<RouteName> = new Set([
  "space",
  "genesis",
  "registry.read",
  "envelopes.recovery",
  "requests.create",
])
