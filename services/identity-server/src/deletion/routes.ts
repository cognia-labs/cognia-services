/**
 * `/api/account/deletion` (ADR-0215 §10, grill Q12).
 *
 *   GET     → the person's deletion state (plus configured `coolingOffDays`)
 *   POST    → start the cooling-off period; body `{ "id_token": "<fresh ID token>" }`
 *   DELETE  → cancel a pending request (409 once `purging` has started)
 *
 * Signing in keeps working during the cooling-off period, so the person can
 * come back and cancel. Cancelling is explicit, never implied by a sign-in.
 */

import type { JSONWebKeySet } from "jose"

import {
  DeletionConflictError,
  cancelDeletion,
  getDeletion,
  requestDeletion,
  type DeletionRecord,
} from "./store"
import { AccountTokenError, bearerToken, verifyAccessToken, verifyFreshIdToken } from "./tokens"

export interface DeletionRouteDeps {
  db: D1Database
  issuer: string
  audience: string
  coolingOffDays: number
  jwks: () => Promise<JSONWebKeySet>
  now?: () => Date
}

export interface DeletionState {
  status: "none" | "pending" | "purging" | "cancelled"
  requestedAt?: string
  purgeAfter?: string
  coolingOffDays: number
}

function stateOf(record: DeletionRecord | null, coolingOffDays: number): DeletionState {
  if (!record || record.status === "purged") return { status: "none", coolingOffDays }
  if (record.status === "cancelled") return { status: "cancelled", coolingOffDays }
  if (record.status === "purging") {
    return {
      status: "purging",
      requestedAt: record.requestedAt,
      purgeAfter: record.purgeAfter,
      coolingOffDays,
    }
  }
  return {
    status: "pending",
    requestedAt: record.requestedAt,
    purgeAfter: record.purgeAfter,
    coolingOffDays,
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } })
}

function oauthError(status: number, error: string, description: string): Response {
  const response = json({ error, error_description: description }, status)
  if (status === 401) response.headers.set("www-authenticate", `Bearer error="${error}"`)
  return response
}

export async function handleDeletionRequest(
  request: Request,
  deps: DeletionRouteDeps
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "POST" && method !== "DELETE") {
    return new Response(null, { status: 405, headers: { allow: "GET, POST, DELETE" } })
  }
  const token = bearerToken(request)
  if (!token) return oauthError(401, "invalid_token", "a bearer access token is required")
  const now = deps.now?.() ?? new Date()
  try {
    const jwks = await deps.jwks()
    const userId = await verifyAccessToken(token, {
      jwks,
      issuer: deps.issuer,
      audience: deps.audience,
    })
    if (method === "GET") {
      return json(stateOf(await getDeletion(deps.db, userId), deps.coolingOffDays))
    }
    if (method === "DELETE") {
      await cancelDeletion(deps.db, userId, now)
      return json(stateOf(await getDeletion(deps.db, userId), deps.coolingOffDays))
    }
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return oauthError(400, "invalid_request", "the body must be JSON")
    }
    const idToken = (body as { id_token?: unknown } | null)?.id_token
    if (typeof idToken !== "string" || !idToken) {
      return oauthError(400, "invalid_request", "id_token is required")
    }
    await verifyFreshIdToken(
      idToken,
      userId,
      { jwks, issuer: deps.issuer },
      Math.floor(now.getTime() / 1000)
    )
    const expected = (body as { expectedCoolingOffDays?: unknown }).expectedCoolingOffDays
    if (expected !== undefined && expected !== deps.coolingOffDays) {
      return oauthError(
        409,
        "period_changed",
        "Review the new cooling-off period before confirming"
      )
    }
    return json(
      stateOf(await requestDeletion(deps.db, userId, now, deps.coolingOffDays), deps.coolingOffDays)
    )
  } catch (error) {
    if (error instanceof DeletionConflictError) {
      return oauthError(409, error.code, error.message)
    }
    if (error instanceof AccountTokenError) {
      return error.status === 401
        ? oauthError(401, "invalid_token", error.message)
        : oauthError(403, "insufficient_user_authentication", error.message)
    }
    throw error
  }
}
