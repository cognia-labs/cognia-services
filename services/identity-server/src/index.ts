/**
 * The identity Worker's entry point (ADR-0215 §2).
 *
 *   /sign-in, /consent, /error, /signed-out   hosted pages
 *   /api/auth/*                               Better Auth, behind the route allowlist
 *   /api/account/access                       issuer logins, passkeys and activity
 *   /api/account/config                       enabled sign-in providers & cooling-off window
 *   /api/account/identities                   list / unlink backup sign-in methods
 *   /api/account/identities/link(/claim)      explicit secondary social-provider linking
 *   /api/account/deletion                     account deletion (src/deletion/)
 *   /api/app-return/claim                     the app claiming a code another app kept (src/app-return.ts)
 *   cron                                      purge accounts past their cooling-off period and stale ephemeral rows
 *
 * One Better Auth instance per isolate: constructing it seeds the sync
 * resource into D1, which must not happen on every request.
 */

import { waitUntil } from "cloudflare:workers"
import type { JSONWebKeySet } from "jose"

import { ACCESS_PATH, accountAccess } from "./account-access"
import { FRESH_AUTH_SECONDS } from "./deletion/tokens"
import { ACCOUNT_CONFIG_PATH, handleAccountConfigRequest } from "./account-config"
import {
  ACCOUNT_IDENTITIES_LINK_CLAIM_PATH,
  ACCOUNT_IDENTITIES_LINK_PATH,
  ACCOUNT_IDENTITIES_PATH,
  handleAccountIdentitiesRequest,
  handleAccountIdentityLinkClaim,
  handleAccountIdentityLinkStart,
  maybeHandleAccountIdentityLinkCallback,
  purgeExpiredLinkIntents,
} from "./account-links"
import {
  APP_RETURN_CLAIM_PATH,
  handleAppReturnClaim,
  purgeExpiredAppReturns,
  recordAppAuthorize,
  recordAppReturn,
} from "./app-return"
import { createAuth, type Auth } from "./auth"
import { ConfigError, enabledProviders, readConfig, type IdentityConfig } from "./config"
import { ACCOUNT_DELETION_PATH, isCorsPath, preflightResponse, withCors } from "./cors"
import { purgeDueDeletions, purgeHooksFor } from "./deletion/purge"
import { handleDeletionRequest } from "./deletion/routes"
import type { Env } from "./env"
import { reconcileWebClient } from "./first-party-clients"
import { consentPage } from "./pages/consent"
import { isBrowserNavigation, isNativeAppRedirect, returnToAppPage } from "./pages/return-to-app"
import { signInPage } from "./pages/sign-in"
import { errorPage, signedOutPage } from "./pages/status-pages"
import { mintAppleClientSecret } from "./providers/apple-secret"
import { normalizeRevocation, REVOKE_PATH } from "./revocation"
import { isAllowedAuthRoute } from "./route-allowlist"
import { serveOwnJwks } from "./self-jwks"

interface CachedAuth {
  fingerprint: string
  auth: Auth
}

let cached: CachedAuth | null = null

async function authFor(config: IdentityConfig, env: Env): Promise<Auth> {
  const appleClientSecret = config.providers.apple
    ? await mintAppleClientSecret(config.providers.apple)
    : undefined
  // A rotated Apple secret or a changed configuration builds a new instance.
  const fingerprint = JSON.stringify([config, appleClientSecret ?? null])
  if (cached?.fingerprint === fingerprint) return cached.auth
  const auth = createAuth(config, env.DB, {
    ...(appleClientSecret ? { appleClientSecret } : {}),
    waitUntil,
  })
  cached = { fingerprint, auth }
  // RP-initiated logout downloads this issuer's own JWKS; answer it in-process.
  serveOwnJwks(`${config.issuer}/jwks`, () => auth.api.getJwks())
  return auth
}

async function jwksOf(auth: Auth): Promise<JSONWebKeySet> {
  return (await auth.api.getJwks()) as unknown as JSONWebKeySet
}

