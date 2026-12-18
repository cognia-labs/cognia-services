/** The unit of sign-out is an issuer session, including its associated OAuth grants. */
import type { JSONWebKeySet } from "jose"
import {
  AccountTokenError,
  bearerToken,
  verifyAccountClaims,
  verifyFreshIdToken,
} from "./deletion/tokens"

export const ACCESS_PATH = "/api/account/access"

interface AccessDeps {
  db: D1Database
  issuer: string
  audience: string
  providers: readonly string[]
  jwks: () => Promise<JSONWebKeySet>
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

type SessionRow = Record<string, unknown> & {
  id: string
  userAgent: string | null
  createdAt: string
  lastActiveAt: string
  expiresAt: string
}

async function snapshot(db: D1Database, user: string, sid: string) {
  // Browser sessions and rotating app refresh grants can have different end dates.
  const [logins, keys, events] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT s.id, s.userAgent, s.createdAt,
      MAX(s.updatedAt, COALESCE(MAX(r.createdAt),s.updatedAt)) AS lastActiveAt,
      MAX(s.expiresAt, COALESCE(MAX(r.expiresAt),s.expiresAt)) AS expiresAt
      FROM session s LEFT JOIN oauthRefreshToken r
      ON r.sessionId=s.id AND r.userId=s.userId AND r.revoked IS NULL AND r.rotatedAt IS NULL
      WHERE s.userId=? GROUP BY s.id ORDER BY lastActiveAt DESC`
      )
      .bind(user),
    db
      .prepare("SELECT id, name, createdAt FROM passkey WHERE userId=? ORDER BY createdAt DESC")
      .bind(user),
    db
      .prepare(
        "SELECT id, kind, occurred FROM account_activity WHERE user_id=? ORDER BY id DESC LIMIT 20"
      )
      .bind(user),
  ])
  const sessions = (logins.results as SessionRow[])
    .filter((row) => new Date(row.expiresAt).getTime() > Date.now())
    .map((row) => ({
      id: row.id,
      current: row.id === sid,
      userAgent: row.userAgent?.slice(0, 180) || null,
      createdAt: new Date(row.createdAt).toISOString(),
      lastActiveAt: new Date(row.lastActiveAt).toISOString(),
      expiresAt: new Date(row.expiresAt).toISOString(),
    }))
  if (!sessions.some((row) => row.current)) return json({ error: "sign_in_required" }, 401)
  return json({
    sessions,
    passkeys: keys.results.map((row) => ({
      id: row.id,
      name: row.name,
      createdAt: new Date(row.createdAt as string).toISOString(),
    })),
    activity: events.results.map((row) => ({
      id: row.id,
      kind: row.kind,
      at: new Date(Number(row.occurred) * 1000).toISOString(),
    })),
  })
}

async function endSessions(db: D1Database, user: string, sid: string, target: string | null) {
  // Foreign keys use SET NULL, so remove grants and the session in one D1 transaction.
  const clause = target === null ? "IS NOT ?2" : "= ?2"
  const statements = ["oauthAccessToken", "oauthRefreshToken", "session"].map((table) => {
    const column = table === "session" ? "id" : "sessionId"
    return db
      .prepare(`DELETE FROM ${table} WHERE userId=?1 AND ${column} ${clause}`)
      .bind(user, target ?? sid)
  })
  const results = await db.batch([
    ...statements,
    db
      .prepare("INSERT INTO account_activity(user_id,kind) SELECT ?,? WHERE changes()>0")
      .bind(user, target === null ? "othersEnded" : "sessionEnded"),
  ])
  return results[2].meta.changes
}

export async function accountAccess(request: Request, deps: AccessDeps) {
  const { db, issuer, audience } = deps
  if (!["GET", "DELETE"].includes(request.method)) return json({ error: "method_not_allowed" }, 405)
  const token = bearerToken(request)
  if (!token) return json({ error: "invalid_token" }, 401)
  try {
    const jwks = await deps.jwks()
    const { sub: user, sid } = await verifyAccountClaims(token, { issuer, audience, jwks })
    if (!sid) return json({ error: "sign_in_required" }, 401)
    if (request.method === "GET" && new URL(request.url).searchParams.get("notice") === "latest") {
      // On resume, other devices need only the newest change during their login.
      const notice = await db
        .prepare(
          `SELECT a.id, a.kind, a.occurred FROM account_activity a
        INNER JOIN session s ON s.userId=a.user_id AND s.id=?1
        WHERE a.user_id=?2 AND a.kind IN ('passkeyAdded','passkeyUsed','passkeyRemoved')
          AND a.occurred>=unixepoch(s.createdAt)
        ORDER BY a.id DESC LIMIT 1`
        )
        .bind(sid, user)
        .first<{ id: number; kind: string; occurred: number }>()
      return json({
        notice: notice
          ? { id: notice.id, kind: notice.kind, at: new Date(notice.occurred * 1000).toISOString() }
          : null,
      })
    }
    if (request.method === "DELETE") {
      const body = await request.json<Record<string, unknown>>().catch(() => null)
      if (!body) return json({ error: "invalid_request" }, 400)
      const active = await db
        .prepare("SELECT id FROM session WHERE id=? AND userId=?")
        .bind(sid, user)
        .first()
      if (!active) return json({ error: "sign_in_required" }, 401)
      if (typeof body.passkeyId === "string" && typeof body.id_token === "string") {
        await verifyFreshIdToken(body.id_token, user, { issuer, jwks })
        const removed = await db
          .prepare(
            `DELETE FROM passkey WHERE userId=?1 AND id=?2 AND
          (EXISTS (SELECT 1 FROM account WHERE userId=?1 AND providerId IN (SELECT value FROM json_each(?3)))
           OR EXISTS (SELECT 1 FROM passkey WHERE userId=?1 AND id<>?2))`
          )
          .bind(user, body.passkeyId, JSON.stringify(deps.providers))
          .run()
        if (!removed.meta.changes) return json({ error: "passkey_unavailable" }, 409)
      } else if (body.others === true && body.sessionId === undefined) {
        await endSessions(db, user, sid, null)
      } else if (typeof body.sessionId === "string" && !body.others) {
        if (body.sessionId === sid) return json({ error: "current_session" }, 409)
        if (!(await endSessions(db, user, sid, body.sessionId)))
          return json({ error: "session_not_found" }, 404)
      } else return json({ error: "invalid_request" }, 400)
    }
    return await snapshot(db, user, sid)
  } catch (cause) {
    if (cause instanceof AccountTokenError) return json({ error: "invalid_token" }, cause.status)
    throw cause
  }
}
