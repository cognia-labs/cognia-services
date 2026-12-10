//! Per-room Durable Object — the stateful half of the signaling rendezvous.
//!
//! One instance per `rendezvous_id` (`env.ROOM.idFromName(rid)`). It holds the
//! room's peers as hibernatable WebSockets accepted via the Durable Objects
//! WebSocket Hibernation API, so the instance can be evicted from memory
//! between messages while connections stay open. Per-connection metadata (role,
//! room binding, session proof, source IP, sample counter) lives on each
//! socket's serialized attachment, while ephemeral hot-path rate-limit buckets
//! and activity timestamps stay in DO memory to avoid per-frame serialization
//! and storage writes.
//!
//! Cost and scaling invariants (Cloudflare SQLite-backed DO):
//! - Application keepalive (`{"kind":"ping"}` -> `{"kind":"pong"}`) is handled
//!   by `set_websocket_auto_response`, so idle rooms truly hibernate with zero
//!   DO wakeups, zero requests, and zero SQLite writes per ping.
//! - `websocket_message()` NEVER calls `storage().set_alarm()`. Lease scanning
//!   runs at low cadence (`LEASE_SCAN_MS = 60_000`), scheduled lazily once per
//!   active room and rescheduling only inside `alarm()` when sockets remain.
//! - `alarm()` checks `getWebSocketAutoResponseTimestamp(ws)` so auto-responded
//!   pings keep live sockets healthy across hibernation.
//! - Unauthenticated sockets past `challenge_expires_at` are purged before
//!   counting `SIGNALING_MAX_CONN_PER_IP_PER_ROOM`, blocking per-IP squatting.
//! - Compact binary data frames (`0xC1 0x01 ...`) are forwarded verbatim via
//!   `send_with_bytes` with byte-bucket rate limiting and zero JSON parsing.

use std::cell::{Cell, RefCell};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use cognia_signaling_core::binary::{
    is_binary_relay_frame, parse_binary_data_header, BINARY_DATA_MAX_FRAME_BYTES,
};
use cognia_signaling_core::limits::{
    max_frame_bytes, relay_quota_message, room_quota_bytes_from, LaneBuckets, QuotaDecision,
    RelayByteQuota, TokenBucket, DATA_LANE_ROOM_QUOTA_ENV, RELAY_QUOTA_EXCEEDED_CODE,
};
use cognia_signaling_core::policy::{
    rendezvous_id_matches_upgrade_room, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MESSAGE,
};
use cognia_signaling_core::proto::{ClientFrame, PeerRole, PeerSnapshot, RelayLane, ServerFrame};
use cognia_signaling_core::protocol::verify_subscribe_proof;
use serde::{Deserialize, Serialize};
use wasm_bindgen::{JsCast, JsValue};
use worker::*;

/// Legacy single-bucket limit, kept only so an attachment serialized before
/// the per-lane buckets existed still deserializes across hibernation.
const RATE_CAPACITY: u32 = 20;
const RATE_REFILL_PER_SEC: u32 = 10;
/// Fallback caps when the corresponding `wrangler.toml` `[vars]` are unset.
const DEFAULT_MAX_CONN_PER_IP: usize = 4;
const DEFAULT_AE_SAMPLE_N: u32 = 10;
/// Socket inactivity lease. Comfortably above `LEASE_SCAN_MS` and the 20 s
/// client ping cadence so auto-responded pings keep live connections open while
/// blackholed sockets are reaped cleanly.
const SOCKET_LEASE_MS: i64 = 90_000;
/// Low-frequency lease scan interval (60 s). Never reset on hot messages.
const LEASE_SCAN_MS: i64 = 60_000;
const PING_AUTO_REQUEST: &str = r#"{"kind":"ping"}"#;
const PONG_AUTO_RESPONSE: &str = r#"{"kind":"pong"}"#;

/// Durable Object storage key for the room's [`RelayByteQuota`].
const RELAY_QUOTA_KEY: &str = "relay_quota";
/// Persist quota every 256 KiB (prevents hibernation quota-reset bypass even
/// for idle-between-burst sockets while costing <= 8,192 writes per 2 GiB day).
const RELAY_QUOTA_PERSIST_STEP: u64 = 256 * 1024;

/// State attached to each hibernatable WebSocket. Written on state transitions
/// (connect, subscribe, unsubscribe, sampled hot metrics) rather than every
/// single relay frame.
#[derive(Serialize, Deserialize)]
struct Attachment {
    #[serde(default)]
    upgrade_rendezvous_id: String,
    rendezvous_id: Option<String>,
    role: Option<PeerRole>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    proof: Option<cognia_signaling_core::proto::SubscribeProof>,
    challenge: String,
    challenge_expires_at: i64,
    joined_at_ms: i64,
    #[serde(default)]
    last_activity_ms: i64,
    /// Pre-lane bucket retained for attachment compatibility across deploys.
    bucket: TokenBucket,
    /// Per-lane budgets retained for attachment compatibility; hot rate state
    /// lives in [`HotSocketState`] while the DO is resident.
    #[serde(default)]
    lanes: LaneBuckets,
    #[serde(default)]
    ip: Option<String>,
    #[serde(default)]
    sample_n: u32,
}

impl Attachment {
    fn take_subscription(&mut self) -> Option<(String, PeerRole, String)> {
        let room = self.rendezvous_id.take();
        let role = self.role.take();
        let session = self.session_id.take();
        self.proof = None;
        Some((room?, role?, session?))
    }

