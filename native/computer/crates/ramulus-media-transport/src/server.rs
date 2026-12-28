// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Direct Rust Binary WebSocket media server (Loopback + LAN + Tailscale).
//!
//! Binds ONLY `127.0.0.1` + Host-authorized private RFC 1918 / Tailscale (`100.64.0.0/10`)
//! interfaces. Supports `ramulus-computer-flow-v2` (64B RMC2 v2 + dual `frame_ack`
//! with `presentedFrameSeq`), backwards-compatible `ramulus-computer-flow-v1`/`v2` (32B),
//! zero-Node 60–120 Hz cursor poses, and sub-millisecond device/session revocation.

mod admission;
mod window;
use admission::{Admission, Admissions};
use window::{Picture, Window};

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{FutureExt, SinkExt, StreamExt};
use ramulus_media_core::{
    BweConfig, BweController, BweDecision, BweInput, EncodedCodec, MediaFrame, MediaSubscription, RenditionId,
    SubscriberCapabilities, TransportKind,
};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, watch, Mutex};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

use crate::ticket::{classify_ip, DirectTicketRecord, PeerNetworkScope, TicketRegistry};

pub const WS_PROTOCOL_FLOW_V2: &str = "ramulus-computer-flow-v2";
pub const WS_PROTOCOL_FLOW_V1: &str = "ramulus-computer-flow-v1";
pub const WS_PROTOCOL_LEGACY_V2: &str = "ramulus-computer-v2";
pub const TICKET_PROTOCOL_PREFIX: &str = "ramulus-stream-ticket.";

pub const PACKET_TYPE_MEDIA: u8 = 0x01;
pub const PACKET_TYPE_CONTROL: u8 = 0x02;
pub const PACKET_TYPE_CURSOR_POSE: u8 = 0x03;
pub const PACKET_TYPE_AUDIO: u8 = 0x04;
pub const PACKET_HEADER_BYTES: usize = 5;

async fn ack_timeout(deadline: Option<std::time::Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at.into()).await,
        None => std::future::pending().await,
    }
}

// An idle connection has no write timer. Once a packet is queued, incoming
// traffic (including the last picture ACK) must never restart its deadline.
const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

enum Receipt {
    Picture(u32, usize),
    Opus(u32),
}

struct DirectWrite {
    message: Option<Message>,
    deadline: tokio::time::Instant,
    receipt: Option<Receipt>,
}

impl DirectWrite {
    fn new(message: Message) -> Self {
        Self {
            message: Some(message),
            deadline: tokio::time::Instant::now() + WRITE_TIMEOUT,
            receipt: None,
        }
    }

    fn waits_for_opus(&self, window: &Window) -> bool {
        matches!(self.receipt, Some(Receipt::Picture(seq, _)) if window.opus_pending(seq))
    }

    fn flushed(&mut self, window: &mut Window) {
        // Never return credit for a guessed ACK during a partial write.
        // The deadline still measures from the start of that write.
        match self.receipt.take() {
            Some(Receipt::Picture(seq, bytes)) => window.sent(seq, bytes, (self.deadline - WRITE_TIMEOUT).into_std()),
            Some(Receipt::Opus(seq)) => window.opus_sent(seq),
            None => {}
        }
    }
}

