# Identity Worker — the official Cognia account

The OIDC issuer behind the optional official Cognia account (ADR-0215 §2):
Better Auth 1.7 with its OAuth 2.1 provider and JWT plugins on Cloudflare
Workers + D1.

| Environment | Issuer (`iss`)                          | D1                        | Web origins                                       |
| ----------- | --------------------------------------- | ------------------------- | ------------------------------------------------- |
| production  | `https://id.cognia.cn/api/auth`         | `cognia-identity`         | `https://app.cognia.cn`                           |
| staging     | `https://id-staging.cognia.cn/api/auth` | `cognia-identity-staging` | `https://app-staging.cognia.cn`, `localhost:3000` |
| dev         | `http://localhost:8787/api/auth`        | local                     | `http://localhost:3000`                           |

Access tokens for the sync API (`resource=https://sync.cognia.cn`) are ES256
`at+jwt` with a `kid`. Their `sub` is the person's `usr_` id, and
`cognia-tenant-auth::oidc` verifies them. ID tokens and UserInfo carry
`cognia_identities`, the person's linked sign-ins (Feishu as
`{provider:"lark", tenant, subject: union_id}`).

## What it does, and what it refuses

**Clients.**

- There are exactly two, both seeded by `migrations/0002_first_party_clients.sql`.
- `cognia-app` (desktop, phone, CLI) redirects to `cn.cognia.app:/auth/callback`, or to loopback `http://127.0.0.1/callback` on any port.
- `cognia-web` uses the official web app's `/logto/callback`. Its URIs are reconciled from `WEB_ORIGINS` at runtime.
- Both are public PKCE clients and skip the consent screen.
- Client and resource management is closed: privileges deny everything, and dynamic registration is off.

**Routes.**

- Only the routes in `src/route-allowlist.ts` reach Better Auth: discovery, JWKS, the authorization-code flow, consent, logout, social sign-in, callbacks and the four browser WebAuthn ceremonies.
- Everything else under `/api/auth` returns 404. That covers password sign-up, client CRUD, account linking and the jwt plugin's `/token`.

**Sign-in.**

- Social providers include Feishu (self-built app, keyed `<tenant_key>:<union_id>`), GitHub, Google and Apple. Each is offered only when all of its secrets are set.
- Provider tokens are discarded before they are written. The issuer keeps who the person is, never access to their provider account.
- Two sign-ins merge into one person only when both providers verified the same email. Feishu never vouches for an email; its accounts carry a `.invalid` placeholder.

**Pages.**

- `/sign-in`, `/consent`, `/error` and `/signed-out`, served in English or Chinese with a per-request CSP nonce.
- The apps pass `provider=<id>` on the authorize request, so the sign-in page goes straight to that provider.

**CORS.** Only for `WEB_ORIGINS`, on token, revoke, userinfo, JWKS, discovery, `/api/account/config`, `/api/account/identities`, `/api/account/identities/link`, `/api/account/identities/link/claim` `/api/account/access` and `/api/account/deletion`. Never with credentials.

**Account configuration & linked sign-ins.**

- `GET /api/account/config` returns the deployment's enabled social `providers`, `passkeyRecovery` and `coolingOffDays`.
- `GET`/`DELETE /api/account/identities` lists or removes a linked social sign-in; removing requires a fresh ID token (`auth_time` ≤ 10 minutes) and refuses removing the person's last remaining sign-in (`409 last_identity`).
- `POST /api/account/identities/link` (with a fresh ID token + PKCE `code_challenge`) and `POST /api/account/identities/link/claim` add a secondary social sign-in via the existing `/api/auth/callback/:provider` redirect URI without weakening unauthenticated sign-in rules, refusing any external account already owned by another `usr_`.

**Login management and account recovery.**

- Apply migrations 0006 and 0007 before enabling the new Worker. Deploy the service before clients that request enrollment. Older clients ignore the additional config flag.
- `GET /api/account/access` returns the current person's issuer sessions, their login, activity and expiry times, registered passkey labels, and the last 20 account events. The server identifies the current login from the verified access token. Browser sign-in and app refresh grants tied to one issuer login form one row.
- `DELETE /api/account/access` accepts either `{sessionId}` for one other login or `{others:true}` for all other logins. It removes associated grants and issuer sessions in a D1 batch. Already issued JWTs can remain valid for up to 15 minutes. This leaves sync devices and paired hosts unchanged.
- A signed-in user can set up a discoverable passkey before losing their social account. Clients request a fresh OIDC authorization with `provider=passkey-setup`, `login_hint` set to the account subject, `max_age=0` and `prompt=login consent`. The issuer's consent page requires the same signed-in person and completes WebAuthn before authorizing. Keep the issuer hostname stable. Use HTTPS or localhost and a browser supporting WebAuthn JSON conversion. User verification is required.
- `provider=passkey` with `prompt=login` offers recovery through the same PKCE callback. The passkey challenge lets a user choose their own passkey even when this browser has another active login. The person can then re-link a social provider using the passkey to confirm. Removing a passkey through `DELETE /api/account/access` with `{passkeyId,id_token}` needs a fresh sign-in and another login method. A passkey restores the cloud identity only. It cannot restore a local vault or replace a sync recovery key. Without prior enrollment or another linked sign-in, recovery still depends on the social provider.
- Active apps check `GET /api/account/access?notice=latest` on launch and on returning to the foreground for a notification of the latest passkey change or use during their login. The hourly purge removes events after 90 days. Account deletion cascades to passkeys and activity records.

**Account deletion.**