    fn fresh(
        now_ms: f64,
        ip: Option<String>,
        upgrade_rendezvous_id: String,
        challenge: String,
    ) -> Self {
        Self {
            upgrade_rendezvous_id,
            rendezvous_id: None,
            role: None,
            session_id: None,
            proof: None,
            challenge,
            challenge_expires_at: now_ms as i64 + 5_000,
            joined_at_ms: now_ms as i64,
            last_activity_ms: now_ms as i64,
            bucket: TokenBucket::new(RATE_CAPACITY, RATE_REFILL_PER_SEC),
            lanes: LaneBuckets::new(),
            ip,
            sample_n: 0,
        }
    }
}

/// In-memory hot state per resident socket (room has <= 4 sockets so linear
/// scan over `Vec` avoids `WebSocket: !Hash` and is cache-local).
///
/// Caches `(role, rendezvous_id)` after one cold-start hydration pass so the
/// binary relay fast-path performs **0 `deserialize_attachment` calls**, **0
/// `state.get_websockets()` FFI calls**, and **0 JSON parses** per frame.
struct HotSocketState {
    lanes: LaneBuckets,
    last_activity_ms: i64,
    persisted_activity_ms: i64,
    subscription: Option<(PeerRole, String)>,
}

enum BinaryRoute {
    RateLimited,
    NotSubscribed,
    Ready {
        from_role: PeerRole,
        others: Vec<WebSocket>,
        refresh_attachment: bool,
    },
}

#[durable_object]
pub struct RoomDurableObject {
    state: State,
    env: Env,
    relay_quota: RefCell<Option<RelayByteQuota>>,
    quota_dirty: Cell<bool>,
    alarm_scheduled: Cell<bool>,
    hot_hydrated: Cell<bool>,
    hot_sockets: RefCell<Vec<(WebSocket, HotSocketState)>>,
}

impl DurableObject for RoomDurableObject {
    fn new(state: State, env: Env) -> Self {
        // Answer application-level pings at the Cloudflare edge without waking
        // the Durable Object, incurring billable duration, or writing alarms.
        if let Ok(pair) =
            WebSocketRequestResponsePair::new(PING_AUTO_REQUEST, PONG_AUTO_RESPONSE)
        {
            state.set_websocket_auto_response(&pair);
        }
        Self {
            state,
            env,
            relay_quota: RefCell::new(None),
            quota_dirty: Cell::new(false),
            alarm_scheduled: Cell::new(false),
            hot_hydrated: Cell::new(false),
            hot_sockets: RefCell::new(Vec::new()),
        }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        let upgrade_rendezvous_id = req
            .url()?
            .query_pairs()
            .find(|(k, _)| k == "rid")
            .map(|(_, v)| v.into_owned())
            .filter(|s| !s.is_empty());
        let Some(upgrade_rendezvous_id) = upgrade_rendezvous_id else {
            return Response::error("missing rid query parameter", 400);
        };

        let now = Date::now().as_millis() as f64;
        let now_i64 = now as i64;

        // Reap expired unauthenticated sockets BEFORE enforcing the per-IP cap
        // so abandoned handshakes cannot permanently squat connection slots.
        self.purge_expired_unauthenticated(now_i64)?;

        let ip = req.headers().get("cf-connecting-ip").ok().flatten();
        if let Some(ip_str) = ip.as_deref() {
            let cap = self.max_conn_per_ip();
            let same_ip = self
                .state
                .get_websockets()
                .into_iter()
                .filter(|w| {
                    w.deserialize_attachment::<Attachment>()
                        .ok()
                        .flatten()
                        .filter(|a| !is_unauthenticated_expired(a.role, a.challenge_expires_at, now_i64))
                        .and_then(|a| a.ip)
                        .as_deref()
                        == Some(ip_str)
                })
                .count();
            if same_ip >= cap {
                self.record("conn_capped", None, 1.0, 0.0);
                return Response::error("too many connections", 429);
            }
        }

        let pair = WebSocketPair::new()?;
        let server = pair.server;
        self.state.accept_web_socket(&server);
        let mut challenge_bytes = [0u8; 32];
        getrandom::fill(&mut challenge_bytes)
            .map_err(|_| Error::RustError("secure random challenge failed".into()))?;
        let challenge = URL_SAFE_NO_PAD.encode(challenge_bytes);
        let attachment = Attachment::fresh(now, ip, upgrade_rendezvous_id, challenge.clone());
        server.serialize_attachment(&attachment)?;
        self.ensure_hot_hydrated()?;
        self.upsert_hot_socket(&server, now_i64, None);
        self.ensure_lease_alarm().await?;
        send_frame(
            &server,
            &ServerFrame::Challenge {
                challenge,
                issued_at: now_i64,
                expires_at: attachment.challenge_expires_at,
            },
        );
        Response::from_websocket(pair.client)
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let now = Date::now().as_millis() as f64;
        let now_i64 = now as i64;

        match message {
            WebSocketIncomingMessage::Binary(bytes) => {
                return self.handle_binary_message(&ws, bytes, now, now_i64).await;
            }
            WebSocketIncomingMessage::String(text) => {
                return self.handle_text_message(&ws, text, now, now_i64).await;
            }
        }
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        _code: usize,
        _reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        self.remove_hot_state(&ws);
        self.flush_dirty_quota().await?;
        self.announce_left(&ws)?;
        ws.close::<&str>(None, None)
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        self.remove_hot_state(&ws);
        self.flush_dirty_quota().await?;
        self.announce_left(&ws)?;
        ws.close::<&str>(None, None)
    }