async fn send_direct<S: futures_util::Sink<Message> + Unpin>(
    tx: &mut S,
    pending: &mut Option<DirectWrite>,
) -> Result<(), &'static str> {
    let Some(write) = pending else {
        return std::future::pending().await;
    };
    // Reading an ACK or a peer Close can interrupt this branch. Keep the
    // packet until the sink is ready, then only resume flushing it.
    let deadline = write.deadline;
    let flush = std::future::poll_fn(|cx| {
        if write.message.is_some() {
            std::task::ready!(tx.poll_ready_unpin(cx))?;
            tx.start_send_unpin(write.message.take().unwrap())?;
        }
        tx.poll_flush_unpin(cx)
    });
    tokio::time::timeout_at(deadline, flush)
        .await
        .map_err(|_| "write_timeout")?
        .map_err(|_| "write_failed")
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectBindScope {
    #[serde(default = "default_true")]
    pub bind_loopback: bool,
    #[serde(default)]
    pub bind_lan: bool,
    #[serde(default)]
    pub bind_tailscale: bool,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    /// 0 = OS ephemeral port (default).
    #[serde(default)]
    pub port: u16,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectCandidate {
    pub scope: PeerNetworkScope,
    pub url: String,
    pub ip: String,
    pub port: u16,
    pub protocol: String,
}

#[derive(Debug, Clone)]
pub enum DirectWsEvent {
    Connected {
        conn_id: String,
        ticket_hash: String,
        session_id: String,
        actor_id: String,
        device_grant_id: Option<String>,
        scope: PeerNetworkScope,
        protocol: String,
    },
    Disconnected {
        conn_id: String,
        session_id: String,
        actor_id: String,
        reason: String,
    },
    ControlJson {
        conn_id: String,
        session_id: String,
        actor_id: String,
        device_grant_id: Option<String>,
        text: String,
    },
    CursorPoseBinary {
        conn_id: String,
        session_id: String,
        actor_id: String,
        data: Bytes,
    },
    KeyframeRequested {
        session_id: String,
        stream_id: String,
    },
    BweUpdated {
        conn_id: String,
        session_id: String,
        decision: BweDecision,
    },
}

/// Callback used by `DirectWsServer` to attach a newly authenticated socket
/// directly into `StreamEngine`'s zero-copy `SubscriberHub`.
pub type StreamSubscribeFn = Arc<
    dyn Fn(
            String,
            SubscriberCapabilities,
            Option<String>,
            RenditionId,
        ) -> Pin<Box<dyn Future<Output = Result<MediaSubscription>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NegotiatedProtocol {
    FlowV2,
    FlowV1,
    LegacyV2,
}

impl NegotiatedProtocol {
    fn as_str(self) -> &'static str {
        match self {
            Self::FlowV2 => WS_PROTOCOL_FLOW_V2,
            Self::FlowV1 => WS_PROTOCOL_FLOW_V1,
            Self::LegacyV2 => WS_PROTOCOL_LEGACY_V2,
        }
    }

    fn uses_rmc2_v2(self) -> bool {
        matches!(self, Self::FlowV2)
    }

    fn uses_flow_ack(self) -> bool {
        matches!(self, Self::FlowV2 | Self::FlowV1)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrameAckMsg {
    frame_seq: u32,
    #[serde(default)]
    presented_frame_seq: Option<u32>,
    #[serde(default)]
    decode_us: Option<u32>,
    #[serde(default)]
    playback_fps_limit: Option<u32>,
    #[serde(default)]
    display_hz: Option<u32>,
}

enum OutboundCmd {
    ControlJson(String),
    CursorPose(Bytes),
}

struct ListenerSlot {
    scope: PeerNetworkScope,
    addr: SocketAddr,
    stop_tx: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

pub struct DirectWsServer {
    admissions: Arc<Admissions>,
    subscribe_fn: StreamSubscribeFn,
    events_tx: mpsc::UnboundedSender<DirectWsEvent>,
    listeners: Mutex<Vec<ListenerSlot>>,
    allowed_origins: Arc<std::sync::RwLock<Vec<String>>>,
    shutdown: watch::Sender<()>,
}

impl DirectWsServer {
    pub fn new(subscribe_fn: StreamSubscribeFn) -> (Self, mpsc::UnboundedReceiver<DirectWsEvent>) {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        (
            Self {
                admissions: Arc::new(Admissions::default()),
                subscribe_fn,
                events_tx,
                listeners: Mutex::new(Vec::new()),
                allowed_origins: Arc::new(std::sync::RwLock::new(Vec::new())),
                shutdown: watch::Sender::new(()),
            },
            events_rx,
        )
    }

    pub fn tickets(&self) -> &Arc<TicketRegistry> {
        &self.admissions.tickets
    }

    /// Reconfigure bound listeners dynamically to match Host `RemoteAccess` policy.
    /// NEVER binds `0.0.0.0` or public routed IPs; binds only Loopback (`127.0.0.1`)
    /// plus Host-authorized RFC 1918 LAN and/or Tailscale (`100.64.0.0/10`) IPv4s.
    pub async fn configure(&self, scope: DirectBindScope) -> Result<Vec<DirectCandidate>> {
        {
            let mut origins = self.allowed_origins.write().unwrap_or_else(|p| p.into_inner());
            *origins = scope.allowed_origins.clone();
        }

        // Stop previous listeners cleanly.
        {
            let mut guard = self.listeners.lock().await;
            for mut slot in guard.drain(..) {
                if let Some(tx) = slot.stop_tx.take() {
                    let _ = tx.send(());
                }
                slot.task.abort();
            }
        }

        let target_addrs = select_bind_addresses(&scope);
        let mut new_slots = Vec::new();
        let mut candidates = Vec::new();
        let mut chosen_port = scope.port;

        for (net_scope, ip) in target_addrs {
            let bind_addr = SocketAddr::new(ip, chosen_port);
            let listener = match TcpListener::bind(bind_addr).await {
                Ok(l) => l,
                Err(err) if chosen_port != 0 && scope.port == 0 => {
                    tracing::debug!(%bind_addr, %err, "retrying ephemeral port for direct WS");
                    match TcpListener::bind(SocketAddr::new(ip, 0)).await {
                        Ok(l) => l,
                        Err(e2) => {
                            tracing::warn!(%ip, error = %e2, "skipping unavailable direct WS interface");
                            continue;
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(%bind_addr, %err, "skipping unavailable direct WS interface");
                    continue;
                }
            };
            let local_addr = listener.local_addr()?;
            if chosen_port == 0 {
                chosen_port = local_addr.port();
            }
            candidates.push(DirectCandidate {
                scope: net_scope,
                url: format!("ws://{}:{}/media", local_addr.ip(), local_addr.port()),
                ip: local_addr.ip().to_string(),
                port: local_addr.port(),
                protocol: WS_PROTOCOL_FLOW_V2.to_owned(),
            });

            let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
            let admissions = Arc::clone(&self.admissions);
            let subscribe_fn = Arc::clone(&self.subscribe_fn);
            let events_tx = self.events_tx.clone();
            let allowed_origins = Arc::clone(&self.allowed_origins);
            let shutdown = self.shutdown.subscribe();

            let task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = &mut stop_rx => break,
                        res = listener.accept() => {
                            let Ok((stream, peer_addr)) = res else { continue };
                            let _ = stream.set_nodelay(true);
                            let admissions_c = Arc::clone(&admissions);
                            let sub_c = Arc::clone(&subscribe_fn);
                            let ev_c = events_tx.clone();
                            let orig_c = Arc::clone(&allowed_origins);
                            let shutdown_c = shutdown.clone();
                            tokio::spawn(async move {
                                handle_direct_ws_connection(
                                    stream,
                                    peer_addr,
                                    admissions_c,
                                    sub_c,
                                    ev_c,
                                    orig_c,
                                    shutdown_c,
                                )
                                .await;
                            });
                        }
                    }
                }
            });

            new_slots.push(ListenerSlot {
                scope: net_scope,
                addr: local_addr,
                stop_tx: Some(stop_tx),
                task,
            });
        }

        *self.listeners.lock().await = new_slots;
        Ok(candidates)
    }

    pub async fn candidates(&self) -> Vec<DirectCandidate> {
        self.listeners
            .lock()
            .await
            .iter()
            .map(|slot| DirectCandidate {
                scope: slot.scope,
                url: format!("ws://{}:{}/media", slot.addr.ip(), slot.addr.port()),
                ip: slot.addr.ip().to_string(),
                port: slot.addr.port(),
                protocol: WS_PROTOCOL_FLOW_V2.to_owned(),
            })
            .collect()
    }

    pub fn register_ticket(&self, record: DirectTicketRecord) -> Result<()> {
        let now_ms = now_epoch_ms();
        self.tickets()
            .register(record, now_ms)
            .map_err(|e| anyhow!("ticket register rejected: {e}"))
    }

    pub fn revoke_ticket_hash(&self, ticket_hash: &str) -> bool {
        self.admissions.revoke_hash(ticket_hash)
    }

    pub async fn send_control_json(&self, conn_id: &str, json: String) -> bool {
        let tx = self.admissions.lock().by_id.get(conn_id).and_then(|c| c.sender());
        if let Some(tx) = tx {
            tx.try_send(OutboundCmd::ControlJson(json)).is_ok()
        } else {
            false
        }
    }

    pub async fn broadcast_cursor_pose(&self, session_id: &str, pose: Bytes) {
        let txs: Vec<mpsc::Sender<OutboundCmd>> = {
            let guard = self.admissions.lock();
            guard
                .by_id
                .values()
                .filter(|c| c.session_id == session_id)
                .filter_map(|c| c.sender())
                .collect()
        };
        for tx in txs {
            let _ = tx.try_send(OutboundCmd::CursorPose(pose.clone()));
        }
    }

    pub async fn revoke_session(&self, session_id: &str, reason: &str) -> usize {
        self.tickets().revoke_session(session_id);
        self.admissions
            .close_matching(|c| c.session_id == session_id, 1001, reason)
            .await
    }

    pub async fn revoke_device(&self, device_grant_id: &str, reason: &str) -> usize {
        self.tickets().revoke_device(device_grant_id);
        self.admissions
            .close_matching(|c| c.device_grant_id.as_deref() == Some(device_grant_id), 4403, reason)
            .await
    }

    pub async fn active_connection_count(&self) -> usize {
        self.admissions.lock().active
    }

    pub async fn shutdown(&self) {
        let mut guard = self.listeners.lock().await;
        for mut slot in guard.drain(..) {
            if let Some(tx) = slot.stop_tx.take() {
                let _ = tx.send(());
            }
            slot.task.abort();
        }
        self.shutdown.send_replace(());
        self.tickets().clear();
        self.admissions.close_matching(|_| true, 1001, "daemon_shutdown").await;
    }
}

pub fn encode_stream_packet(packet_type: u8, payload: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(PACKET_HEADER_BYTES + payload.len());
    out.put_u8(packet_type);
    out.put_u32_le(payload.len() as u32);
    out.put_slice(payload);
    out.freeze()
}

pub fn decode_stream_packet(raw: &[u8]) -> Option<(u8, &[u8])> {
    if raw.len() < PACKET_HEADER_BYTES {
        return None;
    }
    let kind = raw[0];
    let len = u32::from_le_bytes([raw[1], raw[2], raw[3], raw[4]]) as usize;
    if raw.len() < PACKET_HEADER_BYTES + len {
        return None;
    }
    Some((kind, &raw[PACKET_HEADER_BYTES..PACKET_HEADER_BYTES + len]))
}

fn select_bind_addresses(scope: &DirectBindScope) -> Vec<(PeerNetworkScope, IpAddr)> {
    let mut addrs = Vec::new();
    if scope.bind_loopback {
        addrs.push((PeerNetworkScope::Loopback, IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }
    if scope.bind_lan || scope.bind_tailscale {
        if let Ok(ifaces) = if_addrs::get_if_addrs() {
            for iface in ifaces {
                let ip = iface.ip();
                if !ip.is_ipv4() || ip.is_loopback() {
                    continue;
                }
                match classify_ip(ip) {
                    PeerNetworkScope::Lan if scope.bind_lan && !addrs.iter().any(|(_, existing)| *existing == ip) => {
                        addrs.push((PeerNetworkScope::Lan, ip));
                    }
                    PeerNetworkScope::Tailscale
                        if scope.bind_tailscale && !addrs.iter().any(|(_, existing)| *existing == ip) =>
                    {
                        addrs.push((PeerNetworkScope::Tailscale, ip));
                    }
                    _ => {}
                }
            }
        }
    }
    addrs
}

fn is_trusted_origin(origin: Option<&str>, host_header: Option<&str>, allowed: &[String]) -> bool {
    let Some(origin) = origin else {
        return true; // Non-browser native/CLI clients
    };
    if matches!(
        origin,
        "null" | "file://" | "capacitor://localhost" | "ionic://localhost"
    ) {
        return true;
    }
    if allowed.iter().any(|a| a == origin) {
        return true;
    }
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    let Some(authority) = rest.map(|r| r.split('/').next().unwrap_or("")) else {
        return false;
    };
    if host_header.is_some_and(|h| h == authority) {
        return true;
    }
    let host_only = authority
        .strip_prefix('[')
        .and_then(|s| s.split(']').next())
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(""));
    if matches!(host_only, "127.0.0.1" | "localhost" | "::1") {
        return true;
    }
    if let Ok(ip) = host_only.parse::<IpAddr>() {
        return matches!(
            classify_ip(ip),
            PeerNetworkScope::Loopback | PeerNetworkScope::Lan | PeerNetworkScope::Tailscale
        );
    }
    false
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn handle_direct_ws_connection<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    stream: S,
    peer_addr: SocketAddr,
    admissions: Arc<Admissions>,
    subscribe_fn: StreamSubscribeFn,
    events_tx: mpsc::UnboundedSender<DirectWsEvent>,
    allowed_origins: Arc<std::sync::RwLock<Vec<String>>>,
    mut shutdown: watch::Receiver<()>,
) {
    let mut auth_result = None;
    let (close_tx, mut close_rx) = oneshot::channel();

    #[allow(clippy::result_large_err)]
    let handshake = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, mut resp: Response| {
        let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
        let host = req.headers().get("host").and_then(|v| v.to_str().ok());
        let allowed = allowed_origins.read().unwrap_or_else(|p| p.into_inner()).clone();
        if !is_trusted_origin(origin, host, &allowed) {
            return Err(reject_http(StatusCode::FORBIDDEN, "untrusted_origin"));
        }

        let mut negotiated: Option<NegotiatedProtocol> = None;
        let mut raw_ticket: Option<String> = None;
        for hv in req.headers().get_all("sec-websocket-protocol") {
            if let Ok(s) = hv.to_str() {
                for part in s.split(',').map(str::trim) {
                    if let Some(tok) = part.strip_prefix(TICKET_PROTOCOL_PREFIX) {
                        raw_ticket = Some(tok.to_owned());
                    } else if part == WS_PROTOCOL_FLOW_V2 {
                        negotiated = Some(NegotiatedProtocol::FlowV2);
                    } else if part == WS_PROTOCOL_FLOW_V1 && negotiated != Some(NegotiatedProtocol::FlowV2) {
                        negotiated = Some(NegotiatedProtocol::FlowV1);
                    } else if part == WS_PROTOCOL_LEGACY_V2 && negotiated.is_none() {
                        negotiated = Some(NegotiatedProtocol::LegacyV2);
                    }
                }
            }
        }
        let Some(proto) = negotiated else {
            return Err(reject_http(StatusCode::BAD_REQUEST, "unsupported_subprotocol"));
        };
        let Some(tok) = raw_ticket else {
            return Err(reject_http(StatusCode::UNAUTHORIZED, "missing_ticket"));
        };

        match admissions.consume(&tok, peer_addr.ip(), close_tx) {
            Ok(admission) => {
                if let Ok(val) = proto.as_str().parse() {
                    resp.headers_mut().insert("sec-websocket-protocol", val);
                }
                auth_result = Some((admission, proto));
                Ok(resp)
            }
            Err(code) => Err(reject_http(StatusCode::FORBIDDEN, code)),
        }
    });
    let ws_stream = tokio::select! {
        biased;
        _ = shutdown.changed() => return,
        Ok(_) = &mut close_rx => return,
        result = tokio::time::timeout(WRITE_TIMEOUT, handshake) => match result {
            Ok(Ok(ws)) => ws,
            Ok(Err(err)) => {
                tracing::debug!(%peer_addr, %err, "direct WS handshake rejected");
                return;
            }
            Err(_) => return,
        },
    };

    if let Some(auth) = auth_result {
        serve_direct_ws(ws_stream, auth, subscribe_fn, events_tx, close_rx).await;
    }
}

async fn serve_direct_ws<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    ws_stream: tokio_tungstenite::WebSocketStream<S>,
    (mut admission, proto): (Admission, NegotiatedProtocol),
    subscribe_fn: StreamSubscribeFn,
    events_tx: mpsc::UnboundedSender<DirectWsEvent>,
    mut close_rx: oneshot::Receiver<CloseFrame<'static>>,
) {
    let ticket = &admission.ticket;
    let conn_id = &admission.id;
    let mut caps = ticket.capabilities.clone();
    caps.transport = TransportKind::DirectWs;
    caps.supports_rmc2_v2 = proto.uses_rmc2_v2();

    let (mut ws_tx, mut ws_rx) = ws_stream.split();
    let mut early = Vec::new();
    let mut window = Window::default();
    let remaining = std::time::Duration::from_millis(ticket.expires_at_ms.saturating_sub(now_epoch_ms()));
    let mut media_sub = tokio::select! {
        biased;
        _ = &mut close_rx => return,
        _ = tokio::time::sleep(remaining.min(WRITE_TIMEOUT)) => return,
        // The SDK requests an IDR immediately on upgrade. Keep listening for
        // a subsequent close while preserving early controls in wire order.
        _ = async {
            let mut bytes = 0;
            while let Some(Ok(message)) = ws_rx.next().await {
                if message.is_close() {
                    return;
                }
                bytes += message.len();
                early.push(message);
                // Leave further data on the socket until subscription finishes.
                if early.len() >= 64 || bytes >= 64 * 1024 {
                    std::future::pending::<()>().await;
                }
            }
        } => return,
        result = async {
            let subscribe = async {
                subscribe_fn(ticket.stream_id.clone(), caps, ticket.device_grant_id.clone(), RenditionId::Primary).await
            };
            if proto.uses_flow_ack() {
                let budget = Arc::clone(&window.budget);
                MediaSubscription::with_picture_admission(
                    move |frame, ready| admit_picture(frame, proto, &budget, ready),
                    subscribe,
                ).await
            } else {
                subscribe.await
            }
        } => match result {
            Ok(sub) => sub,
            Err(err) => {
                tracing::warn!(stream_id = %ticket.stream_id, %err, "direct WS failed to subscribe stream");
                return;
            }
        },
    };

    if !admission.publish(proto, &events_tx) {
        return;
    }
    let mut ws_rx = futures_util::stream::iter(early.into_iter().map(Ok)).chain(ws_rx);
    let cmd_rx = &mut admission.commands;
    let mut bwe = BweController::new(BweConfig::default());
    let mut last_bwe = bwe.current_decision();
    let mut write = None;
    let mut media: Option<DirectWrite> = None;
    let mut deferred_control = None;
    let close_reason = loop {
        // Older SDKs coalesce two receipts, even for equal sequence numbers.
        // Keep the charged picture off the wire until the earlier Opus ACK.
        // Controls can still pass, but cannot extend the original deadline.
        if write.is_none() && media.as_ref().is_some_and(|packet| !packet.waits_for_opus(&window)) {
            write = media.take();
        }
        let deadline = window
            .deadline()
            .or_else(|| media.as_ref().map(|packet| packet.deadline.into_std()));
        tokio::select! {
            biased;
            close = &mut close_rx => {
                let Ok(frame) = close else { break "server_closed".to_owned() };
                let reason = frame.reason.to_string();
                // Preserve the close code on a writable socket. Never flush a
                // partial media packet or wait for the peer after revocation.
                if write.is_none() {
                    let _ = ws_tx.send(Message::Close(Some(frame))).now_or_never();
                }
                break reason;
            }
            _ = ack_timeout(deadline) => break "frame_ack_timeout".into(),
            result = send_direct(&mut ws_tx, &mut write) => {
                if let Err(reason) = result {
                    break reason.into();
                }
                if let Some(mut completed) = write.take() {
                    completed.flushed(&mut window);
                }
            }
            cmd = async {
                match deferred_control.take() {
                    Some(json) => Some(OutboundCmd::ControlJson(json)),
                    None => cmd_rx.recv().await,
                }
            }, if write.is_none() => {
                let packet = match cmd {
                    Some(OutboundCmd::ControlJson(json)) => encode_stream_packet_vec(PACKET_TYPE_CONTROL, json.as_bytes()),
                    Some(OutboundCmd::CursorPose(mut latest_pose)) => {
                        // Only coalesce the current burst. Keep the first
                        // interleaved control ahead of subsequent commands.
                        for _ in 0..cmd_rx.len() {
                            match cmd_rx.try_recv() {
                                Ok(OutboundCmd::CursorPose(newer)) => latest_pose = newer,
                                Ok(OutboundCmd::ControlJson(json)) => {
                                    deferred_control = Some(json);
                                    break;
                                }
                                Err(_) => break,
                            }
                        }
                        encode_stream_packet_vec(PACKET_TYPE_CURSOR_POSE, &latest_pose)
                    }
                    None => break "server_closed".into(),
                };
                write = Some(DirectWrite::new(Message::Binary(packet)));
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        handle_client_control_text(
                            &text,
                            conn_id,
                            ticket,
                            &events_tx,
                            &mut window,
                            &mut bwe,
                            &mut last_bwe,
                        );
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Some((kind, payload)) = decode_stream_packet(&bin) {
                            if kind == PACKET_TYPE_CONTROL {
                                if let Ok(text) = std::str::from_utf8(payload) {
                                    handle_client_control_text(
                                        text,
                                        conn_id,
                                        ticket,
                                        &events_tx,
                                        &mut window,
                                        &mut bwe,
                                        &mut last_bwe,
                                    );
                                }
                            } else if kind == PACKET_TYPE_CURSOR_POSE {
                                let _ = events_tx.send(DirectWsEvent::CursorPoseBinary {
                                    conn_id: conn_id.clone(),
                                    session_id: ticket.session_id.clone(),
                                    actor_id: ticket.actor_id.clone(),
                                    data: Bytes::copy_from_slice(payload),
                                });
                            }
                        } else {
                            // Raw binary cursor pose frame
                            let _ = events_tx.send(DirectWsEvent::CursorPoseBinary {
                                conn_id: conn_id.clone(),
                                session_id: ticket.session_id.clone(),
                                actor_id: ticket.actor_id.clone(),
                                data: Bytes::from(bin),
                            });
                        }
                    }
                    Some(Ok(Message::Ping(p))) if write.is_none() => {
                        // While a write is pending, tungstenite already queues
                        // the automatic pong for the next flush.
                        write = Some(DirectWrite::new(Message::Pong(p)));
                    }
                    Some(Ok(Message::Close(_))) | None => break "peer_closed".into(),
                    Some(Err(_)) => break "socket_error".into(),
                    _ => {}
                }
            }
            frame = media_sub.recv(), if write.is_none() && media.is_none() => {
                let Some(frame) = frame else { break "stream_closed".into() };
                media = encode_queued_media_frame(&frame, proto);
                if media.is_none() && proto.uses_flow_ack() && !frame.meta.codec.is_audio() {
                    // An invalid source picture cannot be charged indefinitely
                    // or followed by deltas that depend on the missing frame.
                    break "invalid_media_frame".into();
                }
            }
        }
    };

    if tracing::enabled!(tracing::Level::DEBUG) && close_reason.ends_with("_timeout") {
        let (in_flight_bytes, pending_bytes) = window.picture_bytes();
        tracing::debug!(in_flight_bytes, pending_bytes, "direct WS picture bytes at timeout");
    }
    drop(media_sub);
    drop(ws_tx);
    drop(ws_rx);
    let disconnected = DirectWsEvent::Disconnected {
        conn_id: conn_id.clone(),
        session_id: ticket.session_id.clone(),
        actor_id: ticket.actor_id.clone(),
        reason: close_reason,
    };
    drop(admission);
    let _ = events_tx.send(disconnected);
}

