import { ChainBuilder, makeDevice, makeRecovery } from "@cognia/sync-protocol/testing/chain"
import { describe, expect, it } from "vitest"

import { fakeEnvelopes, requestToJoin, spaceWithGenesis, testEnv } from "../test/helpers"
import { purgeSpaceOf } from "./admin"
import { handleRequest } from "./index"

describe("purgeSpaceOf", () => {
  it("deletes the whole space and refuses re-initialization by still-valid tokens", async () => {
    const space = await spaceWithGenesis()
    await requestToJoin(space)
    const { spaceId } = await purgeSpaceOf(testEnv, space.person.userId)
    expect(spaceId).toBe(space.chain.spaceId)

    expect(await space.person.json("GET", "/v1/space")).toEqual({
      status: 410,
      body: {
        error: "space_purged",
        message: "this account's sync space was deleted",
      },
    })
    expect(await space.person.json("GET", "/v1/registry")).toMatchObject({
      status: 410,
      body: { error: "space_purged" },
    })

    // A still-valid access token cannot re-create genesis on a purged space.
    const freshChain = await ChainBuilder.genesis(spaceId, await makeDevice(), await makeRecovery())
    const regenesis = await space.person.json("POST", "/v1/space/genesis", {
      body: { entry: freshChain.entries[0], envelopes: fakeEnvelopes(freshChain.state) },
    })
    expect(regenesis).toMatchObject({
      status: 410,
      body: { error: "space_purged" },
    })

    // WebSocket upgrade is refused with 410 as well.
    const wsResponse = await handleRequest(
      new Request(`https://sync.test/v1/socket?space=${spaceId}&ticket=any`, {
        headers: { upgrade: "websocket" },
      }),
      testEnv
    )
    expect(wsResponse.status).toBe(410)
    expect(await wsResponse.json()).toMatchObject({ error: "space_purged" })

    // Re-running purge on an already-purged space remains idempotent.
    await expect(purgeSpaceOf(testEnv, space.person.userId)).resolves.toEqual({ spaceId })
  })

  it("refuses something that is not a person id", async () => {
    await expect(purgeSpaceOf(testEnv, "dev_123")).rejects.toThrow(/usr_/)
  })
})
