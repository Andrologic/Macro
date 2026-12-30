//! First association of the owner's space, from the offer to the start of its
//! service by the host. See `docs/macro-server/association.md`.
//!
//! The offer and the secret of its link only live in this process. A new run
//! therefore creates another offer, unless the space already recorded its
//! instance: it then only asks the host for the binding that is missing.
use super::{call, reassociation, ActiveOwner, Owner, INVALID, OFFLINE};
use crate::{
    connect::{
        association::{Associated, PendingOffer},
        association_store::AssociationError,
        canonical::timestamp,
        ensure,
        identity::Binding,
        keys,
        producer::Clock,
        service::Composition,
        session::Secret,
        store::SpaceInstanceStore,
        transport::{RelayReply, RelayRequest, RelayTransport, Route, TransportError},
        Check, Code, OFFER_MS,
    },
    error::SpaceError,
    host::Kind,
    policy::{AdmissionError, ClosedReason, PolicyGate},
    recovery::{held_instances, RecoveryError},
    store::{ConnectSecret, SpaceStore},
};
use serde_json::{json, Value};
use std::{
    fmt,
    sync::{Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{sleep, Instant},
};
use zeroize::Zeroizing;

#[cfg(not(test))]
const PAUSE: Duration = Duration::from_secs(1);
#[cfg(test)]
const PAUSE: Duration = Duration::from_millis(5);
const LONGEST_PAUSE: Duration = Duration::from_secs(30);
/// How long a requested stop waits for the instance that the relay may already
/// have created. Below `TimeoutStopSec` of `macro-server-setup`.
const SETTLE: Duration = Duration::from_secs(60);
/// The binding can be repeated. The host may be starting another unit.
const BIND_ATTEMPTS: u32 = 5;

/// New encryption pair of the space: public key in base64url, then private key.
pub type EncryptionKeys = (String, Zeroizing<[u8; 32]>);

/// What the person who runs the command should see.
#[derive(Debug)]
pub enum Event {
    /// The relay holds the offer. **The link contains its secret**: show it, and
    /// never write it to a journal.
    Link {
        url: String,
        expires_at: String,
        offer_sha256: String,
    },
    /// The new instance is confirmed but cannot start yet.
    Waiting(&'static str),
    /// The relay no longer answers, or answers again.
    Relay(Check),
    /// A confirmation was refused. The offer still waits for another one.
    Rejected(Code),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Associated,
    /// The instance was already recorded. No offer was created.
    Resumed,
}

/// Why the space is not associated, and what remains of the attempt.
#[derive(Debug)]
pub enum AssociateError {
    /// Refused before any confirmation. No instance exists.
    Refused(AssociationError),
    /// Nobody confirmed the offer in time, or it was closed.
    Expired,
    /// Stopped on request before any confirmation.
    Interrupted,
    /// The relay may have created an instance that this space did not record.
    Unsettled(&'static str),
    /// The space recorded its instance, but the host did not bind it. The next
    /// run finishes the association without another link.
    Unbound(Code),
}

impl AssociateError {
    /// Stable code, from the space contract or from the Connect contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Refused(error) => error.code(),
            Self::Expired => "association_expired",
            Self::Interrupted => "association_interrupted",
            Self::Unsettled(code) => code,
            Self::Unbound(code) => code.as_str(),
        }
    }
}

impl fmt::Display for AssociateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Refused(error) => return error.fmt(f),
            Self::Expired => "the link expired or was closed without a valid confirmation",
            Self::Interrupted => "stopped before any confirmation, and the link is now useless",
            Self::Unsettled(_) => {
                "Macro Connect may have created an instance that this server did not record. \
                 Revoke it there before another attempt"
            }
            Self::Unbound(_) => {
                "the association is recorded, but the host did not start the space. Run the \
                 command again to finish, without a new link"
            }
        })
    }
}

impl std::error::Error for AssociateError {}

impl<E: Into<AssociationError>> From<E> for AssociateError {
    fn from(error: E) -> Self {
        Self::Refused(error.into())
    }
}

/// What must still reach the storage or the host.
enum Ready {
    Confirmed(Owner, Box<Associated>),
    Recorded(Owner, Box<Binding>),
}