    async fn alarm(&self) -> Result<Response> {
        self.alarm_scheduled.set(false);
        let now = Date::now().as_millis() as i64;
        let mut remaining = 0usize;
        for ws in self.state.get_websockets() {
            let Some(attach) = ws.deserialize_attachment::<Attachment>()? else {
                self.remove_hot_state(&ws);
                let _ = ws.close(Some(4000), Some("lease_expired"));
                continue;
            };
            if is_unauthenticated_expired(attach.role, attach.challenge_expires_at, now) {
                self.remove_hot_state(&ws);
                let _ = ws.close(Some(4002), Some("challenge_expired"));
                self.record("challenge_expired", None, 1.0, 0.0);
                continue;
            }
            let hot_ms = self.hot_last_activity_ms(&ws);
            let auto_ms = self.auto_response_timestamp_ms(&ws);
            let last_active = effective_last_activity_ms(attach.last_activity_ms, hot_ms, auto_ms);
            if is_lease_expired(last_active, now) {
                self.remove_hot_state(&ws);
                self.announce_left(&ws)?;
                let _ = ws.close(Some(4000), Some("lease_expired"));
                self.record("lease_expired", None, 1.0, 0.0);
            } else {
                remaining += 1;
            }
        }
        // Flush dirty < 256 KiB quota even when sockets stay open so periodic
        // alarm ticks bound hibernation accounting drift.
        self.flush_dirty_quota().await?;
        if remaining > 0 {
            self.state.storage().set_alarm(LEASE_SCAN_MS).await?;
            self.alarm_scheduled.set(true);
        }
        Response::ok("ok")
    }
}

impl RoomDurableObject {
    async fn handle_binary_message(
        &self,
        ws: &WebSocket,
        bytes: Vec<u8>,
        now: f64,
        now_i64: i64,
    ) -> Result<()> {
        if !is_binary_relay_frame(&bytes) || parse_binary_data_header(&bytes).is_none() {
            send_error(
                ws,
                "binary_not_supported",
                "binary frames must use binary relay data framing",
            );
            return Ok(());
        }
        if bytes.len() > BINARY_DATA_MAX_FRAME_BYTES {
            self.record("frame_too_large", None, 1.0, 0.0);
            send_error(
                ws,
                "frame_too_large",
                &format!(
                    "binary frame exceeds {} bytes on the data lane",
                    BINARY_DATA_MAX_FRAME_BYTES
                ),
            );
            return Ok(());
        }

        self.ensure_hot_hydrated()?;
        let (from_role, others, refresh_attachment) =
            match self.route_hot_binary(ws, bytes.len(), now, now_i64) {
                BinaryRoute::RateLimited => {
                    self.remove_hot_state(ws);
                    self.flush_dirty_quota().await?;
                    self.announce_left(ws)?;
                    self.record("rate_limited", None, 1.0, 0.0);
                    send_error(ws, "rate_limited", "too many frames");
                    let _ = ws.close(Some(1008), Some("rate_limited"));
                    return Ok(());
                }
                BinaryRoute::NotSubscribed => {
                    send_error(ws, "not_subscribed", "subscribe to the room before relaying");
                    return Ok(());
                }
                BinaryRoute::Ready {
                    from_role,
                    others,
                    refresh_attachment,
                } => (from_role, others, refresh_attachment),
            };

        let egress_bytes = (bytes.len() * others.len()) as u64;
        if let QuotaDecision::Exceeded { retry_after_ms } =
            self.charge_relay(egress_bytes, now).await?
        {
            self.record("relay_quota_exceeded", Some(from_role.as_str()), 1.0, 0.0);
            send_error(
                ws,
                RELAY_QUOTA_EXCEEDED_CODE,
                &relay_quota_message(retry_after_ms),
            );
            return Ok(());
        }

        if refresh_attachment {
            if let Some(mut attach) = ws.deserialize_attachment::<Attachment>()? {
                attach.last_activity_ms = now_i64;
                ws.serialize_attachment(&attach)?;
            }
        }

        for other in others {
            let _ = other.send_with_bytes(&bytes);
        }
        Ok(())
    }

