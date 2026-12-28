// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Keep a ticket addressable while the upgrade, subscription and socket are live.
//! No registry lock crosses an await, including on the synchronous revoke RPC.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};

use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};

use super::{
    now_epoch_ms, DirectTicketRecord, DirectWsEvent, NegotiatedProtocol, OutboundCmd, PeerNetworkScope, TicketRegistry,
};

pub(super) struct Connection {
    pub session_id: String,
    pub device_grant_id: Option<String>,
    tx: mpsc::Sender<OutboundCmd>,
    close: Option<oneshot::Sender<CloseFrame<'static>>>,
    published: bool,
}

impl Connection {
    fn cancel(&mut self, code: u16, reason: &str) -> bool {
        let Some(close) = self.close.take() else { return false };
        close
            .send(CloseFrame {
                code: CloseCode::from(code),
                reason: reason.to_owned().into(),
            })
            .is_ok()
    }

    pub fn sender(&self) -> Option<mpsc::Sender<OutboundCmd>> {
        (self.published && self.close.is_some()).then(|| self.tx.clone())
    }
}

#[derive(Default)]
pub(super) struct Connections {
    pub by_id: HashMap<String, Connection>,
    by_hash: HashMap<String, String>,
    pub active: usize,
}

#[derive(Default)]
pub(super) struct Admissions {
    pub tickets: Arc<TicketRegistry>,
    connections: Mutex<Connections>,
}

pub(super) struct Admission {
    registry: Arc<Admissions>,
    pub id: String,
    pub ticket: DirectTicketRecord,
    scope: PeerNetworkScope,
    pub commands: mpsc::Receiver<OutboundCmd>,
}

impl Admissions {
    pub fn lock(&self) -> std::sync::MutexGuard<'_, Connections> {
        self.connections.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn consume(
        self: &Arc<Self>,
        raw: &str,
        peer: IpAddr,
        close: oneshot::Sender<CloseFrame<'static>>,
    ) -> Result<Admission, &'static str> {
        // The Host can consume its fallback route at any point, including
        // while the HTTP upgrade response is still blocked on the socket.
        let mut registry = self.lock();
        let (ticket, scope) = self.tickets.consume_atomic(raw, peer, now_epoch_ms())?;
        if registry.by_hash.contains_key(&ticket.ticket_hash) {
            return Err("ticket_invalid_or_consumed");
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, commands) = mpsc::channel(64);
        registry.by_hash.insert(ticket.ticket_hash.clone(), id.clone());
        registry.by_id.insert(
            id.clone(),
            Connection {
                session_id: ticket.session_id.clone(),
                device_grant_id: ticket.device_grant_id.clone(),
                tx,
                close: Some(close),
                published: false,
            },
        );
        Ok(Admission {
            registry: Arc::clone(self),
            id,
            ticket,
            scope,
            commands,
        })
    }

    pub fn revoke_hash(&self, hash: &str) -> bool {
        let mut registry = self.lock();
        let removed = self.tickets.revoke_hash(hash);
        let Some(id) = registry.by_hash.get(hash).cloned() else {
            return removed;
        };
        registry
            .by_id
            .get_mut(&id)
            .is_some_and(|c| c.cancel(1001, "ticket_revoked"))
            || removed
    }

    pub async fn close_matching(&self, matches: impl Fn(&Connection) -> bool, code: u16, reason: &str) -> usize {
        // Keep cancelling entries discoverable until drop. A concurrent
        // session/device stop must also wait for an earlier ticket revoke.
        let mut signalled = 0;
        let closing: Vec<_> = {
            let mut registry = self.lock();
            registry
                .by_id
                .values_mut()
                .filter(|c| matches(c))
                .map(|c| {
                    signalled += usize::from(c.cancel(code, reason));
                    c.tx.clone()
                })
                .collect()
        };
        for tx in closing {
            tx.closed().await;
        }
        signalled
    }
}

impl Admission {
    pub fn publish(&self, proto: NegotiatedProtocol, events: &mpsc::UnboundedSender<DirectWsEvent>) -> bool {
        let mut registry = self.registry.lock();
        let Some(entry) = registry.by_id.get_mut(&self.id) else {
            return false;
        };
        if entry.close.is_none() || self.ticket.expires_at_ms <= now_epoch_ms() {
            return false;
        }
        if events
            .send(DirectWsEvent::Connected {
                conn_id: self.id.clone(),
                ticket_hash: self.ticket.ticket_hash.clone(),
                session_id: self.ticket.session_id.clone(),
                actor_id: self.ticket.actor_id.clone(),
                device_grant_id: self.ticket.device_grant_id.clone(),
                scope: self.scope,
                protocol: proto.as_str().to_owned(),
            })
            .is_err()
        {
            return false;
        }
        entry.published = true;
        registry.active += 1;
        true
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        let mut registry = self.registry.lock();
        registry.by_hash.remove(&self.ticket.ticket_hash);
        if registry.by_id.remove(&self.id).is_some_and(|c| c.published) {
            registry.active -= 1;
        }
        // The command receiver drops after this guard. A waiting stop
        // then observes the registry and subscription cleanup together.
    }
}
