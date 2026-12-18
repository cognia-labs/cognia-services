/**
 * Public configuration of the official account deployment (`GET /api/account/config`).
 *
 * Lets Web, Desktop and Mobile clients render only the social sign-in providers
 * actually enabled on this issuer (G7) and show the configured deletion
 * cooling-off period before a request is started (F19).
 */

import { enabledProviders, type IdentityConfig, type ProviderId } from "./config"

export const ACCOUNT_CONFIG_PATH = "/api/account/config"

export interface PublicAccountConfig {
  passkeyRecovery: true
  providers: ProviderId[]
  coolingOffDays: number
}

export function handleAccountConfigRequest(
  request: Request,
  config: Pick<IdentityConfig, "providers" | "coolingOffDays">
): Response {
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } })
  }
  const body: PublicAccountConfig = {
    passkeyRecovery: true,
    providers: enabledProviders(config),
    coolingOffDays: config.coolingOffDays,
  }
  if (method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    })
  }
  return Response.json(body, { headers: { "cache-control": "no-store" } })
}