    async fn handle_text_message(
        &self,
        ws: &WebSocket,
        text: String,
        now: f64,
        now_i64: i64,
    ) -> Result<()> {
        // Hydrate resident hot cache BEFORE touching `record_hot_activity` /
        // `with_hot_state` so text frames after hibernation never insert a
        // `subscription: None` placeholder that poisons subsequent routing.
        self.ensure_hot_hydrated()?;
        let mut attach = ws
            .deserialize_attachment::<Attachment>()?
            .unwrap_or_else(|| Attachment::fresh(now, None, String::new(), String::new()));
        self.record_hot_activity(ws, now_i64);

        let parsed: std::result::Result<ClientFrame, _> = serde_json::from_str(&text);
        let lane = match &parsed {
            Ok(ClientFrame::Relay { lane, .. }) => *lane,
            _ => RelayLane::Signal,
        };
        if text.len() > max_frame_bytes(lane) {
            console_log!(
                "signaling: frame_too_large len={} lane={}",
                text.len(),
                lane.as_str()
            );
            if self.record_hot(&mut attach, "frame_too_large", None, 0.0) {
                attach.last_activity_ms = now_i64;
                ws.serialize_attachment(&attach)?;
            }
            send_error(
                ws,
                "frame_too_large",
                &format!(
                    "frame exceeds {} KiB on the {} lane",
                    max_frame_bytes(lane) / 1024,
                    lane.as_str()
                ),
            );
            return Ok(());
        }

        let admitted = match lane {
            RelayLane::Signal => self.try_take_hot_lane(ws, lane, now),
            RelayLane::Data => self.try_take_hot_data_bytes(ws, text.len(), now),
        };
        if !admitted {
            console_log!("signaling: rate_limited lane={}", lane.as_str());
            self.remove_hot_state(ws);
            self.flush_dirty_quota().await?;
            self.announce_left(ws)?;
            self.record("rate_limited", attach.role.map(|r| r.as_str()), 1.0, 0.0);
            send_error(ws, "rate_limited", "too many frames");
            let _ = ws.close(Some(1008), Some("rate_limited"));
            return Ok(());
        }

        let frame: ClientFrame = match parsed {
            Ok(frame) => frame,
            Err(_) => {
                if self.record_hot(&mut attach, "malformed_frame", None, 0.0) {
                    attach.last_activity_ms = now_i64;
                    ws.serialize_attachment(&attach)?;
                }
                send_error(
                    ws,
                    "malformed_frame",
                    "frame did not match expected schema",
                );
                return Ok(());
            }
        };

        match frame {
            ClientFrame::Subscribe { descriptor, proof } => {
                let rendezvous_id = descriptor.room_id.clone();
                let role = proof.role;
                if !rendezvous_id_matches_upgrade_room(
                    &attach.upgrade_rendezvous_id,
                    &rendezvous_id,
                ) {
                    console_log!(
                        "signaling: room mismatch upgrade={} frame={}",
                        attach.upgrade_rendezvous_id,
                        rendezvous_id
                    );
                    self.record(ROOM_MISMATCH_CODE, Some(role.as_str()), 1.0, 0.0);
                    send_error(ws, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MESSAGE);
                    return Ok(());
                }
                if attach.rendezvous_id.as_deref() == Some(rendezvous_id.as_str()) {
                    return Ok(());
                }
                if now_i64 > attach.challenge_expires_at
                    || verify_subscribe_proof(&descriptor, &proof, &attach.challenge, now_i64)
                        .is_err()
                {
                    self.record("auth_failed", Some(role.as_str()), 1.0, 0.0);
                    send_error(
                        ws,
                        "auth_failed",
                        "signaling subscription authentication failed",
                    );
                    return Ok(());
                }
                for old in self.subscribed_others(ws, &rendezvous_id)? {
                    if old
                        .deserialize_attachment::<Attachment>()?
                        .and_then(|old_attach| old_attach.role)
                        == Some(role)
                    {
                        send_error(
                            &old,
                            "session_replaced",
                            "a newer authenticated session took over this role",
                        );
                        self.remove_hot_state(&old);
                        self.announce_left(&old)?;
                        let _ = old.close(Some(4001), Some("session_replaced"));
                    }
                }
                let peers = self.peer_snapshots(ws, &rendezvous_id)?;

                attach.rendezvous_id = Some(rendezvous_id.clone());
                attach.role = Some(role);
                attach.session_id = Some(proof.session_id.clone());
                attach.proof = Some(proof.as_ref().clone());
                attach.last_activity_ms = now_i64;
                ws.serialize_attachment(&attach)?;
                self.ensure_hot_hydrated()?;
                self.set_hot_subscription(ws, Some((role, rendezvous_id.clone())), now_i64);

                send_frame(
                    ws,
                    &ServerFrame::Subscribed {
                        rendezvous_id: rendezvous_id.clone(),
                        peers,
                    },
                );
                for other in self.subscribed_others(ws, &rendezvous_id)? {
                    send_frame(
                        &other,
                        &ServerFrame::PeerJoined {
                            rendezvous_id: rendezvous_id.clone(),
                            peer: PeerSnapshot {
                                proof: proof.as_ref().clone(),
                                joined_at_ms: now_i64,
                            },
                        },
                    );
                }
                console_log!("signaling: subscribe role={}", role.as_str());
                self.record("subscribe", Some(role.as_str()), 1.0, 0.0);
            }

            ClientFrame::Unsubscribe { rendezvous_id } => {
                if !rendezvous_id_matches_upgrade_room(
                    &attach.upgrade_rendezvous_id,
                    &rendezvous_id,
                ) {
                    self.record(
                        ROOM_MISMATCH_CODE,
                        attach.role.map(|r| r.as_str()),
                        1.0,
                        0.0,
                    );
                    send_error(ws, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MESSAGE);
                    return Ok(());
                }
                if attach.rendezvous_id.as_deref() != Some(rendezvous_id.as_str()) {
                    return Ok(());
                }
                let departed = attach.take_subscription();
                attach.last_activity_ms = now_i64;
                ws.serialize_attachment(&attach)?;
                self.set_hot_subscription(ws, None, now_i64);
                if let Some((_, role, session_id)) = departed {
                    self.record("peer_left", Some(role.as_str()), 1.0, 0.0);
                    for other in self.subscribed_others(ws, &rendezvous_id)? {
                        send_frame(
                            &other,
                            &ServerFrame::PeerLeft {
                                rendezvous_id: rendezvous_id.clone(),
                                role,
                                session_id: session_id.clone(),
                            },
                        );
                    }
                }
            }

            ClientFrame::Relay {
                rendezvous_id,
                payload,
                lane,
            } => {
                if !rendezvous_id_matches_upgrade_room(
                    &attach.upgrade_rendezvous_id,
                    &rendezvous_id,
                ) {
                    let role = attach.role.map(|r| r.as_str());
                    self.record_hot(&mut attach, ROOM_MISMATCH_CODE, role, 0.0);
                    send_error(ws, ROOM_MISMATCH_CODE, ROOM_MISMATCH_MESSAGE);
                    return Ok(());
                }
                let Some(from_role) = attach.role else {
                    self.record_hot(&mut attach, "not_subscribed", None, 0.0);
                    send_error(
                        ws,
                        "not_subscribed",
                        "subscribe to the room before relaying",
                    );
                    return Ok(());
                };
                let Some(from_session_id) = attach.session_id.clone() else {
                    send_error(ws, "not_subscribed", "missing authenticated session");
                    return Ok(());
                };
                if attach.rendezvous_id.as_deref() != Some(rendezvous_id.as_str()) {
                    self.record_hot(&mut attach, "not_subscribed", None, 0.0);
                    send_error(
                        ws,
                        "not_subscribed",
                        "subscribe to the room before relaying",
                    );
                    return Ok(());
                }
                let others = self.subscribed_others(ws, &rendezvous_id)?;
                if lane == RelayLane::Data {
                    let bytes = (payload.len() * others.len()) as u64;
                    if let QuotaDecision::Exceeded { retry_after_ms } =
                        self.charge_relay(bytes, now).await?
                    {
                        console_log!("signaling: relay_quota_exceeded");
                        self.record_hot(&mut attach, "relay_quota_exceeded", None, 0.0);
                        send_error(
                            ws,
                            RELAY_QUOTA_EXCEEDED_CODE,
                            &relay_quota_message(retry_after_ms),
                        );
                        return Ok(());
                    }
                }
                let mut should_persist = self.record_hot(
                    &mut attach,
                    "relay",
                    Some(from_role.as_str()),
                    others.len() as f64,
                );
                if lane == RelayLane::Data {
                    should_persist |= self.record_hot(
                        &mut attach,
                        "relay_data",
                        Some(from_role.as_str()),
                        (payload.len() * others.len()) as f64,
                    );
                }
                // Persist attachment only on sampled boundaries (or if older
                // than 30 s) so active relay traffic does not re-serialize the
                // entire SubscribeProof on every frame.
                if should_persist || now_i64.saturating_sub(attach.last_activity_ms) >= 30_000 {
                    attach.last_activity_ms = now_i64;
                    ws.serialize_attachment(&attach)?;
                }
                for other in others {
                    send_frame(
                        &other,
                        &ServerFrame::Relay {
                            rendezvous_id: rendezvous_id.clone(),
                            from_role,
                            from_session_id: from_session_id.clone(),
                            payload: payload.clone(),
                            lane,
                        },
                    );
                }
            }

            ClientFrame::Ping => {
                // Fallback when a client formats JSON with whitespace that
                // misses the exact-match `set_websocket_auto_response` pair.
                if now_i64.saturating_sub(attach.last_activity_ms) >= 30_000 {
                    attach.last_activity_ms = now_i64;
                    ws.serialize_attachment(&attach)?;
                }
                send_frame(ws, &ServerFrame::Pong);
            }
        }

        Ok(())
    }

