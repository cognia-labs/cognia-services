# cognia-share-worker

Cloudflare Worker for cognia's zero-knowledge public share links. Stores opaque
AES-GCM envelopes in **R2** and serializes per-share lifecycle changes in
**SQLite-backed Durable Objects**. **KV** retains legacy metadata for lazy migration
and the eventually consistent org discovery index. It never
sees the decryption key (that rides in the URL `#fragment`) and the payload's
`kind`/`mime` live inside the ciphertext, so the server is blind to content.

This is a standalone Node project (own `package.json` + lockfile), **not** part
of the app's pnpm workspace — install with `pnpm install`.

## API

| Method   | Path                           | Auth   | Purpose                                                                               |
| -------- | ------------------------------ | ------ | ------------------------------------------------------------------------------------- |
| `POST`   | `/v1/share`                    | Bearer | Store an envelope, return `{ code, ownerToken, expiresAt }`                           |
| `GET`    | `/v1/share/:code`              | public | Return `{ envelope }`; enforces TTL / max-views / burn                                |
| `GET`    | `/v1/share/:code/metadata`     | public | Return `{ passphrase, burnAfterRead, maxViews?, expiresAt? }` without spending a view |
| `GET`    | `/v1/share/:code/stats`        | Owner  | Owner view counts via `X-Owner-Token`; legacy rows fall back to Bearer                |
| `PATCH`  | `/v1/share/:code`              | Owner  | Renew with `{ ttlSeconds }`, return `{ expiresAt? }`; never shorten existing expiry   |
| `DELETE` | `/v1/share/:code`              | Owner  | Revoke via `X-Owner-Token`; unknown codes return `204`                                |
| `GET`    | `/.well-known/assetlinks.json` | public | Android App Links statement for `com.cognia.mobile`; `404` until configured           |
| `*`      | (anything else)                | public | `404` — the viewer is the app's own `/share/view` route on Cloudflare Pages           |

Omitted create TTL uses the configured maximum (30 days by default). Renewal
keeps the later of the current expiry and the capped requested window from now;
legacy unlimited links remain unlimited (`{}` renewal response). The public
metadata projection contains no envelope, owner token, or org/user information.
Its passphrase flag is derived from the envelope's non-secret `pp` header at
creation, or from R2 for legacy metadata without the flag. Metadata requests
serialize with reads and revocation through the same lifecycle Durable Object,
enforce expiry/revocation/view limits, and never consume a view.

Creates accept `Authorization: Bearer <SHARE_UPLOAD_SECRET>` or a verified
collaboration-plane grant. New shares return a per-share `ownerToken`;
stats/renew/delete accept that token in `X-Owner-Token`, or a grant for the share's
own org. Legacy rows created before owner tokens fall back to the global bearer
secret. Org listing/deletion require a matching org grant.
Reads are public but lifecycle-gated. Body cap: `MAX_BODY_BYTES` (default
10 MiB). Share lifetime is capped by `MAX_TTL_SECONDS` (default 30 days), even
when the creator omits `ttlSeconds`.

Shares can carry files (ADR-0222): encrypted 4 MiB chunks stored in R2 under
the share, written with the owner token (`PUT /v1/share/:code/blobs/:blobId/:index`,
then `POST …/:blobId/commit`) and read with the `X-Read-Ticket` a counted
envelope read returns (`GET …/:blobId/:index`). Limits come from the shared
`../share-constants.json`. Without `SHARE_TICKET_KEY` the Worker refuses blob
routes with `503`, so shares carry no files.

The Android app opens this host's share links (`/share/view`) and pairing
links (`/pair`) itself once Android has verified the host: it fetches
`/.well-known/assetlinks.json`, which this Worker serves from the
`SHARE_ANDROID_CERT_SHA256` secret, the SHA-256 fingerprint of the release
signing certificate (the same value as the app's `ANDROID_SIGNING_CERT_SHA256`
release secret; list several, comma separated, when Play App Signing or a key
rotation adds one). Without it the path answers `404`, a malformed value
answers `500` rather than publishing a statement that verifies nothing, and
the links open in the browser. Only this Worker serves the statement: the
self-hosted Rust server has no Android app of its own to vouch for.

## Develop & test

```bash
pnpm install
pnpm test          # vitest + miniflare (R2/KV/Durable Objects local; no account needed)
pnpm typecheck
pnpm dev           # wrangler dev (local)
```

## Deploy (operator, once)

```bash
wrangler r2 bucket create cognia-shares
wrangler kv namespace create SHARE_KV        # paste the id into wrangler.toml
wrangler secret put SHARE_UPLOAD_SECRET      # the bearer the app stores in its keyring
wrangler secret put SHARE_TICKET_KEY         # 64 hex chars; signs file read tickets (ADR-0222)
wrangler secret put SHARE_ANDROID_CERT_SHA256 # release signing certificate SHA-256 (Android App Links)
wrangler deploy
```

The Worker is a JSON API scoped to `share.cognia.cn/v1/*`, plus the App Links
statement at `share.cognia.cn/.well-known/assetlinks.json`. The **viewer**
is the app's own `/share/view` route, deployed as a Cloudflare Pages static
export on the same host (`pages/README.md`) — Pages serves everything except
`/v1/*`, which this Worker route intercepts.

Set the app's `NEXT_PUBLIC_SHARE_URL` (or Settings → share URL) and the same
upload secret (Settings → share upload secret) to point at the deployed host
(`routes` in `wrangler.toml`, default `share.cognia.cn`).

The mandatory `SHARE_LIFECYCLE` binding and SQLite migration are configured for
both production and staging in `wrangler.toml`. Follow the
[shared lifecycle rollout notes](../README.md#worker-lifecycle-authority-migration)
when upgrading an existing deployment, including the restriction against mixed
traffic or rollback to an older KV-writing version. Existing R2 bytes and link
codes remain unchanged; lifecycle operations commit through one durable authority.
Creation persists cleanup intent before R2/index writes, so interrupted uploads
are reclaimed by the same retry alarm used for deletion.