/// Associate the space, or finish an association that was already recorded.
///
/// `store` must be the only owner of the lock: it is released before the host is
/// asked to bind the space, because the host then starts the service. Setting
/// `stop` ends the wait for a confirmation. Once one was accepted, the attempt
/// goes on until its result is known, for one minute at most.
pub async fn associate(
    store: SpaceStore,
    label: &str,
    clock: &impl Clock,
    composition: &impl Composition,
    keys: impl FnOnce() -> Check<EncryptionKeys>,
    stop: watch::Receiver<bool>,
    observe: impl Fn(Event),
) -> Result<Outcome, AssociateError> {
    let ready = match prepare(
        &store,
        Offer::First(label),
        clock,
        composition,
        keys,
        stop,
        observe,
    )
    .await
    {
        Ok(ready) => ready,
        Err(error) => {
            store.close().await;
            return Err(error);
        }
    };
    let (owner, binding, outcome) = match ready {
        Ready::Confirmed(owner, associated) => {
            let recorded = owner.record(&store, &associated, clock).await;
            if let Err(error) = recorded {
                store.close().await;
                return Err(AssociateError::Unsettled(error.code()));
            }
            (owner, associated.binding().clone(), Outcome::Associated)
        }
        Ready::Recorded(owner, binding) => (owner, *binding, Outcome::Resumed),
    };
    start(store, owner, binding, outcome).await
}

async fn start(
    store: SpaceStore,
    owner: Owner,
    binding: Binding,
    outcome: Outcome,
) -> Result<Outcome, AssociateError> {
    super::release(store)
        .await
        .map_err(AssociateError::Unbound)?;
    let mut attempt = 1;
    loop {
        match owner.confirm(&binding).await {
            Ok(()) => return Ok(outcome),
            // The answer was lost, or the host is busy.
            Err(OFFLINE | INVALID) if attempt < BIND_ATTEMPTS => {
                sleep(PAUSE * 2).await;
                attempt += 1;
            }
            Err(code) => return Err(AssociateError::Unbound(code)),
        }
    }
}