    async fn ensure_lease_alarm(&self) -> Result<()> {
        if self.alarm_scheduled.get() {
            return Ok(());
        }
        if self.state.storage().get_alarm().await?.is_some() {
            self.alarm_scheduled.set(true);
            return Ok(());
        }
        self.state.storage().set_alarm(LEASE_SCAN_MS).await?;
        self.alarm_scheduled.set(true);
        Ok(())
    }

    fn purge_expired_unauthenticated(&self, now_i64: i64) -> Result<()> {
        for ws in self.state.get_websockets() {
            let Some(mut attach) = ws.deserialize_attachment::<Attachment>()? else {
                continue;
            };
            if is_unauthenticated_expired(attach.role, attach.challenge_expires_at, now_i64) {
                // Clear `ip` and persist before `ws.close()` because Cloudflare's
                // `getWebSockets()` still includes `CLOSING` sockets during the
                // same tick until the close handshake finishes.
                attach.ip = None;
                let _ = ws.serialize_attachment(&attach);
                self.remove_hot_state(&ws);
                let _ = ws.close(Some(4002), Some("challenge_expired"));
                self.record("challenge_expired", None, 1.0, 0.0);
            }
        }
        Ok(())
    }

    fn auto_response_timestamp_ms(&self, ws: &WebSocket) -> Option<i64> {
        let raw_state: &JsValue = self.state.as_raw().as_ref();
        let method = js_sys::Reflect::get(
            raw_state,
            &JsValue::from_str("getWebSocketAutoResponseTimestamp"),
        )
        .ok()?;
        let func = method.dyn_ref::<js_sys::Function>()?;
        let raw_ws: &JsValue = ws.as_ref().as_ref();
        let result = func.call1(raw_state, raw_ws).ok()?;
        if result.is_null() || result.is_undefined() {
            return None;
        }
        let date = result.dyn_into::<js_sys::Date>().ok()?;
        let millis = date.get_time();
        millis.is_finite().then_some(millis as i64)
    }

