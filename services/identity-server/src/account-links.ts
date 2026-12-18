/**
 * Explicit backup sign-in management for the official Cognia account (G1, G2).
 *
 *   GET    /api/account/identities             list linked social sign-ins + enabled providers
 *   DELETE /api/account/identities             unlink one provider (requires fresh ID token; refuses last method)
 *   POST   /api/account/identities/link        start linking a secondary provider (requires fresh ID token + PKCE claim challenge)
 *   POST   /api/account/identities/link/claim  poll/claim the finished link result with the PKCE claim verifier
 *
 * Callbacks reuse the existing `/api/auth/callback/:provider` redirect URI
 * registered at Feishu, GitHub, Google and Apple, distinguished by `state`
 * prefixed with `lnk_`. Unauthenticated `/sign-in/social` rules (`trustedProviders: []`,
 * `allowDifferentEmails: false`) remain untouched, and linking refuses any
 * social subject already owned by another `usr_`.
 */

import type { JSONWebKeySet } from "jose"

import type { Auth } from "./auth"
import { AUTH_BASE_PATH, enabledProviders, type IdentityConfig, type ProviderId } from "./config"
import {
  AccountTokenError,
  bearerToken,
  verifyAccessToken,
  verifyFreshIdToken,
} from "./deletion/tokens"
import { identitiesFromAccounts, type PublishedIdentity } from "./identities-claim"
import { linkCompletePage, type LinkErrorCode } from "./account-links-page"

export const ACCOUNT_IDENTITIES_PATH = "/api/account/identities"
export const ACCOUNT_IDENTITIES_LINK_PATH = "/api/account/identities/link"
export const ACCOUNT_IDENTITIES_LINK_CLAIM_PATH = "/api/account/identities/link/claim"

const LINK_STATE_PREFIX = "lnk_"
const PENDING_LINK_TTL_MS = 10 * 60_000
const COMPLETED_LINK_TTL_MS = 3 * 60_000
const SOCIAL_PROVIDER_IDS = ["feishu", "github", "google", "apple"] as const
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/

export interface LinkedProviderRecord {
  providerId: ProviderId
  /** Published external form (`lark` for Feishu, provider id otherwise). */
  identity: PublishedIdentity
  createdAt: string | null
}

export interface AccountIdentitiesResponse {
  identities: LinkedProviderRecord[]
  availableProviders: ProviderId[]
  canUnlink: boolean
}

export interface AccountLinkDeps {
  db: D1Database
  config: IdentityConfig
  auth: Auth
  jwks: () => Promise<JSONWebKeySet>
  now?: () => Date
}

interface StoredAccountRow {
  id: string
  providerId: string
  accountId: string
  userId: string
  hasPasskey?: number
  createdAt: string | number | Date | null
}

interface LinkIntentRow {
  state_hash: string
  user_id: string
  provider_id: string
  oauth_code_verifier: string
  id_token_nonce: string | null
  claim_challenge: string
  status: "pending" | "linked" | "failed"
  error_code: string | null
  expires_at: number
}

interface RuntimeSocialProvider {
  id: string
  createAuthorizationURL(data: {
    state: string
    codeVerifier: string
    idTokenNonce?: string
    redirectURI: string
  }): Promise<URL> | URL
  validateAuthorizationCode(data: {
    code: string
    codeVerifier?: string
    deviceId?: string
    redirectURI: string
  }): Promise<Record<string, unknown> | null>
  getUserInfo(
    tokens: Record<string, unknown>
  ): Promise<{ user?: Record<string, unknown>; data?: unknown } | null>
  accountSubject(input: {
    tokens: Record<string, unknown>
    profile: unknown
  }): Promise<string | number> | string | number
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
}

function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)))
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return base64Url(new Uint8Array(digest))
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  })
}

function oauthError(status: number, error: string, description: string): Response {
  const response = json({ error, error_description: description }, status)
  if (status === 401) response.headers.set("www-authenticate", `Bearer error="${error}"`)
  return response
}

function isSocialProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (SOCIAL_PROVIDER_IDS as readonly string[]).includes(value)
}

function normalizeCreatedAt(raw: StoredAccountRow["createdAt"]): string | null {
  if (!raw) return null
  if (raw instanceof Date) return raw.toISOString()
  if (typeof raw === "number") return new Date(raw).toISOString()
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw
}

async function listUserSocialRows(db: D1Database, userId: string): Promise<StoredAccountRow[]> {
  const { results } = await db
    .prepare(
      `SELECT "id", "providerId", "accountId", "userId", "createdAt",
              EXISTS (SELECT 1 FROM passkey WHERE userId=?1) AS hasPasskey
       FROM "account"
       WHERE "userId" = ?1
         AND "providerId" IN ('feishu', 'github', 'google', 'apple')
       ORDER BY "createdAt" ASC, "id" ASC`
    )
    .bind(userId)
    .all<StoredAccountRow>()
  return results
}

function toIdentitiesResponse(
  rows: readonly StoredAccountRow[],
  config: Pick<IdentityConfig, "providers">
): AccountIdentitiesResponse {
  const identities: LinkedProviderRecord[] = []
  for (const row of rows) {
    if (!isSocialProviderId(row.providerId)) continue
    const [published] = identitiesFromAccounts([row])
    if (!published) continue
    identities.push({
      providerId: row.providerId,
      identity: published,
      createdAt: normalizeCreatedAt(row.createdAt),
    })
  }
  return {
    identities,
    availableProviders: enabledProviders(config),
    canUnlink: identities.length > 1 || !!rows[0]?.hasPasskey,
  }
}

async function authenticateAccountCaller(
  request: Request,
  deps: AccountLinkDeps
): Promise<{ userId: string; jwks: JSONWebKeySet }> {
  const token = bearerToken(request)
  if (!token) throw new AccountTokenError(401, "a bearer access token is required")
  const jwks = await deps.jwks()
  const userId = await verifyAccessToken(token, {
    jwks,
    issuer: deps.config.issuer,
    audience: deps.config.syncAudience,
  })
  return { userId, jwks }
}

async function assertAccountActive(db: D1Database, userId: string): Promise<Response | null> {
  const user = await db
    .prepare('SELECT "id" FROM "user" WHERE "id" = ?1')
    .bind(userId)
    .first<{ id: string }>()
  if (!user) return oauthError(401, "invalid_token", "account no longer exists")
  const deletion = await db
    .prepare('SELECT "status" FROM "account_deletion" WHERE "user_id" = ?1')
    .bind(userId)
    .first<{ status: string }>()
  if (deletion?.status === "purging" || deletion?.status === "purged") {
    return oauthError(409, "deletion_in_progress", "account deletion is already in progress")
  }
  return null
}