enum Offer<'a> {
    First(&'a str),
    Restored(&'a str),
}

/// Keep the confirmed association and the exclusive lock while waiting for
/// withdrawal. A retry reads fresh evidence, never submits another offer.
pub async fn resume(
    store: SpaceStore,
    label: &str,
    clock: &impl Clock,
    composition: &impl Composition,
    keys: impl FnOnce() -> Check<EncryptionKeys>,
    mut stop: watch::Receiver<bool>,
    observe: impl Fn(Event),
) -> Result<Outcome, AssociateError> {
    let ready = prepare(
        &store,
        Offer::Restored(label),
        clock,
        composition,
        keys,
        stop.clone(),
        &observe,
    )
    .await;
    let (owner, associated) = match ready {
        Ok(Ready::Recorded(owner, binding)) => {
            return start(store, owner, *binding, Outcome::Resumed).await
        }
        Ok(Ready::Confirmed(owner, associated)) => (owner, associated),
        Err(error) => {
            store.close().await;
            return Err(error);
        }
    };
    let relay = match crate::connect::https::HttpsRelay::new(owner.origin.clone()) {
        Ok(relay) => relay,
        Err(_) => {
            store.close().await;
            return Err(AssociateError::Unsettled("unavailable"));
        }
    };
    loop {
        let result = reassociation::record_installed(&store, &associated, &relay, clock, |key| {
            composition.import(key)
        })
        .await;
        let error = match result {
            Ok(_) => {
                return start(
                    store,
                    owner,
                    associated.binding().clone(),
                    Outcome::Associated,
                )
                .await
            }
            Err(error) => error,
        };
        if !matches!(
            error,
            AssociationError::Recovery(RecoveryError::FormerServerActive)
                | AssociationError::Refused(OFFLINE)
        ) {
            store.close().await;
            return Err(AssociateError::Unsettled(error.code()));
        }
        observe(Event::Waiting(error.code()));
        tokio::select! {
            _ = stop.wait_for(|stop| *stop) => {
                store.close().await;
                return Err(AssociateError::Unsettled(error.code()));
            }
            () = sleep(Duration::from_secs(10)) => {}
        }
    }
}

async fn prepare(
    store: &SpaceStore,
    offer: Offer<'_>,
    clock: &impl Clock,
    composition: &impl Composition,
    keys: impl FnOnce() -> Check<EncryptionKeys>,
    mut stop: watch::Receiver<bool>,
    observe: impl Fn(Event),
) -> Result<Ready, AssociateError> {
    let space_id = store.space().context().space_id();
    let known = call(json!({"op":"space.self"})).await?;
    let (owner, bound) = if known["state"] == "associating" {
        (Owner::from_host(space_id, known)?, None)
    } else {
        // Bound by an earlier run whose answer was lost.
        let active = ActiveOwner::from_host(space_id, known)?;
        let owner = Owner {
            machine_id: active.machine_id,
            public_key: active.public_key,
            origin: active.origin,
            space_id: active.space_id,
        };
        (owner, Some(active.instance_id))
    };
    let (hold, recorded): (String, Option<String>) =
        sqlx::query_as("SELECT hold, instance_id FROM server_space WHERE singleton = 1")
            .fetch_one(store.pool())
            .await
            .map_err(SpaceError::from)?;
    let mut replacement = None;
    let label = match offer {
        Offer::First(_) if hold == "restore" => return Err(AdmissionError::Held.into()),
        Offer::First(label) => label,
        Offer::Restored(label) => {
            if let Some(former) = held_instances(store)
                .await
                .map_err(AssociationError::Recovery)?
            {
                if let Some(old) = &bound {
                    let policy = PolicyGate::new(store.space())?.storage()?;
                    let account = policy.account().ok_or(Code("identity_mismatch"))?;
                    ensure(
                        policy.closed().is_none()
                            && account.relay_origin == owner.origin.as_str()
                            && former
                                .iter()
                                .all(|item| item.account_id == account.account_id),
                        "identity_mismatch",
                    )?;
                    replacement = Some(old.clone());
                }
                ensure(
                    former.len() <= 32
                        && former
                            .iter()
                            .all(|item| item.relay_origin == owner.origin.as_str()),
                    "identity_mismatch",
                )?;
            } else {
                ensure(recorded.is_some(), "identity_mismatch")?;
            }
            label
        }
    };
    if let Some(instance) = recorded {
        ensure(
            bound.is_none_or(|bound| bound == instance),
            "already_associated",
        )?;
        let (_, binding) = SpaceInstanceStore::resume(store, &owner.origin, &instance).await?;
        owner.check(&binding)?;
        return Ok(Ready::Recorded(owner, Box::new(binding)));
    }
    ensure(bound == replacement, "already_associated")?;
    // For the same reason, check now what `record_association` will require.
    let policy = PolicyGate::new(store.space())?.storage()?;
    ensure(policy.kind() == Kind::Owner, "identity_mismatch")?;
    ensure(
        if replacement.is_some() {
            policy.closed().is_none()
        } else {
            policy.closed() == Some(ClosedReason::AssociationRequired)
        },
        "already_associated",
    )?;

    // No earlier offer can still be answered: its secret is lost. The relay never
    // accepts the keys of a revoked instance again, so each offer has new ones.
    let relay = composition.relay(&owner.origin)?;
    let (public_key, private_key) = keys()?;
    store
        .set_connect_secret(ConnectSecret::InstanceKey, None)
        .await?;
    let signing = keys::initialize(store, &private_key).await?;
    drop(private_key);

    let issued_at = clock.now();
    let deadline = issued_at + OFFER_MS;
    let expires_at = timestamp(deadline)?;
    let offer = json!({
        "association_id": format!("association-{}", Secret::generate()?.expose()),
        "machine": { "machine_id": owner.machine_id, "label": label,
            "signing_public_key": owner.public_key,
            "platform": "ubuntu-24.04", "architecture": std::env::consts::ARCH },
        "space": { "space_id": space_id.as_str(), "usage": "personal",
            "signing_public_key": signing.public_key(), "encryption_public_key": public_key },
        "issued_at": timestamp(issued_at)?, "expires_at": expires_at,
    });
    let mut pending = PendingOffer::new(offer, Secret::generate()?)?;
    let session = tokio::select! {
        biased;
        _ = stop.wait_for(|stop| *stop) => return Err(AssociateError::Interrupted),
        session = owner.register_for(&relay, clock, &pending, &signing, replacement.as_deref()) => session?,
    };
    observe(Event::Link {
        // The query and the path reach the relay. The fragment never does.
        url: format!("{}/#{}", owner.origin.as_str(), pending.fragment()),
        expires_at,
        offer_sha256: pending.subject().offer_sha256,
    });

    let relay = Watched {
        inner: relay,
        stop: stop.clone(),
        progress: Mutex::default(),
    };
    let (mut reachable, mut delay) = (true, PAUSE);
    let mut stopped: Option<Instant> = None;
    let associated = loop {
        let answer = session.poll(&relay, &mut pending, clock).await;
        let progress = relay.take();
        let expired = clock.now() >= deadline;
        let code = match answer {
            Ok(Some(associated)) => break associated,
            Ok(None) => None,
            Err(code) => Some(code),
        };
        if progress.may_exist {
            let stopping = *stop.borrow();
            let since = stopping.then(|| *stopped.get_or_insert_with(Instant::now));
            let settle = match code {
                None => true,
                Some(code) if code == OFFLINE => true,
                // The device sent something else meanwhile. Its first request
                // is still the one that counts.
                Some(Code("association_used")) => true,
                // The clock of the relay is slightly ahead of this one.
                Some(Code("association_expired")) => progress.decision == Decision::Answered,
                Some(_) => false,
            };
            if !settle || expired || since.is_some_and(|since| since.elapsed() >= SETTLE) {
                let code = code.unwrap_or(OFFLINE);
                return Err(AssociateError::Unsettled(code.as_str()));
            }
        } else {
            if *stop.borrow() {
                return Err(AssociateError::Interrupted);
            }
            match (code, progress.decision) {
                // Including the refusal that follows too many wrong proofs.
                (Some(Code("association_expired" | "unauthorized")), Decision::None)
                | (Some(Code("association_expired")), Decision::Rejected) => {
                    return Err(AssociateError::Expired)
                }
                _ if expired => return Err(AssociateError::Expired),
                (Some(code), Decision::Rejected) => observe(Event::Rejected(code)),
                (None, _) => {}
                (Some(code), _) if code == OFFLINE => {}
                // Among others, the relay refused to create the instance.
                (Some(code), _) => return Err(code.into()),
            }
        }
        let answers = code != Some(OFFLINE);
        if answers != reachable {
            reachable = answers;
            observe(Event::Relay(if answers { Ok(()) } else { Err(OFFLINE) }));
        }
        delay = if answers {
            PAUSE
        } else {
            (delay * 2).min(LONGEST_PAUSE)
        };
        if stopped.is_some() {
            sleep(PAUSE).await;
        } else {
            tokio::select! {
                _ = stop.wait_for(|stop| *stop) => {}
                () = sleep(delay) => {}
            }
        }
    };
    Ok(Ready::Confirmed(owner, Box::new(associated)))
}

/// Last thing that the space told the relay during one poll.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Decision {
    #[default]
    None,
    /// The proof was wrong. Connect creates nothing.
    Rejected,
    /// The relay answered the acceptance with a success.
    Answered,
    /// The relay answered the acceptance with a refusal.
    Refused,
    Lost,
}