    /// Hydrate resident in-memory hot socket metadata from attachments once
    /// after DO cold start / wake from hibernation.
    fn ensure_hot_hydrated(&self) -> Result<()> {
        if self.hot_hydrated.get() {
            return Ok(());
        }
        let mut slots = self.hot_sockets.borrow_mut();
        for ws in self.state.get_websockets() {
            let (lanes, last_activity_ms, subscription) =
                match ws.deserialize_attachment::<Attachment>()? {
                    Some(attach) => (
                        attach.lanes,
                        attach.last_activity_ms,
                        attach.role.zip(attach.rendezvous_id),
                    ),
                    None => (LaneBuckets::new(), 0, None),
                };
            if let Some((_, existing_state)) = slots.iter_mut().find(|(existing, _)| existing == &ws)
            {
                // Defense-in-depth: hydrate subscription & persisted activity
                // even if an entry was created before hydration completed.
                existing_state.subscription = subscription;
                existing_state.persisted_activity_ms = last_activity_ms;
                existing_state.last_activity_ms =
                    existing_state.last_activity_ms.max(last_activity_ms);
                continue;
            }
            slots.push((
                ws,
                HotSocketState {
                    lanes,
                    last_activity_ms,
                    persisted_activity_ms: last_activity_ms,
                    subscription,
                },
            ));
        }
        self.hot_hydrated.set(true);
        Ok(())
    }

    fn upsert_hot_socket(
        &self,
        ws: &WebSocket,
        now_i64: i64,
        subscription: Option<(PeerRole, String)>,
    ) {
        let mut slots = self.hot_sockets.borrow_mut();
        if let Some((_, state)) = slots.iter_mut().find(|(s, _)| s == ws) {
            state.last_activity_ms = now_i64;
            state.persisted_activity_ms = now_i64;
            state.subscription = subscription;
            return;
        }
        slots.push((
            ws.clone(),
            HotSocketState {
                lanes: LaneBuckets::new(),
                last_activity_ms: now_i64,
                persisted_activity_ms: now_i64,
                subscription,
            },
        ));
    }

    fn set_hot_subscription(
        &self,
        ws: &WebSocket,
        subscription: Option<(PeerRole, String)>,
        now_i64: i64,
    ) {
        self.with_hot_state(ws, |state| {
            state.subscription = subscription;
            state.last_activity_ms = now_i64;
            state.persisted_activity_ms = now_i64;
        });
    }

    /// Single-borrow hot-path router for binary relay frames: updates activity,
    /// checks the byte-rate bucket, verifies sender subscription, and collects
    /// subscribed peer sockets without touching JS/attachment serialization.
    fn route_hot_binary(
        &self,
        ws: &WebSocket,
        bytes_len: usize,
        now: f64,
        now_i64: i64,
    ) -> BinaryRoute {
        let mut slots = self.hot_sockets.borrow_mut();
        let Some(sender_idx) = slots.iter().position(|(s, _)| s == ws) else {
            return BinaryRoute::NotSubscribed;
        };
        let (from_role, rendezvous_id, refresh_attachment) = {
            let sender = &mut slots[sender_idx].1;
            sender.last_activity_ms = now_i64;
            if !sender.lanes.try_take_data_bytes(bytes_len, now) {
                return BinaryRoute::RateLimited;
            }
            let Some((role, rid)) = sender.subscription.clone() else {
                return BinaryRoute::NotSubscribed;
            };
            let refresh = now_i64.saturating_sub(sender.persisted_activity_ms) >= 30_000;
            if refresh {
                sender.persisted_activity_ms = now_i64;
            }
            (role, rid, refresh)
        };
        let mut others = Vec::with_capacity(slots.len().saturating_sub(1));
        for (idx, (other_ws, other_state)) in slots.iter().enumerate() {
            if idx == sender_idx {
                continue;
            }
            if other_state
                .subscription
                .as_ref()
                .map(|(_, rid)| rid.as_str())
                == Some(rendezvous_id.as_str())
            {
                others.push(other_ws.clone());
            }
        }
        BinaryRoute::Ready {
            from_role,
            others,
            refresh_attachment,
        }
    }

    fn with_hot_state<R>(&self, ws: &WebSocket, f: impl FnOnce(&mut HotSocketState) -> R) -> R {
        let mut slots = self.hot_sockets.borrow_mut();
        if let Some((_, state)) = slots.iter_mut().find(|(s, _)| s == ws) {
            return f(state);
        }
        slots.push((
            ws.clone(),
            HotSocketState {
                lanes: LaneBuckets::new(),
                last_activity_ms: 0,
                persisted_activity_ms: 0,
                subscription: None,
            },
        ));
        let (_, state) = slots.last_mut().expect("pushed entry");
        f(state)
    }

    fn record_hot_activity(&self, ws: &WebSocket, now_i64: i64) {
        self.with_hot_state(ws, |state| {
            state.last_activity_ms = now_i64;
        });
    }

    fn hot_last_activity_ms(&self, ws: &WebSocket) -> Option<i64> {
        self.hot_sockets
            .borrow()
            .iter()
            .find(|(s, _)| s == ws)
            .map(|(_, state)| state.last_activity_ms)
            .filter(|&ms| ms > 0)
    }