#[allow(clippy::too_many_arguments)]
fn handle_client_control_text(
    text: &str,
    conn_id: &str,
    ticket: &DirectTicketRecord,
    events_tx: &mpsc::UnboundedSender<DirectWsEvent>,
    window: &mut Window,
    bwe: &mut BweController,
    last_bwe: &mut BweDecision,
) {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(text) {
        let kind = val.get("type").and_then(|v| v.as_str());
        let v1 = kind == Some("stream.frame_ack");
        if v1 || kind == Some("frame_ack") {
            if let Ok(ack) = serde_json::from_value::<FrameAckMsg>(val) {
                let acknowledged = window.acknowledge(ack.frame_seq);
                if acknowledged.request_refresh {
                    let _ = events_tx.send(DirectWsEvent::KeyframeRequested {
                        session_id: ticket.session_id.clone(),
                        stream_id: ticket.stream_id.clone(),
                    });
                }
                // Flow-v1 playback limits still belong to the Host.
                if v1 {
                    let _ = events_tx.send(DirectWsEvent::ControlJson {
                        conn_id: conn_id.to_owned(),
                        session_id: ticket.session_id.clone(),
                        actor_id: ticket.actor_id.clone(),
                        device_grant_id: ticket.device_grant_id.clone(),
                        text: text.to_owned(),
                    });
                    return;
                }
                // Coalesced ACKs may carry an independent Opus sequence.
                let backlog = acknowledged
                    .last_picture
                    .zip(ack.presented_frame_seq)
                    .map(|(received, presented)| received.saturating_sub(presented));
                let decision = bwe.observe(&BweInput {
                    now_ms: now_epoch_ms(),
                    decode_ms: ack.decode_us.map(|us| f64::from(us) / 1000.0),
                    decode_queue_size: backlog,
                    display_hz: ack.display_hz,
                    had_video_since_last: acknowledged.last_picture.is_some(),
                    ..Default::default()
                });
                if decision != *last_bwe {
                    *last_bwe = decision;
                    let _ = events_tx.send(DirectWsEvent::BweUpdated {
                        conn_id: conn_id.to_owned(),
                        session_id: ticket.session_id.clone(),
                        decision,
                    });
                }
                let _ = ack.playback_fps_limit;
                return;
            }
        }
    }
    let _ = events_tx.send(DirectWsEvent::ControlJson {
        conn_id: conn_id.to_owned(),
        session_id: ticket.session_id.clone(),
        actor_id: ticket.actor_id.clone(),
        device_grant_id: ticket.device_grant_id.clone(),
        text: text.to_owned(),
    });
}