#[derive(Debug, Default, Clone, Copy)]
struct Progress {
    decision: Decision,
    /// Kept from one poll to the next: a later refusal, for instance of the
    /// expired session, proves nothing about an acceptance whose answer was lost.
    may_exist: bool,
}

/// Relay whose wait can be stopped, but never the answer to a confirmation.
struct Watched<T> {
    inner: T,
    stop: watch::Receiver<bool>,
    progress: Mutex<Progress>,
}

impl<T> Watched<T> {
    fn progress(&self) -> std::sync::MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Progress of the poll that just ended.
    fn take(&self) -> Progress {
        let mut progress = self.progress();
        let last = *progress;
        progress.decision = Decision::None;
        last
    }

    fn decided(&self, decision: Decision) {
        let mut progress = self.progress();
        progress.decision = decision;
        progress.may_exist |= matches!(decision, Decision::Answered | Decision::Lost);
    }
}

impl<T: RelayTransport + Sync> RelayTransport for Watched<T> {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        match request.route {
            Route::OfferPoll { .. } if !self.progress().may_exist => {
                let mut stop = self.stop.clone();
                tokio::select! {
                    biased;
                    // No decision was sent, so a delivery lost here has no effect.
                    _ = stop.wait_for(|stop| *stop) => Err(TransportError::Interrupted),
                    reply = self.inner.send(request) => reply,
                }
            }
            Route::OfferDecision { .. } => {
                let body: Value = serde_json::from_slice(request.body).unwrap_or_default();
                let accepted = body["accepted"] != false;
                let reply = self.inner.send(request).await;
                self.decided(match &reply {
                    _ if !accepted => Decision::Rejected,
                    // The request certainly did not leave.
                    Err(TransportError::Offline) => Decision::None,
                    Err(TransportError::Interrupted) => Decision::Lost,
                    Ok(reply) => match reply.status {
                        200..=299 => Decision::Answered,
                        400..=428 | 430..=499 => Decision::Refused,
                        _ => Decision::Lost,
                    },
                });
                reply
            }
            _ => self.inner.send(request).await,
        }
    }
}

#[cfg(test)]
pub(super) mod tests;