export async function handleAccountIdentitiesRequest(
  request: Request,
  deps: AccountLinkDeps
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "DELETE") {
    return new Response(null, { status: 405, headers: { allow: "GET, DELETE" } })
  }
  const now = deps.now?.() ?? new Date()
  try {
    const { userId, jwks } = await authenticateAccountCaller(request, deps)
    const blocked = await assertAccountActive(deps.db, userId)
    if (blocked) return blocked

    if (method === "GET") {
      const rows = await listUserSocialRows(deps.db, userId)
      return json(toIdentitiesResponse(rows, deps.config))
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return oauthError(400, "invalid_request", "the body must be JSON")
    }
    const record = body as { provider?: unknown; id_token?: unknown } | null
    const provider = record?.provider
    const idToken = record?.id_token
    if (!isSocialProviderId(provider)) {
      return oauthError(400, "invalid_request", "a valid social provider is required")
    }
    if (typeof idToken !== "string" || !idToken) {
      return oauthError(400, "invalid_request", "id_token is required")
    }
    await verifyFreshIdToken(
      idToken,
      userId,
      { jwks, issuer: deps.config.issuer },
      Math.floor(now.getTime() / 1000)
    )

    // Keep one usable sign-in method, including an enrolled passkey.
    const removed = await deps.db
      .prepare(
        `DELETE FROM "account"
         WHERE "userId" = ?1
           AND "providerId" = ?2
           AND (EXISTS (SELECT 1 FROM passkey WHERE userId=?1) OR (
             SELECT COUNT(*) FROM "account"
             WHERE "userId" = ?1
               AND "providerId" IN ('feishu', 'github', 'google', 'apple')
           ) > 1)`
      )
      .bind(userId, provider)
      .run()

    const remaining = await listUserSocialRows(deps.db, userId)
    if (!removed.meta.changes) {
      const hasProvider = remaining.some((row) => row.providerId === provider)
      if (hasProvider && remaining.length <= 1) {
        return oauthError(409, "last_identity", "cannot remove the last remaining sign-in method")
      }
      return oauthError(404, "identity_not_found", "that sign-in method is not linked")
    }

    return json(toIdentitiesResponse(remaining, deps.config))
  } catch (error) {
    if (error instanceof AccountTokenError) {
      return error.status === 401
        ? oauthError(401, "invalid_token", error.message)
        : oauthError(403, "insufficient_user_authentication", error.message)
    }
    throw error
  }
}

async function resolveRuntimeProvider(
  auth: Auth,
  providerId: ProviderId
): Promise<RuntimeSocialProvider | null> {
  const context = (await auth.$context) as unknown as {
    socialProviders?: RuntimeSocialProvider[]
  }
  return context.socialProviders?.find((candidate) => candidate.id === providerId) ?? null
}

export async function handleAccountIdentityLinkStart(
  request: Request,
  deps: AccountLinkDeps
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } })
  }
  const now = deps.now?.() ?? new Date()
  try {
    const { userId, jwks } = await authenticateAccountCaller(request, deps)
    const blocked = await assertAccountActive(deps.db, userId)
    if (blocked) return blocked

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return oauthError(400, "invalid_request", "the body must be JSON")
    }
    const record = body as {
      provider?: unknown
      id_token?: unknown
      code_challenge?: unknown
    } | null
    const providerId = record?.provider
    const idToken = record?.id_token
    const claimChallenge = record?.code_challenge
    if (!isSocialProviderId(providerId)) {
      return oauthError(400, "invalid_request", "a valid social provider is required")
    }
    if (!enabledProviders(deps.config).includes(providerId)) {
      return oauthError(400, "provider_unavailable", "that sign-in method is not enabled")
    }
    if (typeof idToken !== "string" || !idToken) {
      return oauthError(400, "invalid_request", "id_token is required")
    }
    if (typeof claimChallenge !== "string" || !CHALLENGE_PATTERN.test(claimChallenge)) {
      return oauthError(400, "invalid_request", "code_challenge (S256 base64url) is required")
    }

    await verifyFreshIdToken(
      idToken,
      userId,
      { jwks, issuer: deps.config.issuer },
      Math.floor(now.getTime() / 1000)
    )

    const existingForProvider = await deps.db
      .prepare('SELECT "id" FROM "account" WHERE "userId" = ?1 AND "providerId" = ?2')
      .bind(userId, providerId)
      .first<{ id: string }>()
    if (existingForProvider) {
      return oauthError(
        409,
        "provider_already_linked",
        "that sign-in provider is already linked to your account"
      )
    }

    const provider = await resolveRuntimeProvider(deps.auth, providerId)
    if (!provider) {
      return oauthError(400, "provider_unavailable", "that sign-in method is not enabled")
    }

    const state = `${LINK_STATE_PREFIX}${randomToken(32)}`
    const stateHash = await sha256Base64Url(state)
    const oauthCodeVerifier = randomToken(32)
    const idTokenNonce = randomToken(24)
    const expiresAt = now.getTime() + PENDING_LINK_TTL_MS
    const redirectURI = `${deps.config.baseUrl}${AUTH_BASE_PATH}/callback/${providerId}`

    const authorizationUrl = await provider.createAuthorizationURL({
      state,
      codeVerifier: oauthCodeVerifier,
      idTokenNonce,
      redirectURI,
    })

    await deps.db
      .prepare(
        `INSERT INTO "account_link_intent" (
           "state_hash",
           "user_id",
           "provider_id",
           "oauth_code_verifier",
           "id_token_nonce",
           "claim_challenge",
           "status",
           "error_code",
           "expires_at"
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', NULL, ?7)`
      )
      .bind(
        stateHash,
        userId,
        providerId,
        oauthCodeVerifier,
        idTokenNonce,
        claimChallenge,
        expiresAt
      )
      .run()

    return json({
      url: authorizationUrl.toString(),
      state,
      expiresAt: new Date(expiresAt).toISOString(),
    })
  } catch (error) {
    if (error instanceof AccountTokenError) {
      return error.status === 401
        ? oauthError(401, "invalid_token", error.message)
        : oauthError(403, "insufficient_user_authentication", error.message)
    }
    throw error
  }
}