    fn try_take_hot_lane(&self, ws: &WebSocket, lane: RelayLane, now: f64) -> bool {
        self.with_hot_state(ws, |state| state.lanes.try_take(lane, now))
    }

    fn try_take_hot_data_bytes(&self, ws: &WebSocket, bytes: usize, now: f64) -> bool {
        self.with_hot_state(ws, |state| state.lanes.try_take_data_bytes(bytes, now))
    }

    fn remove_hot_state(&self, ws: &WebSocket) {
        self.hot_sockets.borrow_mut().retain(|(s, _)| s != ws);
    }

    fn relay_quota_bytes(&self) -> u64 {
        room_quota_bytes_from(
            self.env
                .var(DATA_LANE_ROOM_QUOTA_ENV)
                .ok()
                .map(|v| v.to_string())
                .as_deref(),
        )
    }

    async fn charge_relay(&self, bytes: u64, now_ms: f64) -> Result<QuotaDecision> {
        if bytes == 0 {
            return Ok(QuotaDecision::Allowed { remaining: self.relay_quota_bytes() });
        }
        if self.relay_quota.borrow().is_none() {
            let stored = self
                .state
                .storage()
                .get::<RelayByteQuota>(RELAY_QUOTA_KEY)
                .await
                .ok()
                .flatten();
            let limit = self.relay_quota_bytes();
            let quota = match stored {
                Some(q) if q.limit_bytes() == limit => q,
                _ => RelayByteQuota::new(limit),
            };
            *self.relay_quota.borrow_mut() = Some(quota);
        }
        let (decision, snapshot) = {
            let mut slot = self.relay_quota.borrow_mut();
            let quota = slot.as_mut().expect("quota loaded above");
            let before = quota.used_bytes();
            let decision = quota.try_charge(bytes, now_ms);
            let after = quota.used_bytes();
            let persist = after < before
                || after / RELAY_QUOTA_PERSIST_STEP != before / RELAY_QUOTA_PERSIST_STEP
                || matches!(decision, QuotaDecision::Exceeded { .. });
            if after != before {
                self.quota_dirty.set(!persist);
            }
            (decision, persist.then(|| quota.clone()))
        };
        if let Some(quota) = snapshot {
            self.state.storage().put(RELAY_QUOTA_KEY, quota).await?;
        }
        Ok(decision)
    }

    /// Persist un-flushed data-lane accounting when a socket closes so short
    /// < 1 MiB bursts cannot bypass the 24 h room quota by hibernating.
    async fn flush_dirty_quota(&self) -> Result<()> {
        if !self.quota_dirty.replace(false) {
            return Ok(());
        }
        let snapshot = self.relay_quota.borrow().clone();
        if let Some(quota) = snapshot {
            self.state.storage().put(RELAY_QUOTA_KEY, quota).await?;
        }
        Ok(())
    }

    fn max_conn_per_ip(&self) -> usize {
        self.env_usize(
            "SIGNALING_MAX_CONN_PER_IP_PER_ROOM",
            DEFAULT_MAX_CONN_PER_IP,
        )
    }

    fn ae_sample_n(&self) -> u32 {
        self.env_usize("AE_SAMPLE_N", DEFAULT_AE_SAMPLE_N as usize) as u32
    }

