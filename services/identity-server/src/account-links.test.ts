import { afterEach, describe, expect, it, vi } from "vitest"

import { call, pkcePair, signInAndGetTokens, testEnv } from "../test/helpers"
import { resetAuthCache } from "./index"
import { FEISHU_TOKEN_URL, FEISHU_USER_INFO_URL } from "./providers/feishu"

function stubFeishuOAuth(user: { tenant_key: string; union_id: string; name?: string }) {
  const real = globalThis.fetch
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === FEISHU_TOKEN_URL) {
      return Response.json({
        code: 0,
        access_token: "feishu-sensitive-access-token",
        refresh_token: "feishu-sensitive-refresh-token",
        expires_in: 7200,
        token_type: "Bearer",
        scope: "",
      })
    }
    if (url === FEISHU_USER_INFO_URL) {
      return Response.json({
        code: 0,
        msg: "success",
        data: {
          name: user.name ?? "Ada Feishu",
          union_id: user.union_id,
          tenant_key: user.tenant_key,
        },
      })
    }
    return real(input, init)
  })
}

async function seedSocialAccount(userId: string, providerId: string, accountId: string) {
  const now = new Date().toISOString()
  await testEnv.DB.prepare(
    `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt")
     VALUES (?1, ?2, ?3, ?4, ?5, ?5)`
  )
    .bind(crypto.randomUUID(), accountId, providerId, userId, now)
    .run()
}

afterEach(() => {
  vi.restoreAllMocks()
  resetAuthCache()
})