fn encode_stream_packet_vec(packet_type: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(PACKET_HEADER_BYTES + payload.len());
    out.push(packet_type);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

fn picture_bytes(frame: &MediaFrame, proto: NegotiatedProtocol) -> usize {
    let header = if proto.uses_rmc2_v2() {
        ramulus_media_core::COMPUTER_FRAME_HEADER_BYTES_V2
    } else {
        ramulus_media_core::COMPUTER_FRAME_HEADER_BYTES_V1
    };
    PACKET_HEADER_BYTES + header + frame.payload.len()
}

fn admit_picture(
    frame: &MediaFrame,
    proto: NegotiatedProtocol,
    budget: &std::sync::Mutex<window::Budget>,
    ready: bool,
) -> bool {
    let kind = if frame.meta.is_lossless_refresh() || frame.meta.is_roi_refresh() {
        Picture::Detail
    } else if frame.meta.codec.is_still_image() {
        Picture::Still
    } else if frame.meta.is_keyframe() {
        Picture::Key
    } else {
        Picture::Delta
    };
    let valid = frame.payload.len() <= ramulus_media_core::COMPUTER_FRAME_MAX_BYTES;
    budget
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .reserve(kind, picture_bytes(frame, proto), ready && valid)
}

fn encode_queued_media_frame(frame: &MediaFrame, proto: NegotiatedProtocol) -> Option<DirectWrite> {
    if frame.meta.codec == EncodedCodec::AudioPcm16 {
        return Some(DirectWrite::new(Message::Binary(encode_stream_packet_vec(
            PACKET_TYPE_AUDIO,
            &frame.payload,
        ))));
    }
    let wire = frame
        .to_framed_stream_packet(PACKET_TYPE_MEDIA, proto.uses_rmc2_v2())
        .ok()?;
    let bytes = wire.len();
    debug_assert_eq!(bytes, picture_bytes(frame, proto));
    let mut write = DirectWrite::new(Message::Binary(wire));
    if proto.uses_flow_ack() {
        write.receipt = Some(if frame.meta.codec == EncodedCodec::AudioOpus {
            Receipt::Opus(frame.meta.frame_seq)
        } else {
            Receipt::Picture(frame.meta.frame_seq, bytes)
        });
    }
    Some(write)
}

fn reject_http(status: StatusCode, body: &'static str) -> ErrorResponse {
    let mut resp = ErrorResponse::new(Some(body.to_owned()));
    *resp.status_mut() = status;
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ticket::sha256_hex;
    use ramulus_media_core::{decode_frame_header_v2, MediaFrameMeta, SubscriberHub, COMPUTER_FRAME_FLAG_KEYFRAME};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
    use tokio::time::{advance, timeout, Duration};
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, protocol::Role};
    use tokio_tungstenite::WebSocketStream;

    fn picture(seq: u32, codec: EncodedCodec, flags: u8) -> MediaFrame {
        MediaFrame::new(
            MediaFrameMeta::new_v2(codec, flags, seq, 1, 64, 64, 1, 100),
            Bytes::from_static(&[1]),
        )
        .unwrap()
    }

    fn encode_outbound_media_frame(
        frame: &MediaFrame,
        proto: NegotiatedProtocol,
        window: &mut Window,
    ) -> Option<Vec<u8>> {
        if proto.uses_flow_ack() && !frame.meta.codec.is_audio() && !admit_picture(frame, proto, &window.budget, true) {
            return None;
        }
        let mut write = encode_queued_media_frame(frame, proto)?;
        write.flushed(window);
        Some(write.message?.into_data())
    }

    fn test_ticket() -> DirectTicketRecord {
        DirectTicketRecord {
            ticket_hash: String::new(),
            session_id: "session".into(),
            stream_id: "stream".into(),
            actor_id: "actor".into(),
            device_grant_id: Some("grant".into()),
            expires_at_ms: 100,
            allow_lan: false,
            allow_tailscale: false,
            capabilities: SubscriberCapabilities {
                wants_audio_opus: true,
                ..Default::default()
            },
        }
    }

    fn register(server: &DirectWsServer, token: &str) {
        server
            .register_ticket(DirectTicketRecord {
                ticket_hash: sha256_hex(token),
                expires_at_ms: now_epoch_ms() + 30_000,
                ..test_ticket()
            })
            .unwrap();
    }

    fn handshake(server: &DirectWsServer, stream: DuplexStream) -> tokio::task::JoinHandle<()> {
        tokio::spawn(handle_direct_ws_connection(
            stream,
            "127.0.0.1:1234".parse().unwrap(),
            Arc::clone(&server.admissions),
            Arc::clone(&server.subscribe_fn),
            server.events_tx.clone(),
            Arc::clone(&server.allowed_origins),
            server.shutdown.subscribe(),
        ))
    }

    async fn upgrade(
        server: &DirectWsServer,
        token: &str,
    ) -> (WebSocketStream<DuplexStream>, tokio::task::JoinHandle<()>) {
        register(server, token);
        let (local, remote) = tokio::io::duplex(1024);
        let task = handshake(server, local);
        let mut req = "ws://localhost/media".into_client_request().unwrap();
        req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("{WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}{token}")
                .parse()
                .unwrap(),
        );
        let (peer, _) = tokio_tungstenite::client_async(req, remote).await.unwrap();
        (peer, task)
    }

    #[tokio::test(start_paused = true)]
    async fn ticket_revoke_interrupts_blocked_upgrade_before_subscription() {
        let (server, mut events) = DirectWsServer::new(Arc::new(|_, _, _, _| panic!("unexpected subscription")));
        register(&server, "blocked");
        let (local, mut peer) = tokio::io::duplex(32);
        let task = handshake(&server, local);
        let nonce = tokio_tungstenite::tungstenite::handshake::client::generate_key();
        let request = format!(
            "GET /media HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: {nonce}\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Protocol: {WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}blocked\r\n\r\n"
        );
        peer.write_all(request.as_bytes()).await.unwrap();
        // The ticket is consumed, but the upgrade response cannot fit.
        assert_eq!(peer.read_u8().await.unwrap(), b'H');
        assert_eq!(server.tickets().active_count(), 0);
        assert_eq!(server.active_connection_count().await, 0);
        assert!(server.revoke_ticket_hash(&sha256_hex("blocked")));
        timeout(Duration::from_millis(100), task).await.unwrap().unwrap();
        assert!(server.admissions.lock().by_id.is_empty());
        assert!(events.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_a_blocked_subscription_never_publishes_it_or_stops_another_viewer() {
        for cancel in ["ticket", "session", "device", "shutdown", "peer", "timeout"] {
            let hub = Arc::new(SubscriberHub::new());
            let mut survivor = hub.subscribe(SubscriberCapabilities::default(), None, RenditionId::Primary);
            let source = Arc::clone(&hub);
            let (started, mut openings) = mpsc::unbounded_channel();
            let (server, mut events) = DirectWsServer::new(Arc::new(move |_, caps, grant, rendition| {
                let sub = source.subscribe(caps, grant, rendition);
                let (release, wait) = oneshot::channel::<()>();
                started.send(release).unwrap();
                Box::pin(async move {
                    wait.await?;
                    Ok(sub)
                })
            }));
            let (mut peer, task) = upgrade(&server, "pending").await;
            let release = openings.recv().await.unwrap();
            assert_eq!(hub.subscriber_count(), 2);
            assert_eq!(server.active_connection_count().await, 0);
            if cancel == "timeout" {
                advance(WRITE_TIMEOUT).await;
            }
            timeout(Duration::from_millis(100), async {
                match cancel {
                    "ticket" => assert!(server.revoke_ticket_hash(&sha256_hex("pending"))),
                    "session" => assert_eq!(server.revoke_session("session", cancel).await, 1),
                    "device" => assert_eq!(server.revoke_device("grant", cancel).await, 1),
                    "peer" => {
                        let idr = br#"{"type":"stream.request_idr","reason":"reconnect"}"#;
                        peer.send(Message::Binary(encode_stream_packet_vec(PACKET_TYPE_CONTROL, idr)))
                            .await
                            .unwrap();
                        peer.send(Message::Close(None)).await.unwrap();
                    }
                    "shutdown" => server.shutdown().await,
                    _ => (),
                }
                task.await.unwrap();
            })
            .await
            .expect("cancelled subscription was retained");
            assert!(release.send(()).is_err());
            assert!(events.try_recv().is_err());
            assert!(server.admissions.lock().by_id.is_empty());
            assert_eq!(hub.subscriber_count(), 1);
            let png = picture(3, EncodedCodec::PngLossless, 0);
            assert_eq!(hub.dispatch(&png).delivered, 1);
            assert_eq!(survivor.recv().await, Some(png));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn revoke_on_the_final_subscription_poll_prevents_publication() {
        let hub = Arc::new(SubscriberHub::new());
        let source = Arc::clone(&hub);
        let registry = Arc::new(std::sync::OnceLock::<Arc<Admissions>>::new());
        let cancel = Arc::clone(&registry);
        let (server, mut events) = DirectWsServer::new(Arc::new(move |_, caps, grant, rendition| {
            let sub = source.subscribe(caps, grant, rendition);
            // The close branch of select has already been polled. Publication
            // must still observe this revoke when the future returns Ready.
            assert!(cancel.get().unwrap().revoke_hash(&sha256_hex("race")));
            Box::pin(async move { Ok(sub) })
        }));
        assert!(registry.set(Arc::clone(&server.admissions)).is_ok());
        let (_peer, task) = upgrade(&server, "race").await;
        timeout(Duration::from_millis(100), task).await.unwrap().unwrap();
        assert!(events.try_recv().is_err());
        assert!(server.admissions.lock().by_id.is_empty());
        assert_eq!(hub.subscriber_count(), 0);
    }

    #[test]
    fn direct_picture_window_handles_both_ack_names_and_unmetered_legacy() {
        let ticket = test_ticket();
        for (proto, ack, header) in [
            (NegotiatedProtocol::FlowV1, "stream.frame_ack", 32),
            (NegotiatedProtocol::FlowV2, "frame_ack", 64),
        ] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let mut bwe = BweController::new(BweConfig::default());
            let mut last = bwe.current_decision();
            let mut window = Window::default();
            for seq in 0..48 {
                let (codec, flags) = match seq % 3 {
                    0 => (EncodedCodec::PngLossless, COMPUTER_FRAME_FLAG_KEYFRAME),
                    1 => (EncodedCodec::H264AnnexB, COMPUTER_FRAME_FLAG_KEYFRAME),
                    _ => (
                        EncodedCodec::PngLossless,
                        ramulus_media_core::COMPUTER_FRAME_FLAG_ROI_REFRESH,
                    ),
                };
                let wire = encode_outbound_media_frame(&picture(seq, codec, flags), proto, &mut window).unwrap();
                assert_eq!(wire.len(), 5 + header + 1);
            }
            let delta = picture(48, EncodedCodec::H264AnnexB, 0);
            assert!(encode_outbound_media_frame(&delta, proto, &mut window).is_none());
            let audio = picture(305, EncodedCodec::AudioOpus, 0);
            assert!(encode_outbound_media_frame(&audio, proto, &mut window).is_some());
            let text = serde_json::json!({"type": ack, "frameSeq": 305}).to_string();
            handle_client_control_text(&text, "conn", &ticket, &tx, &mut window, &mut bwe, &mut last);
            assert!(window.deadline().is_none());
            assert!(matches!(rx.try_recv(), Ok(DirectWsEvent::KeyframeRequested { .. })));
            if proto == NegotiatedProtocol::FlowV1 {
                assert!(matches!(rx.try_recv(), Ok(DirectWsEvent::ControlJson { .. })));
            }
            assert!(encode_outbound_media_frame(&delta, proto, &mut window).is_none());
            let key = picture(49, EncodedCodec::H264AnnexB, COMPUTER_FRAME_FLAG_KEYFRAME);
            assert!(encode_outbound_media_frame(&key, proto, &mut window).is_some());
            assert!(
                encode_outbound_media_frame(&picture(50, EncodedCodec::H264AnnexB, 0), proto, &mut window).is_some()
            );
        }
        let mut legacy = Window::default();
        for seq in 0..128 {
            let png = picture(seq, EncodedCodec::PngLossless, COMPUTER_FRAME_FLAG_KEYFRAME);
            assert!(encode_outbound_media_frame(&png, NegotiatedProtocol::LegacyV2, &mut legacy).is_some());
        }
        assert!(legacy.deadline().is_none());
    }

    #[test]
    fn both_flow_protocols_keep_late_opus_ack_separate_from_png() {
        for (proto, ack) in [
            (NegotiatedProtocol::FlowV1, "stream.frame_ack"),
            (NegotiatedProtocol::FlowV2, "frame_ack"),
        ] {
            let ticket = test_ticket();
            let (tx, _rx) = mpsc::unbounded_channel();
            let mut bwe = BweController::new(BweConfig::default());
            let mut last = bwe.current_decision();
            let mut window = Window::default();
            for codec in [EncodedCodec::AudioOpus, EncodedCodec::PngLossless] {
                let packet = encode_outbound_media_frame(&picture(0, codec, 0), proto, &mut window).unwrap();
                assert_eq!(decode_stream_packet(&packet).unwrap().0, PACKET_TYPE_MEDIA);
            }
            let deadline = window.deadline().unwrap();
            let text = serde_json::json!({"type": ack, "frameSeq": 0}).to_string();
            handle_client_control_text(&text, "conn", &ticket, &tx, &mut window, &mut bwe, &mut last);
            assert_eq!(window.deadline(), Some(deadline));
            handle_client_control_text(&text, "conn", &ticket, &tx, &mut window, &mut bwe, &mut last);
            assert_eq!(window.deadline(), None);
        }
    }

    // Use the post-handshake server loop and a real WebSocket codec over a
    // bounded in-memory stream. No kernel send-buffer sizing or wall sleeps.
    struct DirectPair {
        server: DirectWsServer,
        hub: Arc<SubscriberHub>,
        events: mpsc::UnboundedReceiver<DirectWsEvent>,
        peer: WebSocketStream<DuplexStream>,
        id: String,
    }

    impl DirectPair {
        async fn open(proto: NegotiatedProtocol) -> Self {
            let hub = Arc::new(SubscriberHub::new());
            let source = Arc::clone(&hub);
            let (server, mut events) = DirectWsServer::new(Arc::new(move |_, caps, grant, rendition| {
                let sub = source.subscribe(caps, grant, rendition);
                Box::pin(async move { Ok(sub) })
            }));
            let (local, remote) = tokio::io::duplex(128);
            let socket = WebSocketStream::from_raw_socket(local, Role::Server, None).await;
            let peer = WebSocketStream::from_raw_socket(remote, Role::Client, None).await;
            register(&server, "viewer");
            let (close_tx, close_rx) = oneshot::channel();
            let admission = server
                .admissions
                .consume("viewer", Ipv4Addr::LOCALHOST.into(), close_tx)
                .unwrap();
            tokio::spawn(serve_direct_ws(
                socket,
                (admission, proto),
                Arc::clone(&server.subscribe_fn),
                server.events_tx.clone(),
                close_rx,
            ));
            let event = timeout(Duration::from_secs(1), events.recv()).await.unwrap();
            let Some(DirectWsEvent::Connected { conn_id: id, .. }) = event else {
                panic!("expected connection");
            };
            Self {
                server,
                hub,
                events,
                peer,
                id,
            }
        }

        async fn send_png(&mut self) {
            let png = picture(8, EncodedCodec::PngLossless, COMPUTER_FRAME_FLAG_KEYFRAME);
            assert_eq!(self.hub.dispatch(&png).delivered, 1);
            self.next_binary().await;
        }

        async fn next_binary(&mut self) -> Vec<u8> {
            let Some(Ok(Message::Binary(packet))) = timeout(Duration::from_secs(1), self.peer.next()).await.unwrap()
            else {
                panic!("expected binary packet");
            };
            packet
        }

        async fn queue_png_after_opus(&mut self, proto: NegotiatedProtocol) -> Vec<u8> {
            let audio = picture(102, EncodedCodec::AudioOpus, 0);
            let png = picture(102, EncodedCodec::PngLossless, 0);
            assert_eq!(self.hub.dispatch(&audio).delivered, 1);
            assert_eq!(
                self.next_binary().await,
                audio
                    .to_framed_stream_packet(PACKET_TYPE_MEDIA, proto.uses_rmc2_v2())
                    .unwrap()
            );
            assert_eq!(self.hub.dispatch(&png).delivered, 1);
            // The v0.1.5 SDK merges both receipts if the PNG arrives in this batch.
            assert!(timeout(Duration::from_millis(16), self.peer.next()).await.is_err());
            png.to_framed_stream_packet(PACKET_TYPE_MEDIA, proto.uses_rmc2_v2())
                .unwrap()
        }

        async fn block_write(&mut self) {
            let payload = serde_json::json!({"padding": "x".repeat(512)}).to_string();
            assert!(self.server.send_control_json(&self.id, payload).await);
            // Observe the first byte, then leave the rest of the packet blocked.
            let first = timeout(Duration::from_secs(1), self.peer.get_mut().read_u8())
                .await
                .unwrap();
            assert_eq!(first.unwrap(), 0x82);
            assert_eq!(self.hub.subscriber_count(), 1);
        }

        async fn expect_disconnect(&mut self, expected: &str) {
            let event = timeout(Duration::from_secs(1), self.events.recv()).await.unwrap();
            let Some(DirectWsEvent::Disconnected { conn_id, reason, .. }) = event else {
                panic!("expected disconnection");
            };
            assert_eq!(conn_id, self.id);
            assert_eq!(reason, expected);
            assert_eq!(self.server.active_connection_count().await, 0);
            assert_eq!(self.hub.subscriber_count(), 0);
            assert!(self.events.try_recv().is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn both_flow_protocols_separate_opus_and_final_png_for_batching_clients() {
        for (proto, name) in [
            (NegotiatedProtocol::FlowV1, "stream.frame_ack"),
            (NegotiatedProtocol::FlowV2, "frame_ack"),
        ] {
            let mut pair = DirectPair::open(proto).await;
            let png = pair.queue_png_after_opus(proto).await;
            let pose = Bytes::from_static(&[7; 20]);
            pair.server.broadcast_cursor_pose("session", pose.clone()).await;
            assert_eq!(
                decode_stream_packet(&pair.next_binary().await),
                Some((PACKET_TYPE_CURSOR_POSE, pose.as_ref()))
            );

            let text = serde_json::json!({"type": name, "frameSeq": 102}).to_string();
            let ack = Message::Binary(encode_stream_packet_vec(PACKET_TYPE_CONTROL, text.as_bytes()));
            pair.peer.send(ack.clone()).await.unwrap();
            assert_eq!(pair.next_binary().await, png);
            advance(Duration::from_millis(16)).await;
            pair.peer.send(ack).await.unwrap();
            // No third media packet to advance the cumulative ACK.
            assert!(timeout(Duration::from_secs(11), pair.peer.next()).await.is_err());
            pair.send_png().await;
            pair.server.shutdown().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn other_picture_sequences_and_legacy_clients_do_not_wait_for_opus() {
        for (proto, seq) in [(NegotiatedProtocol::FlowV2, 7), (NegotiatedProtocol::LegacyV2, 8)] {
            let mut pair = DirectPair::open(proto).await;
            let opus = picture(seq, EncodedCodec::AudioOpus, 0);
            assert_eq!(pair.hub.dispatch(&opus).delivered, 1);
            pair.next_binary().await;
            pair.send_png().await;
            pair.server.shutdown().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn missing_opus_or_png_ack_keeps_the_original_deadline() {
        let proto = NegotiatedProtocol::FlowV2;
        for ack in [101, 102] {
            let mut pair = DirectPair::open(proto).await;
            let start = tokio::time::Instant::now();
            let png = pair.queue_png_after_opus(proto).await;
            advance(Duration::from_secs(4)).await;
            let text = serde_json::json!({"type": "frame_ack", "frameSeq": ack}).to_string();
            pair.peer.send(Message::Text(text)).await.unwrap();
            if ack == 102 {
                assert_eq!(pair.next_binary().await, png);
            } else {
                assert!(timeout(Duration::from_secs(1), pair.peer.next()).await.is_err());
            }
            advance(WRITE_TIMEOUT - start.elapsed()).await;
            pair.expect_disconnect("frame_ack_timeout").await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn blocked_writer_limits_queued_and_sent_pictures_without_throttling_a_second_viewer() {
        const MIB: usize = 1024 * 1024;
        for proto in [NegotiatedProtocol::FlowV1, NegotiatedProtocol::FlowV2] {
            let mut pair = DirectPair::open(proto).await;
            pair.send_png().await;
            pair.block_write().await;
            let mut fast = pair
                .hub
                .subscribe(SubscriberCapabilities::default(), None, RenditionId::Primary);
            let png = EncodedCodec::PngLossless;
            let video = EncodedCodec::H264AnnexB;
            let key = COMPUTER_FRAME_FLAG_KEYFRAME;
            let detail = ramulus_media_core::COMPUTER_FRAME_FLAG_ROI_REFRESH;
            let initial = picture_bytes(&picture(8, png, key), proto);
            let overhead = initial - 1;
            let mut charged = initial;
            for (seq, codec, flags, bytes, accepted) in [
                (9, png, detail, MIB / 2, true),
                (10, png, key, MIB + MIB / 2, true),
                (11, video, key, 2 * MIB - initial, true),
                (12, png, key, initial, false),
                (13, video, 0, initial, false),
                (14, video, key, MIB / 2 + 1, false),
                (15, video, key, MIB / 2, true),
                (16, video, key, initial, false),
            ] {
                let frame =
                    MediaFrame::new(picture(seq, codec, flags).meta, Bytes::from(vec![0; bytes - overhead])).unwrap();
                let report = pair.hub.dispatch(&frame);
                assert_eq!(report.delivered, 1 + usize::from(accepted), "seq={seq}");
                assert_eq!(report.dropped, usize::from(!accepted));
                assert_eq!(fast.recv().await, Some(frame));
                if accepted {
                    charged += bytes;
                }
            }
            assert_eq!(charged, 4 * MIB + MIB / 2);
            drop(fast);
            pair.server.shutdown().await;
            pair.expect_disconnect("daemon_shutdown").await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn one_large_picture_keeps_its_credit_until_flush_and_ack() {
        let hub = Arc::new(SubscriberHub::new());
        let mut window = Window::default();
        let budget = Arc::clone(&window.budget);
        let proto = NegotiatedProtocol::FlowV2;
        let mut sub = MediaSubscription::with_picture_admission(
            move |frame, ready| admit_picture(frame, proto, &budget, ready),
            async { Ok(hub.subscribe(SubscriberCapabilities::default(), None, RenditionId::Primary)) },
        )
        .await
        .unwrap();
        let png = picture(0, EncodedCodec::PngLossless, 0);
        let large = MediaFrame::new(
            png.meta,
            Bytes::from(vec![0; ramulus_media_core::COMPUTER_FRAME_MAX_BYTES]),
        )
        .unwrap();
        let next = picture(1, EncodedCodec::PngLossless, 0);
        let bytes = picture_bytes(&large, proto);
        window.opus_sent(0);
        assert_eq!(hub.dispatch(&large).delivered, 1);
        assert_eq!(hub.dispatch(&next).dropped, 1);
        assert_eq!(window.picture_bytes(), (0, bytes));
        let mut write = encode_queued_media_frame(&sub.recv().await.unwrap(), proto).unwrap();
        assert!(write.waits_for_opus(&window));
        assert!(window.acknowledge(0).last_picture.is_none());
        assert!(!write.waits_for_opus(&window));
        assert_eq!(window.picture_bytes(), (0, bytes));
        assert!(window.acknowledge(0).last_picture.is_none());
        assert_eq!(hub.dispatch(&next).dropped, 1);
        assert_eq!(window.picture_bytes(), (0, bytes));
        write.flushed(&mut window);
        assert_eq!(window.picture_bytes(), (bytes, 0));
        assert_eq!(hub.dispatch(&next).dropped, 1);
        assert_eq!(window.acknowledge(0).last_picture, Some(0));
        assert_eq!(window.picture_bytes(), (0, 0));
        assert_eq!(hub.dispatch(&next).delivered, 1);
        let weak = Arc::downgrade(&window.budget);
        drop(window);
        drop(sub);
        assert!(weak.upgrade().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn queue_gap_requests_one_key_on_ack_and_resumes_at_the_key() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
        let video = EncodedCodec::H264AnnexB;
        // No yield before overflow. The direct subscriber has 16 video slots.
        for seq in 0..16 {
            let flags = if seq == 0 { COMPUTER_FRAME_FLAG_KEYFRAME } else { 0 };
            assert_eq!(pair.hub.dispatch(&picture(seq, video, flags)).delivered, 1);
        }
        assert_eq!(pair.hub.dispatch(&picture(16, video, 0)).dropped, 1);
        for seq in 0..16 {
            let packet = timeout(Duration::from_secs(1), pair.peer.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_data();
            let (_, payload) = decode_stream_packet(&packet).unwrap();
            assert_eq!(decode_frame_header_v2(payload).unwrap().frame_seq, seq);
        }
        assert_eq!(pair.hub.dispatch(&picture(17, video, 0)).delivered, 0);
        pair.peer
            .send(Message::Text(r#"{"type":"frame_ack","frameSeq":15}"#.into()))
            .await
            .unwrap();
        let event = timeout(Duration::from_secs(1), pair.events.recv()).await.unwrap();
        assert!(matches!(event, Some(DirectWsEvent::KeyframeRequested { .. })));
        assert_eq!(pair.hub.dispatch(&picture(18, video, 0)).delivered, 0);
        assert_eq!(
            pair.hub
                .dispatch(&picture(19, video, COMPUTER_FRAME_FLAG_KEYFRAME))
                .delivered,
            1
        );
        assert_eq!(pair.hub.dispatch(&picture(20, video, 0)).delivered, 1);
        for seq in [19, 20] {
            let packet = timeout(Duration::from_secs(1), pair.peer.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_data();
            let (_, payload) = decode_stream_packet(&packet).unwrap();
            assert_eq!(decode_frame_header_v2(payload).unwrap().frame_seq, seq);
        }
        pair.server.shutdown().await;
    }

    #[tokio::test(start_paused = true)]
    async fn revoking_an_active_ticket_interrupts_a_write_without_stopping_the_shared_stream() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
        pair.block_write().await;
        let (mut survivor, task) = upgrade(&pair.server, "survivor").await;
        let event = timeout(Duration::from_secs(1), pair.events.recv()).await.unwrap();
        assert!(
            matches!(event, Some(DirectWsEvent::Connected { ticket_hash, .. }) if ticket_hash == sha256_hex("survivor"))
        );
        assert_eq!(pair.server.active_connection_count().await, 2);
        let hash = sha256_hex("viewer");
        assert!(pair.server.revoke_ticket_hash(&hash));
        assert!(!pair.server.revoke_ticket_hash(&hash));
        let event = timeout(Duration::from_millis(100), pair.events.recv()).await.unwrap();
        assert!(matches!(event, Some(DirectWsEvent::Disconnected { reason, .. }) if reason == "ticket_revoked"));
        assert_eq!(pair.server.active_connection_count().await, 1);
        let png = picture(4, EncodedCodec::PngLossless, 0);
        assert_eq!(pair.hub.dispatch(&png).delivered, 1);
        let packet = timeout(Duration::from_secs(1), survivor.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            packet.into_data(),
            png.to_framed_stream_packet(PACKET_TYPE_MEDIA, true).unwrap()
        );
        pair.server.shutdown().await;
        task.await.unwrap();
        assert_eq!(pair.server.active_connection_count().await, 0);
        assert_eq!(pair.hub.subscriber_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn empty_picture_window_times_out_only_a_pending_write() {
        for proto in [NegotiatedProtocol::FlowV2, NegotiatedProtocol::LegacyV2] {
            let mut pair = DirectPair::open(proto).await;
            advance(WRITE_TIMEOUT * 2).await;
            pair.block_write().await;
            advance(WRITE_TIMEOUT - Duration::from_secs(1)).await;
            assert_eq!(pair.hub.subscriber_count(), 1);
            advance(Duration::from_secs(1)).await;
            pair.expect_disconnect("write_timeout").await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn last_picture_ack_during_blocked_write_does_not_restart_timeout() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV1).await;
        pair.send_png().await;
        pair.block_write().await;
        advance(Duration::from_secs(4)).await;
        let ack = r#"{"type":"stream.frame_ack","frameSeq":8}"#;
        pair.peer.send(Message::Text(ack.into())).await.unwrap();
        let event = timeout(Duration::from_secs(1), pair.events.recv()).await.unwrap();
        assert!(matches!(event, Some(DirectWsEvent::ControlJson { text, .. }) if text == ack));
        advance(WRITE_TIMEOUT - Duration::from_secs(4)).await;
        pair.expect_disconnect("write_timeout").await;
    }

    #[tokio::test(start_paused = true)]
    async fn oldest_picture_deadline_interrupts_a_later_blocked_write() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
        pair.send_png().await;
        advance(Duration::from_secs(4)).await;
        pair.block_write().await;
        advance(Duration::from_secs(6)).await;
        pair.expect_disconnect("frame_ack_timeout").await;
    }

    #[tokio::test(start_paused = true)]
    async fn interrupted_write_resumes_once_in_cursor_and_control_order() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
        let first = serde_json::json!({"padding": "x".repeat(512)}).to_string();
        let pose = Bytes::from_static(&[7; 20]);
        pair.server.broadcast_cursor_pose("session", pose.clone()).await;
        assert!(pair.server.send_control_json(&pair.id, first.clone()).await);
        assert!(pair.server.send_control_json(&pair.id, "{}".into()).await);
        // The padded control cannot fit in the pipe. Interrupt its flush
        // with an inbound event before the peer starts draining the stream.
        pair.peer
            .send(Message::Text(r#"{"type":"stream.ping"}"#.into()))
            .await
            .unwrap();
        let event = timeout(Duration::from_secs(1), pair.events.recv()).await.unwrap();
        assert!(matches!(event, Some(DirectWsEvent::ControlJson { .. })));
        for (kind, body) in [
            (PACKET_TYPE_CURSOR_POSE, pose.as_ref()),
            (PACKET_TYPE_CONTROL, first.as_bytes()),
            (PACKET_TYPE_CONTROL, b"{}".as_slice()),
        ] {
            let packet = timeout(Duration::from_secs(1), pair.peer.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(decode_stream_packet(&packet.into_data()), Some((kind, body)));
        }
        pair.server.shutdown().await;
        pair.expect_disconnect("daemon_shutdown").await;
    }

    #[tokio::test(start_paused = true)]
    async fn revoke_and_shutdown_interrupt_blocked_write_with_full_queue() {
        for reason in ["session_revoked", "device_revoked", "daemon_shutdown"] {
            let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
            pair.block_write().await;
            for _ in 0..64 {
                assert!(pair.server.send_control_json(&pair.id, "{}".into()).await);
            }
            assert!(!pair.server.send_control_json(&pair.id, "{}".into()).await);
            timeout(Duration::from_millis(100), async {
                match reason {
                    "session_revoked" => assert_eq!(pair.server.revoke_session("session", reason).await, 1),
                    "device_revoked" => assert_eq!(pair.server.revoke_device("grant", reason).await, 1),
                    _ => pair.server.shutdown().await,
                }
            })
            .await
            .expect("revocation must not wait for the write timeout");
            assert_eq!(pair.hub.subscriber_count(), 0);
            pair.expect_disconnect(reason).await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn peer_close_interrupts_a_blocked_control_write() {
        let mut pair = DirectPair::open(NegotiatedProtocol::FlowV2).await;
        pair.block_write().await;
        pair.peer.send(Message::Close(None)).await.unwrap();
        pair.expect_disconnect("peer_closed").await;
    }

    #[tokio::test]
    async fn direct_picture_deadline_wakes_without_a_new_frame() {
        let now = std::time::Instant::now();
        let mut window = Window::default();
        assert!(window.budget.lock().unwrap().reserve(Picture::Still, 39, true));
        window.sent(1, 39, now - std::time::Duration::from_secs(30));
        tokio::time::timeout(std::time::Duration::from_millis(100), ack_timeout(window.deadline()))
            .await
            .expect("stalled acknowledgments must wake the idle loop");
    }

    #[tokio::test]
    async fn direct_ws_delivers_rmc2_v2_frames_handles_flow_v2_ack_and_revokes_instantly() {
        let hub = Arc::new(SubscriberHub::new());
        let hub_clone = Arc::clone(&hub);
        let sub_fn: StreamSubscribeFn = Arc::new(move |_stream_id, caps, grant_id, rendition| {
            let h = Arc::clone(&hub_clone);
            Box::pin(async move { Ok(h.subscribe(caps, grant_id, rendition)) })
        });

        let (server, mut events) = DirectWsServer::new(sub_fn);
        let candidates = server
            .configure(DirectBindScope {
                bind_loopback: true,
                bind_lan: false,
                bind_tailscale: false,
                allowed_origins: vec![],
                port: 0,
            })
            .await
            .expect("configure loopback");
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].scope, PeerNetworkScope::Loopback);

        let raw_ticket = "one-time-direct-ws-secret";
        server
            .register_ticket(DirectTicketRecord {
                ticket_hash: sha256_hex(raw_ticket),
                session_id: "sess-direct-1".into(),
                stream_id: "stream-1".into(),
                actor_id: "device-ipad".into(),
                device_grant_id: Some("grant-ipad-1".into()),
                expires_at_ms: now_epoch_ms() + 30_000,
                allow_lan: false,
                allow_tailscale: false,
                capabilities: SubscriberCapabilities::default(),
            })
            .unwrap();

        let mut req = candidates[0].url.clone().into_client_request().unwrap();
        req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("{WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}{raw_ticket}")
                .parse()
                .unwrap(),
        );
        let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.expect("connect direct WS");
        assert_eq!(
            resp.headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok()),
            Some(WS_PROTOCOL_FLOW_V2)
        );

        // Wait for Connected event
        let conn_id = match tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap()
        {
            DirectWsEvent::Connected {
                conn_id,
                ticket_hash,
                scope,
                ..
            } => {
                assert_eq!(ticket_hash, sha256_hex(raw_ticket));
                assert_eq!(scope, PeerNetworkScope::Loopback);
                conn_id
            }
            other => panic!("unexpected event: {other:?}"),
        };

        // Replay of the same single-use ticket must be rejected!
        let mut replay_req = candidates[0].url.clone().into_client_request().unwrap();
        replay_req.headers_mut().insert(
            "sec-websocket-protocol",
            format!("{WS_PROTOCOL_FLOW_V2}, {TICKET_PROTOCOL_PREFIX}{raw_ticket}")
                .parse()
                .unwrap(),
        );
        assert!(
            tokio_tungstenite::connect_async(replay_req).await.is_err(),
            "replayed ticket must fail"
        );

        // Dispatch zero-copy RMC2 v2 keyframe through SubscriberHub -> client receives it
        let mut meta = MediaFrameMeta::new_v2(
            EncodedCodec::H264AnnexB,
            COMPUTER_FRAME_FLAG_KEYFRAME,
            7,
            2,
            1728,
            1080,
            64,
            123_456,
        );
        meta.generation = 3;
        meta.base_frame_seq = 7;
        let frame = MediaFrame::new(meta, Bytes::from(vec![0xAB; 64])).unwrap();
        hub.dispatch(&frame);

        let msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let bin = msg.into_data();
        let (pkt_type, payload) = decode_stream_packet(&bin).expect("valid stream packet");
        assert_eq!(pkt_type, PACKET_TYPE_MEDIA);
        let decoded = decode_frame_header_v2(payload).expect("valid RMC2 v2 header");
        assert_eq!(decoded.frame_seq, 7);
        assert_eq!(decoded.generation, 3);
        assert_eq!(decoded.width, 1728);

        // Client sends dual frame_ack + control ping; server replies over control packet
        ws.send(Message::Text(
            r#"{"type":"frame_ack","frameSeq":7,"presentedFrameSeq":7,"decodeUs":1800,"displayHz":120}"#.into(),
        ))
        .await
        .unwrap();
        ws.send(Message::Text(r#"{"type":"stream.ping","id":9}"#.into()))
            .await
            .unwrap();

        match tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .unwrap()
            .unwrap()
        {
            DirectWsEvent::ControlJson { text, .. } => {
                assert!(text.contains("\"stream.ping\""));
            }
            other => panic!("expected ControlJson, got {other:?}"),
        }

        assert!(
            server
                .send_control_json(&conn_id, r#"{"type":"stream.pong","id":9}"#.into())
                .await
        );
        let pong = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let pong_data = pong.into_data();
        let (kind, body) = decode_stream_packet(&pong_data).unwrap();
        assert_eq!(kind, PACKET_TYPE_CONTROL);
        assert_eq!(body, br#"{"type":"stream.pong","id":9}"#);

        // Revoking device disconnects socket immediately with Close 4403
        let closed = server.revoke_device("grant-ipad-1", "device_revoked").await;
        assert_eq!(closed, 1);
        let close_msg = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(close_msg, Message::Close(Some(cf)) if u16::from(cf.code) == 4403));

        server.shutdown().await;
    }
}