    fn env_usize(&self, name: &str, default: usize) -> usize {
        self.env
            .var(name)
            .ok()
            .and_then(|v| v.to_string().parse::<usize>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(default)
    }

    fn record(&self, event: &str, role: Option<&str>, weight: f64, fanout: f64) {
        let Ok(dataset) = self.env.analytics_engine("METRICS") else {
            return;
        };
        let _ = AnalyticsEngineDataPointBuilder::new()
            .add_blob(event)
            .add_blob(role.unwrap_or(""))
            .add_double(weight)
            .add_double(fanout)
            .write_to(&dataset);
    }

    /// Returns `true` when this call emitted a sampled metric (useful as a
    /// low-frequency trigger to persist the attachment counter).
    fn record_hot(
        &self,
        attach: &mut Attachment,
        event: &str,
        role: Option<&str>,
        fanout: f64,
    ) -> bool {
        let n = self.ae_sample_n().max(1);
        attach.sample_n = attach.sample_n.wrapping_add(1);
        if attach.sample_n.is_multiple_of(n) {
            self.record(event, role, n as f64, fanout);
            true
        } else {
            false
        }
    }

    fn others(&self, current: &WebSocket) -> Vec<WebSocket> {
        self.state
            .get_websockets()
            .into_iter()
            .filter(|w| w != current)
            .collect()
    }

    fn subscribed_others(
        &self,
        current: &WebSocket,
        rendezvous_id: &str,
    ) -> Result<Vec<WebSocket>> {
        if self.hot_hydrated.get() {
            let slots = self.hot_sockets.borrow();
            let mut out = Vec::with_capacity(slots.len().saturating_sub(1));
            for (other, state) in slots.iter() {
                if other != current
                    && state.subscription.as_ref().map(|(_, rid)| rid.as_str())
                        == Some(rendezvous_id)
                {
                    out.push(other.clone());
                }
            }
            return Ok(out);
        }
        let mut out = Vec::new();
        for other in self.others(current) {
            if let Some(attach) = other.deserialize_attachment::<Attachment>()? {
                if attach.role.is_some() && attach.rendezvous_id.as_deref() == Some(rendezvous_id) {
                    out.push(other);
                }
            }
        }
        Ok(out)
    }

    fn peer_snapshots(
        &self,
        current: &WebSocket,
        rendezvous_id: &str,
    ) -> Result<Vec<PeerSnapshot>> {
        let mut peers = Vec::new();
        for other in self.others(current) {
            if let Some(attach) = other.deserialize_attachment::<Attachment>()? {
                if attach.rendezvous_id.as_deref() != Some(rendezvous_id) {
                    continue;
                }
                if let Some(proof) = attach.proof {
                    peers.push(PeerSnapshot {
                        proof,
                        joined_at_ms: attach.joined_at_ms,
                    });
                }
            }
        }
        Ok(peers)
    }

    fn announce_left(&self, ws: &WebSocket) -> Result<()> {
        let Some(mut attach) = ws.deserialize_attachment::<Attachment>()? else {
            return Ok(());
        };
        let departed = attach.take_subscription();
        // Release per-IP slot on closing paths even while the socket is CLOSING.
        attach.ip = None;
        ws.serialize_attachment(&attach)?;
        if self.hot_hydrated.get() {
            if let Some((_, state)) = self.hot_sockets.borrow_mut().iter_mut().find(|(s, _)| s == ws) {
                state.subscription = None;
            }
        }
        let Some((rendezvous_id, role, session_id)) = departed else {
            return Ok(());
        };
        self.record("peer_left", Some(role.as_str()), 1.0, 0.0);
        if let Ok(others) = self.subscribed_others(ws, &rendezvous_id) {
            for other in others {
                send_frame(
                    &other,
                    &ServerFrame::PeerLeft {
                        rendezvous_id: rendezvous_id.clone(),
                        role,
                        session_id: session_id.clone(),
                    },
                );
            }
        }
        Ok(())
    }
}

fn effective_last_activity_ms(
    attach_ms: i64,
    hot_ms: Option<i64>,
    auto_response_ms: Option<i64>,
) -> i64 {
    attach_ms
        .max(hot_ms.unwrap_or(0))
        .max(auto_response_ms.unwrap_or(0))
}

fn is_unauthenticated_expired(
    role: Option<PeerRole>,
    challenge_expires_at: i64,
    now_ms: i64,
) -> bool {
    role.is_none() && now_ms > challenge_expires_at
}

fn is_lease_expired(last_activity_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(last_activity_ms) >= SOCKET_LEASE_MS
}

fn send_frame(ws: &WebSocket, frame: &ServerFrame) {
    if let Ok(text) = serde_json::to_string(frame) {
        let _ = ws.send_with_str(text);
    }
}

fn send_error(ws: &WebSocket, code: &str, message: &str) {
    send_frame(
        ws,
        &ServerFrame::Error {
            code: code.to_string(),
            message: message.to_string(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscribed_attachment() -> Attachment {
        let mut attachment = Attachment::fresh(0.0, None, "room".into(), "challenge".into());
        attachment.rendezvous_id = Some("room".into());
        attachment.role = Some(PeerRole::Desktop);
        attachment.session_id = Some("old-session".into());
        attachment.proof = Some(cognia_signaling_core::proto::SubscribeProof {
            room_id: "room".into(),
            role: PeerRole::Desktop,
            session_id: "old-session".into(),
            epoch: "epoch".into(),
            issued_at: 0,
            challenge: "challenge".into(),
            ecdh_public_key: "key".into(),
            signature: "signature".into(),
        });
        attachment
    }

    #[test]
    fn retired_subscription_stays_retired_across_repeated_scans_and_hibernation() {
        let mut attachment = subscribed_attachment();
        assert_eq!(
            attachment.take_subscription(),
            Some(("room".into(), PeerRole::Desktop, "old-session".into()))
        );
        for _ in 0..3 {
            let serialized = serde_json::to_string(&attachment).unwrap();
            attachment = serde_json::from_str(&serialized).unwrap();
            assert!(attachment.take_subscription().is_none());
            assert!(attachment.rendezvous_id.is_none());
            assert!(attachment.role.is_none());
            assert!(attachment.session_id.is_none());
            assert!(attachment.proof.is_none());
        }
    }

    #[test]
    fn incomplete_subscription_is_cleared_without_announcing_a_departure() {
        let mut attachment = subscribed_attachment();
        attachment.session_id = None;
        assert!(attachment.take_subscription().is_none());
        assert!(attachment.rendezvous_id.is_none());
        assert!(attachment.role.is_none());
        assert!(attachment.proof.is_none());
    }

    #[test]
    fn auto_response_timestamp_keeps_hibernating_socket_alive() {
        let attach_ms = 1_000;
        let now = attach_ms + SOCKET_LEASE_MS + 10_000;
        // Without auto-response activity, the lease is expired.
        assert!(is_lease_expired(
            effective_last_activity_ms(attach_ms, None, None),
            now
        ));
        // With an edge auto-responded ping 15 s ago, the socket stays healthy.
        let effective = effective_last_activity_ms(attach_ms, None, Some(now - 15_000));
        assert!(!is_lease_expired(effective, now));
    }

    #[test]
    fn unauthenticated_sockets_expire_after_challenge_deadline_only() {
        assert!(!is_unauthenticated_expired(None, 5_000, 5_000));
        assert!(is_unauthenticated_expired(None, 5_000, 5_001));
        assert!(!is_unauthenticated_expired(
            Some(PeerRole::Desktop),
            5_000,
            100_000
        ));
    }
}
