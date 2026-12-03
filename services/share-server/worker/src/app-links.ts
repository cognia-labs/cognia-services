// Android App Links for the share host (cognia-next plan
// docs/plans/2026-12-03-mobile-share-links-snapshot-protection.md, WP2).
//
// The Android app claims this host's public share links and pairing links
// with an `autoVerify` intent filter. Android then fetches
// `/.well-known/assetlinks.json` from the host and opens the links in the app
// only when that statement names the app's package and the certificate it was
// signed with. The statement is served here, on the Worker route for that one
// path, because Pages serves the rest of the host from the app's static export.
//
// The certificate fingerprints are the operator's configuration
// (`SHARE_ANDROID_CERT_SHA256`), not a constant: they belong to the release
// signing key, which can rotate, and Play App Signing adds a second one.
// Unset means this deployment claims no app and answers 404.

/** The Android application whose links this host verifies. */
export const ANDROID_APP_LINK_PACKAGE = "com.cognia.mobile"

/** Where Android looks for the statement (Digital Asset Links). */
export const ASSET_LINKS_PATH = "/.well-known/assetlinks.json"

const FINGERPRINT = /^(?:[a-f\d]{64}|(?:[a-f\d]{2}:){31}[a-f\d]{2})$/i

/**
 * The fingerprints `SHARE_ANDROID_CERT_SHA256` lists, comma or whitespace
 * separated, each as 64 hex digits with or without colons. Returned in the
 * form the statement uses (upper-case pairs joined by colons), without
 * duplicates. `null` when unset or blank; throws on any entry that is not a
 * SHA-256 fingerprint, so a typo never publishes a statement that verifies
 * nothing.
 */
export function parseAndroidCertFingerprints(value: string | undefined): string[] | null {
  const entries = (value ?? "").split(/[\s,]+/).filter((entry) => entry.length > 0)
  if (entries.length === 0) return null
  const fingerprints: string[] = []
  for (const entry of entries) {
    if (!FINGERPRINT.test(entry)) {
      throw new Error("SHARE_ANDROID_CERT_SHA256 lists a value that is not a SHA-256 fingerprint")
    }
    const hex = entry.replaceAll(":", "").toUpperCase()
    const canonical = hex.match(/../g)!.join(":")
    if (!fingerprints.includes(canonical)) fingerprints.push(canonical)
  }
  return fingerprints
}

export interface AssetLinkStatement {
  relation: ["delegate_permission/common.handle_all_urls"]
  target: {
    namespace: "android_app"
    package_name: string
    sha256_cert_fingerprints: string[]
  }
}

/** The Digital Asset Links statement delegating this host's links to the app. */
export function assetLinksStatement(fingerprints: string[]): AssetLinkStatement[] {
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: ANDROID_APP_LINK_PACKAGE,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]
}
