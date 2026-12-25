//! Listening part of the host service.
//!
//! The host handles one request at a time, because each one may change `host.db`
//! and the machine. Connections are read and answered beside it. A slow or
//! silent client therefore never holds the host, and one space cannot take the
//! place of the others.
use super::{
    local::{receive, refusal, respond, Received},
    Host, HostError, RelayVerifier, System, UIDS,
};
use crate::{
    connect::{producer::Clock, session::RelayOrigin},
    identity::ServerSpaceId,
};
use std::{
    collections::HashMap,
    future::{poll_fn, Future},
    io,
    pin::pin,
    sync::{Arc, Mutex, PoisonError},
    task::Poll,
    time::Duration,
};
use tokio::{
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::{interval_at, Instant, MissedTickBehavior},
};

#[cfg(test)]
mod tests;

/// Open connections of one UID, from its acceptance to the end of its answer.
const CONNECTIONS_PER_UID: usize = 4;

/// Pause between two searches for spaces to purge. The date itself is recorded.
const PURGE_PERIOD: Duration = Duration::from_secs(60 * 60);

/// Connections in progress, by UID.
#[derive(Clone, Default)]
struct Connections(Arc<Mutex<HashMap<u32, usize>>>);

impl Connections {
    fn admit(&self, uid: u32) -> Option<Slot> {
        let mut open = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let count = open.entry(uid).or_default();
        if *count >= CONNECTIONS_PER_UID {
            return None;
        }
        *count += 1;
        Some(Slot {
            connections: self.clone(),
            uid,
        })
    }
}

/// Released when the connection ends, however it ends.
struct Slot {
    connections: Connections,
    uid: u32,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut open = self
            .connections
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = open.get_mut(&self.uid) {
            *count -= 1;
            if *count == 0 {
                open.remove(&self.uid);
            }
        }
    }
}

type Pending = (UnixStream, Slot, Received);

enum Event {
    Stop,
    Purge,
    Received(Option<Pending>),
    Accepted(io::Result<UnixStream>),
}

/// Accounts that may talk to the host at all. The host then checks their rights.
fn is_known(uid: u32) -> bool {
    uid == 0 || UIDS.contains(&uid)
}

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// Serve the local commands until `stop`. Call [`Self::resume`] first.
    ///
    /// A request that already reached the host is finished and answered before
    /// the return. The others are closed without an answer and changed nothing.
    /// An error means that the listener no longer works.
    ///
    /// The withdrawn spaces whose retention ends meanwhile are purged between two
    /// requests. `attention` receives those that fail, and the next pass tries again.
    ///
    /// A change may wait for the unit of the calling space to be ready. **A space
    /// must therefore notify systemd before its first request**, or both would
    /// wait for each other until the start timeout of the unit.
    pub async fn serve_requests(
        &mut self,
        listener: &UnixListener,
        origin: &RelayOrigin,
        clock: &impl Clock,
        stop: impl Future<Output = ()>,
        attention: impl FnMut(Option<ServerSpaceId>, HostError),
    ) -> io::Result<()> {
        let known = (is_known, PURGE_PERIOD);
        self.serve_known(listener, origin, clock, stop, known, attention)
            .await
    }

    async fn serve_known(
        &mut self,
        listener: &UnixListener,
        origin: &RelayOrigin,
        clock: &impl Clock,
        stop: impl Future<Output = ()>,
        (known, period): (impl Fn(u32) -> bool, Duration),
        mut attention: impl FnMut(Option<ServerSpaceId>, HostError),
    ) -> io::Result<()> {
        let connections = Connections::default();
        // Dropping the set of readers closes their connections.
        let mut readers: JoinSet<Option<Pending>> = JoinSet::new();
        let mut answers: JoinSet<()> = JoinSet::new();
        let mut stop = pin!(stop);
        // `resume` has just purged what was due.
        let mut purge = interval_at(Instant::now() + period, period);
        purge.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let result = loop {
            let event = poll_fn(|cx| {
                if stop.as_mut().poll(cx).is_ready() {
                    return Poll::Ready(Event::Stop);
                }
                if purge.poll_tick(cx).is_ready() {
                    return Poll::Ready(Event::Purge);
                }
                while let Poll::Ready(Some(_)) = answers.poll_join_next(cx) {}
                if let Poll::Ready(Some(read)) = readers.poll_join_next(cx) {
                    return Poll::Ready(Event::Received(read.ok().flatten()));
                }
                listener
                    .poll_accept(cx)
                    .map(|accepted| Event::Accepted(accepted.map(|(stream, _)| stream)))
            })
            .await;
            match event {
                Event::Stop => break Ok(()),
                Event::Purge => match self.purge_due(clock.now()).await {
                    Ok(failures) => {
                        for (space, error) in failures {
                            attention(Some(space), error);
                        }
                    }
                    Err(error) => attention(None, error),
                },
                // The client was too slow or left before the end of its request.
                Event::Received(None) => {}
                Event::Received(Some((mut stream, slot, received))) => {
                    let response = self.answer(received, origin, clock).await;
                    answers.spawn(async move {
                        // Without the answer, the client repeats its request.
                        let _ = respond(&mut stream, &response).await;
                        drop(slot);
                    });
                }
                Event::Accepted(Ok(mut stream)) => {
                    let Ok(peer) = stream.peer_cred() else {
                        continue;
                    };
                    let slot = if known(peer.uid()) {
                        connections.admit(peer.uid()).ok_or("HOST_BUSY")
                    } else {
                        Err("FORBIDDEN")
                    };
                    match slot {
                        Ok(slot) => {
                            readers.spawn(async move {
                                let received = receive(&mut stream).await.ok()?;
                                Some((stream, slot, received))
                            });
                        }
                        // Nothing is read, and nothing waits for this client.
                        Err(code) => {
                            let _ = stream.try_write(format!("{}\n", refusal(code)).as_bytes());
                        }
                    }
                }
                Event::Accepted(Err(error))
                    if matches!(
                        error.kind(),
                        io::ErrorKind::ConnectionAborted | io::ErrorKind::Interrupted
                    ) => {}
                // systemd keeps the socket and starts the service again.
                Event::Accepted(Err(error)) => break Err(error),
            }
        };
        drop(readers);
        // Each answer has its own deadline.
        while answers.join_next().await.is_some() {}
        result
    }
}