- `GET`/`POST`/`DELETE /api/account/deletion` with a bearer access token.
- Requesting a deletion also needs an ID token from a sign-in at most 10 minutes old.
- A client can send the reviewed `expectedCoolingOffDays` with the deletion request. A policy change returns `409 period_changed` without scheduling deletion.
- After the cooling-off period (`ACCOUNT_DELETION_COOLING_OFF_DAYS`, default 7 days) the hourly cron atomically claims due rows into `purging` (non-cancellable `409 deletion_in_progress`), runs purge hooks, removes tokens, consents, sessions, linked accounts and the user, and marks the row `purged` (retrying failed claims with exponential backoff).
- First the person's sync space is deleted through the `SYNC_ADMIN` service binding (the sync Worker's `SyncAdmin` entrypoint, `services/sync-server`). Staging and production both bind it. Without the binding no hook runs.

**App returns.**

- A phone sign-in with Feishu runs in the Feishu app, which may refuse to open `cn.cognia.app:/auth/callback`. The person then switches back by hand, and the app never got its code.
- So the native client's authorize request records `sha256(state) → code_challenge`. The redirect to the app attaches the code (migration `0004`).
- `POST /api/app-return/claim` with `{ state, code_verifier }` hands the code over once, only for the matching verifier. Everything else gets the same `404`.
- Codes wait 3 minutes and pending requests 15. The cron drops expired rows.

**Rate limits.** Better Auth's limiter, counted in D1, per `cf-connecting-ip`.

## Develop

```bash
cd services/identity-server
pnpm install
cp .dev.vars.example .dev.vars        # set BETTER_AUTH_SECRETS (+ any provider)
pnpm migrate:local                    # local D1
pnpm dev                              # http://localhost:8787 (wrangler --env dev)
pnpm test                             # vitest in workerd + D1, providers stubbed
pnpm typecheck
```

For a provider to work locally, register
`http://localhost:8787/api/auth/callback/<feishu|github|google|apple>` with it.
The app reaches the dev issuer through `NEXT_PUBLIC_COGNIA_ID_ISSUER` (and, for
the desktop host, `COGNIA_OFFICIAL_ISSUER`).

### Schema changes

D1 is reachable only from a Worker, so Better Auth's CLI cannot migrate it.
After changing anything in `src/auth.ts` that affects the schema (a plugin, an
option that adds a table or column):

```bash
pnpm schema:generate <snake_case_name>   # writes migrations/NNNN_<name>.sql
```

The script replays the checked-in migrations into `node:sqlite` and writes only
what is missing. `src/auth.test.ts` ("schema") fails while a migration is
missing, and CI also re-runs the generator.

## Provision an environment

Run once per environment. Use `--env staging` and the `-staging` names for staging.

```bash
wrangler d1 create cognia-identity --location apac
#   → set the GitHub environment variable CF_IDENTITY_D1_DATABASE_ID to its id
#     (deploy.yml injects it into wrangler.toml)
wrangler secret put BETTER_AUTH_SECRETS        # "1:$(openssl rand -base64 36)"
wrangler secret put FEISHU_APP_ID              # and FEISHU_APP_SECRET
wrangler secret put GITHUB_CLIENT_ID           # and GITHUB_CLIENT_SECRET
wrangler secret put GOOGLE_CLIENT_ID           # and GOOGLE_CLIENT_SECRET
wrangler secret put APPLE_SERVICE_ID           # APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY (p8)
```

**Redirect URIs to register with each provider:**

| Provider | Redirect URI                                    | Notes                                                           |
| -------- | ----------------------------------------------- | --------------------------------------------------------------- |
| Feishu   | `https://id.cognia.cn/api/auth/callback/feishu` | Developer console → Security → Redirect URLs. No scopes needed. |
| GitHub   | `https://id.cognia.cn/api/auth/callback/github` | OAuth App.                                                      |
| Google   | `https://id.cognia.cn/api/auth/callback/google` | Web client; scopes `openid email profile`.                      |
| Apple    | `https://id.cognia.cn/api/auth/callback/apple`  | Services ID with Sign in with Apple; domain `id.cognia.cn`.     |

**Custom domains** (`id.cognia.cn`, `id-staging.cognia.cn`) are declared in `wrangler.toml` and created on deploy.

**Deploy** through `deploy.yml` (target `identity-worker`). The workflow tests the Worker, injects the D1 id, applies migrations, and then deploys. To do it by hand:

```bash
pnpm migrate:staging && pnpm deploy:staging
```

**Smoke test:**

```bash
curl https://id-staging.cognia.cn/api/auth/.well-known/openid-configuration
curl https://id-staging.cognia.cn/api/auth/jwks        # ES256 keys with alg + kid
```

## Operate

- **Secret rotation.** Prepend a new version to `BETTER_AUTH_SECRETS` (`"2:<new>,1:<old>"`) and redeploy. New data uses version 2, and data under version 1 still decrypts. Drop the old version only after every session and encrypted JWKS key from it has expired.
- **Signing keys.** ES256 keys rotate lazily every 30 days. An old key stays in the JWKS for 7 more days, longer than any token it signed (15-minute access tokens, 10-hour ID tokens). Verifiers re-fetch on an unknown `kid`.
- **Deletion cron.** Runs hourly at minute 17. Claimed due purges stay `purging` on failure and retry with exponential backoff so healthy accounts behind them are not starved; the Worker logs failures.
- **Rollback.** `wrangler rollback [--env staging]`. Migrations are additive; never edit an applied one.
- **Misconfiguration.** An invalid variable or secret makes every request answer `503 server_misconfigured`, with the reason in the Worker log, instead of issuing tokens under a wrong issuer.

## Known limits

- Until Cognia has a Feishu marketplace (ISV) app, only the self-built login app's own tenant can sign in with Feishu.
- Mainland China reaches Cloudflare with higher latency. Login redirects are the most sensitive step.
