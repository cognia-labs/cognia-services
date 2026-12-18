import { describe, expect, it } from "vitest"

import { handleRequest } from "./index"
import { call, testEnv } from "../test/helpers"

describe("/api/account/config", () => {
  it("returns enabled providers and coolingOffDays with CORS and no-store", async () => {
    const response = await call("/api/account/config", {
      headers: { origin: "https://app.test" },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.test")
    expect(response.headers.get("cache-control")).toBe("no-store")
    const body = (await response.json()) as { providers: string[]; coolingOffDays: number }
    expect(body.coolingOffDays).toBe(7)
    expect(Array.isArray(body.providers)).toBe(true)
    expect(body.providers).toContain("feishu")
  })

  it("reflects custom ACCOUNT_DELETION_COOLING_OFF_DAYS and configured provider subset", async () => {
    const response = await handleRequest(new Request("https://id.test/api/account/config"), {
      ...testEnv,
      ACCOUNT_DELETION_COOLING_OFF_DAYS: "14",
      GITHUB_CLIENT_ID: "gh_id",
      GITHUB_CLIENT_SECRET: "gh_secret",
      FEISHU_APP_ID: "",
      FEISHU_APP_SECRET: "",
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      passkeyRecovery: true,
      providers: ["github"],
      coolingOffDays: 14,
    })
  })

  it("supports HEAD and rejects mutating methods", async () => {
    expect((await call("/api/account/config", { method: "HEAD" })).status).toBe(200)
    expect((await call("/api/account/config", { method: "POST" })).status).toBe(405)
  })
})