export async function handleAccountIdentityLinkClaim(
  request: Request,
  deps: AccountLinkDeps
): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } })
  }
  const now = deps.now?.() ?? new Date()
  try {
    const { userId } = await authenticateAccountCaller(request, deps)
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return oauthError(400, "invalid_request", "the body must be JSON")
    }
    const record = body as { state?: unknown; code_verifier?: unknown } | null
    const state = record?.state
    const verifier = record?.code_verifier
    if (
      typeof state !== "string" ||
      !state.startsWith(LINK_STATE_PREFIX) ||
      typeof verifier !== "string" ||
      !verifier
    ) {
      return oauthError(400, "invalid_request", "state and code_verifier are required")
    }

    const stateHash = await sha256Base64Url(state)
    const row = await deps.db
      .prepare(
        `SELECT * FROM "account_link_intent"
         WHERE "state_hash" = ?1 AND "expires_at" > ?2`
      )
      .bind(stateHash, now.getTime())
      .first<LinkIntentRow>()
    if (
      !row ||
      row.user_id !== userId ||
      (await sha256Base64Url(verifier)) !== row.claim_challenge
    ) {
      return oauthError(404, "not_found", "link request not found or expired")
    }

    if (row.status === "pending") {
      return json({ status: "pending", provider: row.provider_id })
    }

    // Completed (`linked` or `failed`): consume once and return current identities.
    await deps.db
      .prepare('DELETE FROM "account_link_intent" WHERE "state_hash" = ?1')
      .bind(stateHash)
      .run()
    const rows = await listUserSocialRows(deps.db, userId)
    const current = toIdentitiesResponse(rows, deps.config)
    if (row.status === "linked") {
      return json({ status: "linked", provider: row.provider_id, ...current })
    }
    return json({
      status: "failed",
      provider: row.provider_id,
      error: row.error_code ?? "provider_error",
      ...current,
    })
  } catch (error) {
    if (error instanceof AccountTokenError) {
      return oauthError(401, "invalid_token", error.message)
    }
    throw error
  }
}

export function matchCallbackProvider(pathname: string): ProviderId | null {
  const prefix = `${AUTH_BASE_PATH}/callback/`
  if (!pathname.startsWith(prefix)) return null
  const id = pathname.slice(prefix.length)
  if (!id || id.includes("/")) return null
  return isSocialProviderId(id) ? id : null
}

interface CallbackParams {
  state: string | null
  code: string | null
  error: string | null
  deviceId: string | null
  userJson: string | null
}