describe("/api/account/identities and explicit social linking (G1, G2)", () => {
  it("requires a valid sync access token on every identities endpoint", async () => {
    expect((await call("/api/account/identities")).status).toBe(401)
    expect((await call("/api/account/identities/link", { method: "POST" })).status).toBe(401)
    expect((await call("/api/account/identities/link/claim", { method: "POST" })).status).toBe(401)
  })

  it("requires a fresh ID token of the same person to start linking or unlink", async () => {
    const ada = await signInAndGetTokens()
    const grace = await signInAndGetTokens()
    await seedSocialAccount(ada.userId, "github", "gh_ada_1")
    const { challenge } = await pkcePair()

    // Missing id_token
    const noId = await call("/api/account/identities/link", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada.tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "feishu", code_challenge: challenge }),
    })
    expect(noId.status).toBe(400)

    // Foreign id_token
    const foreignLink = await call("/api/account/identities/link", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ada.tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "feishu",
        id_token: grace.tokens.id_token,
        code_challenge: challenge,
      }),
    })
    expect(foreignLink.status).toBe(403)

    // Foreign id_token on DELETE
    const foreignUnlink = await call("/api/account/identities", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${ada.tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "github", id_token: grace.tokens.id_token }),
    })
    expect(foreignUnlink.status).toBe(403)
  })

  it("links a backup Feishu sign-in, strips provider tokens, publishes cognia_identities, and enforces last-provider protection on unlink", async () => {
    const { userId, tokens } = await signInAndGetTokens({
      scope: "openid profile email offline_access",
    })
    await seedSocialAccount(userId, "github", "gh_primary_42")

    // Initially 1 provider -> canUnlink is false.
    const initialRes = await call("/api/account/identities", {
      headers: { authorization: `Bearer ${tokens.access_token}`, origin: "https://app.test" },
    })
    expect(initialRes.status).toBe(200)
    expect(initialRes.headers.get("access-control-allow-origin")).toBe("https://app.test")
    expect(await initialRes.json()).toMatchObject({
      identities: [
        {
          providerId: "github",
          identity: { provider: "github", subject: "gh_primary_42" },
        },
      ],
      canUnlink: false,
    })

    // Cannot unlink the sole sign-in method!
    const blockedUnlink = await call("/api/account/identities", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "github", id_token: tokens.id_token }),
    })
    expect(blockedUnlink.status).toBe(409)
    expect(await blockedUnlink.json()).toMatchObject({ error: "last_identity" })

    // Start linking Feishu as a backup sign-in.
    stubFeishuOAuth({ tenant_key: "t_acme", union_id: "on_ada_backup" })
    const { verifier, challenge } = await pkcePair()
    const startRes = await call("/api/account/identities/link", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "feishu",
        id_token: tokens.id_token,
        code_challenge: challenge,
      }),
    })
    expect(startRes.status).toBe(200)
    const started = (await startRes.json()) as { url: string; state: string }
    expect(started.state.startsWith("lnk_")).toBe(true)
    const authUrl = new URL(started.url)
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "https://id.test/api/auth/callback/feishu"
    )

    // Before callback finishes, claim reports pending.
    const pendingClaim = await call("/api/account/identities/link/claim", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ state: started.state, code_verifier: verifier }),
    })
    expect(pendingClaim.status).toBe(200)
    expect(await pendingClaim.json()).toEqual({ status: "pending", provider: "feishu" })

    // Provider redirects back to /api/auth/callback/feishu with lnk_ state.
    const callbackRes = await call(
      `/api/auth/callback/feishu?state=${encodeURIComponent(started.state)}&code=feishu-code-1`,
      { headers: { "accept-language": "zh-CN" } }
    )
    expect(callbackRes.status).toBe(200)
    expect(await callbackRes.text()).toContain("已添加登录方式")

    // Provider tokens must NEVER be stored in D1.
    const storedFeishu = await testEnv.DB.prepare(
      'SELECT "accessToken", "refreshToken", "idToken" FROM "account" WHERE "userId" = ?1 AND "providerId" = ?2'
    )
      .bind(userId, "feishu")
      .first<{ accessToken: string | null; refreshToken: string | null; idToken: string | null }>()
    expect(storedFeishu).toEqual({
      accessToken: null,
      refreshToken: null,
      idToken: null,
    })

    // Wrong verifier cannot claim the result.
    const wrongClaim = await call("/api/account/identities/link/claim", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ state: started.state, code_verifier: "wrong-verifier" }),
    })
    expect(wrongClaim.status).toBe(404)

    // Genuine verifier claims once and sees both providers + canUnlink: true.
    const finalClaim = await call("/api/account/identities/link/claim", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ state: started.state, code_verifier: verifier }),
    })
    expect(finalClaim.status).toBe(200)
    const claimedBody = (await finalClaim.json()) as {
      status: string
      canUnlink: boolean
      identities: { providerId: string }[]
    }
    expect(claimedBody.status).toBe("linked")
    expect(claimedBody.canUnlink).toBe(true)
    expect(claimedBody.identities.map((i) => i.providerId).sort()).toEqual(["feishu", "github"])

    // UserInfo immediately publishes both identities!
    const userInfoRes = await call("/api/auth/oauth2/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
    expect(userInfoRes.status).toBe(200)
    expect(await userInfoRes.json()).toMatchObject({
      cognia_identities: expect.arrayContaining([
        { provider: "github", subject: "gh_primary_42" },
        { provider: "lark", tenant: "t_acme", subject: "on_ada_backup" },
      ]),
    })

    // Now unlinking github succeeds because feishu remains!
    const unlinkRes = await call("/api/account/identities", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "github", id_token: tokens.id_token }),
    })
    expect(unlinkRes.status).toBe(200)
    expect(await unlinkRes.json()).toMatchObject({
      identities: [
        {
          providerId: "feishu",
          identity: { provider: "lark", tenant: "t_acme", subject: "on_ada_backup" },
        },
      ],
      canUnlink: false,
    })

    // Trying to unlink the remaining feishu identity is now refused with 409 last_identity!
    const lastUnlink = await call("/api/account/identities", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider: "feishu", id_token: tokens.id_token }),
    })
    expect(lastUnlink.status).toBe(409)
    expect(await lastUnlink.json()).toMatchObject({ error: "last_identity" })
  })

  it("refuses cross-account hijacking when the target social identity belongs to another user", async () => {
    const ada = await signInAndGetTokens()
    const grace = await signInAndGetTokens()
    await seedSocialAccount(ada.userId, "feishu", "t_shared:on_taken")
    await seedSocialAccount(grace.userId, "github", "gh_grace")

    stubFeishuOAuth({ tenant_key: "t_shared", union_id: "on_taken" })
    const { verifier, challenge } = await pkcePair()
    const startRes = await call("/api/account/identities/link", {
      method: "POST",
      headers: {
        authorization: `Bearer ${grace.tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "feishu",
        id_token: grace.tokens.id_token,
        code_challenge: challenge,
      }),
    })
    const { state } = (await startRes.json()) as { state: string }

    const callbackRes = await call(
      `/api/auth/callback/feishu?state=${encodeURIComponent(state)}&code=feishu-code-2`
    )
    expect(callbackRes.status).toBe(400)
    expect(await callbackRes.text()).toContain("already belongs to another Cognia account")

    const claimRes = await call("/api/account/identities/link/claim", {
      method: "POST",
      headers: {
        authorization: `Bearer ${grace.tokens.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ state, code_verifier: verifier }),
    })
    expect(claimRes.status).toBe(200)
    expect(await claimRes.json()).toMatchObject({
      status: "failed",
      error: "identity_already_linked",
    })

    // Ada still owns her Feishu account; Grace did not get it.
    const owner = await testEnv.DB.prepare(
      'SELECT "userId" FROM "account" WHERE "providerId" = ?1 AND "accountId" = ?2'
    )
      .bind("feishu", "t_shared:on_taken")
      .first<{ userId: string }>()
    expect(owner?.userId).toBe(ada.userId)
  })
})
