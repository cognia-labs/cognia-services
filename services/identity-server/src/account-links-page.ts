/**
 * Hosted completion page shown after an explicit social-account link finishes
 * at `/api/auth/callback/:provider`. Attempts to close popup windows while
 * leaving clear bilingual guidance for external browsers (Tauri / Capacitor).
 */

import type { ProviderId } from "./config"
import { escapeHtml, htmlResponse, newNonce, renderDocument } from "./pages/document"
import { localeFrom, t, type MessageKey } from "./pages/strings"

const AUTO_CLOSE_SCRIPT = `
try {
  if (window.opener) {
    setTimeout(() => { try { window.close(); } catch {} }, 600);
  }
} catch {}
`

export type LinkErrorCode =
  | "identity_already_linked"
  | "provider_already_linked"
  | "access_denied"
  | "expired"
  | "provider_error"

const LINK_ERROR_KEYS: Record<LinkErrorCode, MessageKey> = {
  identity_already_linked: "link.error.alreadyLinked",
  provider_already_linked: "link.error.providerAlreadyLinked",
  access_denied: "link.error.cancelled",
  expired: "link.error.expired",
  provider_error: "link.error.generic",
}

export function linkCompletePage(
  request: Request,
  input:
    { ok: true; provider: ProviderId } | { ok: false; provider?: ProviderId; error: LinkErrorCode }
): Response {
  const locale = localeFrom(request.headers.get("accept-language"))
  const nonce = newNonce()
  const providerName = input.provider
    ? t(locale, `provider.${input.provider}` as MessageKey)
    : "OAuth"
  if (input.ok) {
    const title = t(locale, "link.doneTitle")
    const html = renderDocument({
      locale,
      title,
      nonce,
      icon: "done",
      body:
        `<h1>${escapeHtml(title)}</h1>` +
        `<p>${escapeHtml(t(locale, "link.doneBody", { provider: providerName }))}</p>`,
      script: AUTO_CLOSE_SCRIPT,
    })
    return htmlResponse(html, nonce)
  }
  const title = t(locale, "link.failedTitle")
  const messageKey = LINK_ERROR_KEYS[input.error] ?? "link.error.generic"
  const html = renderDocument({
    locale,
    title,
    nonce,
    icon: "failed",
    body:
      `<h1>${escapeHtml(title)}</h1>` +
      `<p>${escapeHtml(t(locale, messageKey, { provider: providerName }))}</p>`,
  })
  return htmlResponse(html, nonce, 400)
}