async function readCallbackParams(request: Request): Promise<CallbackParams | null> {
  const url = new URL(request.url)
  const method = request.method.toUpperCase()
  if (method === "GET") {
    const state = url.searchParams.get("state")
    if (!state?.startsWith(LINK_STATE_PREFIX)) return null
    return {
      state,
      code: url.searchParams.get("code"),
      error: url.searchParams.get("error"),
      deviceId: url.searchParams.get("device_id"),
      userJson: url.searchParams.get("user"),
    }
  }
  if (method === "POST") {
    const contentType = request.headers.get("content-type") ?? ""
    if (!contentType.includes("application/x-www-form-urlencoded")) return null
    const cloned = request.clone()
    const form = new URLSearchParams(await cloned.text())
    const state = form.get("state") ?? url.searchParams.get("state")
    if (!state?.startsWith(LINK_STATE_PREFIX)) return null
    return {
      state,
      code: form.get("code") ?? url.searchParams.get("code"),
      error: form.get("error") ?? url.searchParams.get("error"),
      deviceId: form.get("device_id") ?? url.searchParams.get("device_id"),
      userJson: form.get("user") ?? url.searchParams.get("user"),
    }
  }
  return null
}

async function finishIntent(
  db: D1Database,
  stateHash: string,
  status: "linked" | "failed",
  errorCode: LinkErrorCode | null,
  nowMs: number
): Promise<void> {
  await db
    .prepare(
      `UPDATE "account_link_intent"
       SET "status" = ?1,
           "error_code" = ?2,
           "expires_at" = ?3
       WHERE "state_hash" = ?4`
    )
    .bind(status, errorCode, nowMs + COMPLETED_LINK_TTL_MS, stateHash)
    .run()
}

/**
 * Intercept `/api/auth/callback/:provider` when `state` belongs to an explicit
 * account-link intent (`lnk_...`). Returns `null` when the callback is a normal
 * sign-in so Better Auth handles it untouched.
 */