function notFound(): Response {
  return Response.json({ error: "not_found" }, { status: 404 })
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  let config: IdentityConfig
  try {
    config = readConfig(env)
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    console.error(`[identity] configuration error: ${error.message}`)
    return Response.json({ error: "server_misconfigured" }, { status: 503 })
  }
  const { pathname } = new URL(request.url)
  const method = request.method.toUpperCase()

  if (method === "OPTIONS") {
    return isCorsPath(pathname) ? preflightResponse(request, config.webOrigins) : notFound()
  }

  if (method === "GET" || method === "HEAD") {
    if (pathname === "/sign-in") return signInPage(request, config)
    if (pathname === "/consent") return consentPage(request, env.DB)
    if (pathname === "/error") return errorPage(request)
    if (pathname === "/signed-out") return signedOutPage(request)
  }

  if (pathname === ACCOUNT_CONFIG_PATH) {
    return withCors(handleAccountConfigRequest(request, config), request, config.webOrigins)
  }

  if (pathname === ACCESS_PATH) {
    const auth = await authFor(config, env)
    const response = await accountAccess(request, {
      db: env.DB,
      issuer: config.issuer,
      audience: config.syncAudience,
      providers: enabledProviders(config),
      jwks: () => jwksOf(auth),
    })
    return withCors(response, request, config.webOrigins)
  }

  if (pathname === ACCOUNT_DELETION_PATH) {
    const auth = await authFor(config, env)
    const response = await handleDeletionRequest(request, {
      db: env.DB,
      issuer: config.issuer,
      audience: config.syncAudience,
      coolingOffDays: config.coolingOffDays,
      jwks: () => jwksOf(auth),
    })
    return withCors(response, request, config.webOrigins)
  }

  if (
    pathname === ACCOUNT_IDENTITIES_PATH ||
    pathname === ACCOUNT_IDENTITIES_LINK_PATH ||
    pathname === ACCOUNT_IDENTITIES_LINK_CLAIM_PATH
  ) {
    const auth = await authFor(config, env)
    const deps = {
      db: env.DB,
      config,
      auth,
      jwks: () => jwksOf(auth),
    }
    const response =
      pathname === ACCOUNT_IDENTITIES_PATH
        ? await handleAccountIdentitiesRequest(request, deps)
        : pathname === ACCOUNT_IDENTITIES_LINK_PATH
          ? await handleAccountIdentityLinkStart(request, deps)
          : await handleAccountIdentityLinkClaim(request, deps)
    return withCors(response, request, config.webOrigins)
  }

  // The app finishing a sign-in another app ran (src/app-return.ts).
  if (pathname === APP_RETURN_CLAIM_PATH) return handleAppReturnClaim(request, env.DB, Date.now())

  if (!isAllowedAuthRoute(method, pathname)) return notFound()
  await reconcileWebClient(env.DB, config.webOrigins)
  await recordAppAuthorize(env.DB, request, Date.now())
  const auth = await authFor(config, env)
  const linkCallback = await maybeHandleAccountIdentityLinkCallback(request, {
    db: env.DB,
    config,
    auth,
  })
  if (linkCallback) return linkCallback
  if (
    pathname === "/api/auth/passkey/generate-register-options" ||
    pathname === "/api/auth/passkey/verify-registration"
  ) {
    const current = await auth.api.getSession({ headers: request.headers })
    if (
      !current ||
      request.headers.get("x-cognia-account") !== current.user.id ||
      Date.now() - current.session.createdAt.getTime() > FRESH_AUTH_SECONDS * 1000
    ) {
      return Response.json({ error: "fresh_login_required" }, { status: 403 })
    }
  }
  // Start discoverable authentication without the browser’s current account
  // hint. Registration remains account-bound. Keep the new challenge cookie
  // on the response so the hosted page can finish the ceremony.
  if (pathname === "/api/auth/passkey/generate-authenticate-options") {
    const headers = new Headers(request.headers)
    headers.delete("cookie")
    request = new Request(request, { headers })
  }
  const handled = await auth.handler(request)
  // Hosted passkey and consent flows receive a JSON redirect. Native clients
  // need the same app-return handoff as a social callback's Location header.
  if (
    handled.ok &&
    (pathname === "/api/auth/passkey/verify-authentication" ||
      pathname === "/api/auth/oauth2/consent")
  ) {
    const body = await handled
      .clone()
      .json<{ url?: string; redirect_uri?: string }>()
      .catch(() => null)
    const target = body?.url ?? body?.redirect_uri ?? null
    if (isNativeAppRedirect(target)) await recordAppReturn(env.DB, target, Date.now())
  }
  const location = handled.headers.get("location")
  if (isNativeAppRedirect(location)) await recordAppReturn(env.DB, location, Date.now())
  // A browser navigation bound for the native app gets a page to land on
  // (pages/return-to-app.ts). API callers still see the plain redirect.
  if (
    handled.status >= 300 &&
    handled.status < 400 &&
    isBrowserNavigation(request) &&
    isNativeAppRedirect(location)
  ) {
    return returnToAppPage(request, location)
  }
  const response = pathname === REVOKE_PATH ? await normalizeRevocation(handled) : handled
  return isCorsPath(pathname) ? withCors(response, request, config.webOrigins) : response
}

export async function runScheduled(env: Env, now: Date = new Date()) {
  try {
    await env.DB.prepare("DELETE FROM account_activity WHERE occurred < ?")
      .bind(Math.floor(now.getTime() / 1000) - 90 * 86400)
      .run()
  } catch (error) {
    console.error("[identity] failed to purge account activity", error)
  }
  try {
    await purgeExpiredAppReturns(env.DB, now.getTime())
  } catch (error) {
    console.error("[identity] failed to purge expired app returns", error)
  }
  try {
    await purgeExpiredLinkIntents(env.DB, now.getTime())
  } catch (error) {
    console.error("[identity] failed to purge expired account link intents", error)
  }
  const config = readConfig(env)
  const auth = await authFor(config, env)
  const context = await auth.$context
  const report = await purgeDueDeletions({
    db: env.DB,
    deleteUser: (userId) => context.internalAdapter.deleteUser(userId),
    hooks: purgeHooksFor(env),
    now: () => now,
  })
  if (report.purged.length || report.failed.length) {
    console.log(
      `[identity] purged ${report.purged.length} account(s); ${report.failed.length} failed`,
      report.failed
    )
  }
  return report
}

export default {
  fetch: (request, env) => handleRequest(request, env),
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runScheduled(env))
  },
} satisfies ExportedHandler<Env>

/** Test seam: drop the cached Better Auth instance. */
export function resetAuthCache(): void {
  cached = null
}
