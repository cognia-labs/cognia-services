import { describe, expect, it } from "vitest"
import {
  authorize,
  call,
  decodeJwt,
  pkcePair,
  signInAndGetTokens,
  signedInSession,
  testEnv,
} from "../test/helpers"

function access(token: string, body?: unknown) {
  return call("/api/account/access", {
    method: body ? "DELETE" : "GET",
    headers: {
      authorization: "Bearer " + token,
      origin: "https://app.test",
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

describe("account access", () => {
  it("identifies this login and lists recent activity without private session data", async () => {
    const { tokens } = await signInAndGetTokens()
    const response = await access(tokens.access_token)
    expect(response.status).toBe(200)
    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.test")
    expect(response.headers.get("cache-control")).toBe("no-store")
    const body = (await response.json()) as {
      sessions: Record<string, unknown>[]
      activity: unknown[]
    }
    expect(body.sessions).toEqual([
      expect.objectContaining({
        current: true,
        id: decodeJwt(tokens.access_token).payload.sid,
        createdAt: expect.any(String),
        lastActiveAt: expect.any(String),
        expiresAt: expect.any(String),
      }),
    ])
    expect(body.sessions[0]).not.toHaveProperty("token")
    expect(body.sessions[0]).not.toHaveProperty("ipAddress")
    expect(body.activity).toContainEqual(expect.objectContaining({ kind: "signedIn" }))
  })
  it("ends one login or the others together, retaining this session", async () => {
    const { userId, tokens } = await signInAndGetTokens()
    const { DB } = testEnv
    for (const id of ["desktop", "phone"]) {
      await DB.prepare(
        "INSERT INTO session (id,userId,token,createdAt,updatedAt,expiresAt) SELECT ?,userId,?,createdAt,updatedAt,expiresAt FROM session WHERE userId=? LIMIT 1"
      )
        .bind(id, crypto.randomUUID(), userId)
        .run()
      await DB.prepare(
        "INSERT INTO oauthRefreshToken (id,token,clientId,sessionId,userId,createdAt,expiresAt,scopes) SELECT ?,?,clientId,?,userId,createdAt,expiresAt,scopes FROM oauthRefreshToken WHERE userId=? LIMIT 1"
      )
        .bind(crypto.randomUUID(), crypto.randomUUID(), id, userId)
        .run()
    }
    const current = decodeJwt(tokens.access_token).payload.sid
    const remove = (sessionId: unknown) => access(tokens.access_token, { sessionId })
    expect((await remove(current)).status).toBe(409)
    expect((await remove("desktop")).status).toBe(200)
    expect((await remove("desktop")).status).toBe(404)
    expect(await (await access(tokens.access_token, { others: true })).json()).toMatchObject({
      sessions: [{ current: true, id: current }],
      activity: [
        { kind: "othersEnded" },
        { kind: "sessionEnded" },
        { kind: "signedIn" },
        { kind: "signedIn" },
        { kind: "signedIn" },
      ],
    })
    expect(
      (
        await DB.prepare("SELECT sessionId FROM oauthRefreshToken WHERE userId=?")
          .bind(userId)
          .all()
      ).results
    ).toEqual([{ sessionId: current }])
  })
  it("keeps the last sign-in, allows social replacement after enrollment, and reports recovery activity", async () => {
    const { tokens, userId } = await signInAndGetTokens()
    const { DB } = testEnv
    await DB.prepare(
      "INSERT INTO passkey (id,userId,credentialID,publicKey,counter,deviceType,backedUp,createdAt) VALUES ('key',?,'fixture','fixture',0,'singleDevice',0,?)"
    )
      .bind(userId, new Date().toISOString())
      .run()
    const notice = () =>
      call("/api/account/access?notice=latest", {
        headers: { authorization: "Bearer " + tokens.access_token },
      })
    expect(await (await notice()).json()).toMatchObject({ notice: { kind: "passkeyAdded" } })
    const remove = () =>
      access(tokens.access_token, { passkeyId: "key", id_token: tokens.id_token })
    expect((await remove()).status).toBe(409)
    const link = () =>
      DB.prepare(
        "INSERT INTO account (id,userId,accountId,providerId,createdAt,updatedAt) VALUES (?,?,?,'github',?,?)"
      )
        .bind(
          crypto.randomUUID(),
          userId,
          crypto.randomUUID(),
          new Date().toISOString(),
          new Date().toISOString()
        )
        .run()
    await link()
    const headers = {
      authorization: "Bearer " + tokens.access_token,
      "content-type": "application/json",
    }
    const identities = "/api/account/identities"
    expect(await (await call(identities, { headers })).json()).toMatchObject({ canUnlink: true })
    expect(
      (
        await call(identities, {
          headers,
          method: "DELETE",
          body: JSON.stringify({ provider: "github", id_token: tokens.id_token }),
        })
      ).status
    ).toBe(200)
    expect((await remove()).status).toBe(409)
    await link()
    expect(await (await remove()).json()).toMatchObject({
      passkeys: [],
      activity: [{ kind: "passkeyRemoved" }, { kind: "passkeyAdded" }, { kind: "signedIn" }],
    })
    expect(await (await notice()).json()).toMatchObject({ notice: { kind: "passkeyRemoved" } })
  })
  it("lets a different person recover even if the browser already has a login with a passkey", async () => {
    const { cookie, userId } = await signedInSession()
    await testEnv.DB.prepare(
      "INSERT INTO passkey (id,userId,credentialID,publicKey,counter,deviceType,backedUp,createdAt) VALUES ('key',?,'existing','fixture',0,'singleDevice',0,?)"
    )
      .bind(userId, new Date().toISOString())
      .run()
    const options = await call("/api/auth/passkey/generate-authenticate-options", {
      headers: { cookie },
    })
    expect(options.status).toBe(200)
    const body = await options.json<{ allowCredentials?: unknown[] }>()
    expect(body.allowCredentials ?? []).toEqual([])
    expect(options.headers.get("set-cookie")).toContain("better-auth-passkey")
  })

  it("offers independent recovery for new and fresh sign-ins and binds setup to the same account", async () => {
    const { cookie, userId } = await signedInSession()
    const { challenge } = await pkcePair()
    const setup = await authorize({
      cookie,
      challenge,
      extra: { provider: "passkey-setup", login_hint: userId, prompt: "consent" },
    })
    expect(setup.pathname).toBe("/consent")
    expect(await (await call(setup.href)).text()).toContain("Save a recovery passkey")
    const signin = await authorize({ challenge, extra: { provider: "passkey", prompt: "login" } })
    expect(await (await call(signin.href)).text()).toContain("Use a recovery passkey")
    const register = (subject: string) =>
      call("/api/auth/passkey/generate-register-options", {
        headers: { cookie, "x-cognia-account": subject },
      })
    expect((await register("usr_another")).status).toBe(403)
    expect(await (await register(userId)).json()).toMatchObject({
      rp: { id: "id.test" },
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    })
    expect((await call("/api/auth/passkey/generate-authenticate-options")).status).toBe(200)
    const verify = await call("/api/auth/passkey/verify-authentication", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://id.test" },
      body: JSON.stringify({ response: {}, oauth_query: "bad" }),
    })
    expect(await verify.json()).toMatchObject({ error: "invalid_signature" })
  })
})