export async function maybeHandleAccountIdentityLinkCallback(
  request: Request,
  deps: Omit<AccountLinkDeps, "jwks">
): Promise<Response | null> {
  const providerId = matchCallbackProvider(new URL(request.url).pathname)
  if (!providerId) return null
  const params = await readCallbackParams(request)
  if (!params?.state) return null

  const now = deps.now?.() ?? new Date()
  const nowMs = now.getTime()
  const stateHash = await sha256Base64Url(params.state)

  // Atomically claim the pending OAuth callback so replays cannot run twice.
  const intent = await deps.db
    .prepare(
      `SELECT * FROM "account_link_intent"
       WHERE "state_hash" = ?1 AND "provider_id" = ?2 AND "expires_at" > ?3`
    )
    .bind(stateHash, providerId, nowMs)
    .first<LinkIntentRow>()
  if (!intent || intent.status !== "pending") {
    return linkCompletePage(request, { ok: false, provider: providerId, error: "expired" })
  }

  const claimed = await deps.db
    .prepare(
      `UPDATE "account_link_intent"
       SET "status" = 'failed', "error_code" = 'provider_error'
       WHERE "state_hash" = ?1 AND "status" = 'pending' AND "expires_at" > ?2`
    )
    .bind(stateHash, nowMs)
    .run()
  if (!claimed.meta.changes) {
    return linkCompletePage(request, { ok: false, provider: providerId, error: "expired" })
  }

  if (params.error) {
    const code: LinkErrorCode =
      params.error === "access_denied" ? "access_denied" : "provider_error"
    await finishIntent(deps.db, stateHash, "failed", code, nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: code })
  }
  if (!params.code) {
    await finishIntent(deps.db, stateHash, "failed", "provider_error", nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: "provider_error" })
  }

  const blocked = await assertAccountActive(deps.db, intent.user_id)
  if (blocked) {
    await finishIntent(deps.db, stateHash, "failed", "expired", nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: "expired" })
  }

  const provider = await resolveRuntimeProvider(deps.auth, providerId)
  if (!provider) {
    await finishIntent(deps.db, stateHash, "failed", "provider_error", nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: "provider_error" })
  }

  const redirectURI = `${deps.config.baseUrl}${AUTH_BASE_PATH}/callback/${providerId}`
  let tokens: Record<string, unknown> | null = null
  try {
    tokens = await provider.validateAuthorizationCode({
      code: params.code,
      codeVerifier: intent.oauth_code_verifier,
      ...(params.deviceId ? { deviceId: params.deviceId } : {}),
      redirectURI,
    })
  } catch {
    tokens = null
  }
  if (!tokens) {
    await finishIntent(deps.db, stateHash, "failed", "provider_error", nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: "provider_error" })
  }

  let parsedUser: unknown
  if (params.userJson) {
    try {
      parsedUser = JSON.parse(params.userJson)
    } catch {
      parsedUser = undefined
    }
  }

  let accountId: string
  try {
    const info = await provider.getUserInfo({
      ...tokens,
      ...(intent.id_token_nonce ? { expectedIdTokenNonce: intent.id_token_nonce } : {}),
      ...(parsedUser !== undefined ? { user: parsedUser } : {}),
    })
    if (!info?.user) throw new Error("missing provider user")
    const subject = await provider.accountSubject({ tokens, profile: info.data })
    accountId = String(subject ?? "").trim()
    if (!accountId || accountId === "undefined" || accountId === "null") {
      throw new Error("invalid account subject")
    }
  } catch {
    await finishIntent(deps.db, stateHash, "failed", "provider_error", nowMs)
    return linkCompletePage(request, { ok: false, provider: providerId, error: "provider_error" })
  }

  // Enforce strict ownership isolation: never steal or merge another person's social account.
  const ownerRow = await deps.db
    .prepare('SELECT "userId" FROM "account" WHERE "providerId" = ?1 AND "accountId" = ?2')
    .bind(providerId, accountId)
    .first<{ userId: string }>()
  if (ownerRow) {
    if (ownerRow.userId !== intent.user_id) {
      await finishIntent(deps.db, stateHash, "failed", "identity_already_linked", nowMs)
      return linkCompletePage(request, {
        ok: false,
        provider: providerId,
        error: "identity_already_linked",
      })
    }
    await finishIntent(deps.db, stateHash, "linked", null, nowMs)
    return linkCompletePage(request, { ok: true, provider: providerId })
  }

  const sameProviderRow = await deps.db
    .prepare('SELECT "accountId" FROM "account" WHERE "userId" = ?1 AND "providerId" = ?2')
    .bind(intent.user_id, providerId)
    .first<{ accountId: string }>()
  if (sameProviderRow && sameProviderRow.accountId !== accountId) {
    await finishIntent(deps.db, stateHash, "failed", "provider_already_linked", nowMs)
    return linkCompletePage(request, {
      ok: false,
      provider: providerId,
      error: "provider_already_linked",
    })
  }

  try {
    const context = (await deps.auth.$context) as unknown as {
      internalAdapter: {
        createAccount(data: {
          userId: string
          providerId: string
          accountId: string
          scope?: string
        }): Promise<unknown>
      }
    }
    const scopes = Array.isArray(tokens.scopes) ? (tokens.scopes as string[]).join(",") : undefined
    await context.internalAdapter.createAccount({
      userId: intent.user_id,
      providerId,
      accountId,
      ...(scopes ? { scope: scopes } : {}),
    })
  } catch {
    await finishIntent(deps.db, stateHash, "failed", "identity_already_linked", nowMs)
    return linkCompletePage(request, {
      ok: false,
      provider: providerId,
      error: "identity_already_linked",
    })
  }

  await finishIntent(deps.db, stateHash, "linked", null, nowMs)
  return linkCompletePage(request, { ok: true, provider: providerId })
}

export async function purgeExpiredLinkIntents(db: D1Database, nowMs: number): Promise<void> {
  await db.prepare('DELETE FROM "account_link_intent" WHERE "expires_at" <= ?1').bind(nowMs).run()
}
