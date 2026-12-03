import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test"
import { describe, expect, it } from "vitest"

import {
  ANDROID_APP_LINK_PACKAGE,
  ASSET_LINKS_PATH,
  assetLinksStatement,
  parseAndroidCertFingerprints,
} from "./app-links"
import worker, { type Env } from "./index"

const HEX = "14ccb4079c3d5e1f00112233445566778899aabbccddeeff0011223344556677"
const COLONS = HEX.toUpperCase().match(/../g)!.join(":")
const OTHER = "AB".repeat(32)
const OTHER_COLONS = OTHER.match(/../g)!.join(":")

async function fetchWith(
  certs: string | undefined,
  init: RequestInit = {},
  path = ASSET_LINKS_PATH
): Promise<Response> {
  const ctx = createExecutionContext()
  const configured = { ...(env as Env), SHARE_ANDROID_CERT_SHA256: certs }
  const res = await worker.fetch(new Request(`https://share.test${path}`, init), configured, ctx)
  await waitOnExecutionContext(ctx)
  return res
}

describe("parseAndroidCertFingerprints", () => {
  it("is null when unset or blank", () => {
    expect(parseAndroidCertFingerprints(undefined)).toBeNull()
    expect(parseAndroidCertFingerprints("")).toBeNull()
    expect(parseAndroidCertFingerprints(" ,\n ")).toBeNull()
  })

  it("accepts bare or colon hex, any case, and lists each once in the statement's form", () => {
    expect(parseAndroidCertFingerprints(HEX)).toEqual([COLONS])
    expect(parseAndroidCertFingerprints(COLONS.toLowerCase())).toEqual([COLONS])
    expect(parseAndroidCertFingerprints(`${HEX}, ${OTHER}\n${COLONS}`)).toEqual([
      COLONS,
      OTHER_COLONS,
    ])
  })

  it("refuses anything that is not a SHA-256 fingerprint", () => {
    for (const bad of [
      HEX.slice(2),
      `${HEX}00`,
      HEX.replace("1", "g"),
      COLONS.replace(":", ""),
      `${HEX},sha1:AB`,
    ]) {
      expect(() => parseAndroidCertFingerprints(bad), bad).toThrow(/not a SHA-256 fingerprint/)
    }
  })
})

describe("assetLinksStatement", () => {
  it("delegates every URL handler permission to the app package only", () => {
    expect(assetLinksStatement([COLONS])).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "com.cognia.mobile",
          sha256_cert_fingerprints: [COLONS],
        },
      },
    ])
    expect(ANDROID_APP_LINK_PACKAGE).toBe("com.cognia.mobile")
  })
})

describe(`GET ${ASSET_LINKS_PATH}`, () => {
  it("serves the statement as cacheable JSON once fingerprints are configured", async () => {
    const res = await fetchWith(`${HEX},${OTHER}`)
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600")
    expect(await res.json()).toEqual(assetLinksStatement([COLONS, OTHER_COLONS]))
  })

  it("answers HEAD with the headers and no body", async () => {
    const res = await fetchWith(HEX, { method: "HEAD" })
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("application/json")
    expect(await res.text()).toBe("")
  })

  it("claims no app when unconfigured", async () => {
    const res = await fetchWith(undefined)
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("no-store")
  })

  it("publishes nothing when the configuration is malformed", async () => {
    const res = await fetchWith("not-a-fingerprint")
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "android app links are misconfigured" })
  })

  it("refuses writes and leaves other well-known paths alone", async () => {
    expect((await fetchWith(HEX, { method: "POST", body: "[]" })).status).toBe(405)
    expect((await fetchWith(HEX, {}, "/.well-known/apple-app-site-association")).status).toBe(404)
    expect((await fetchWith(HEX, {}, `${ASSET_LINKS_PATH}/`)).status).toBe(404)
  })
})
