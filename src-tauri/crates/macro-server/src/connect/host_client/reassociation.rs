//! Return to work of a restored space, once its owner confirmed a new instance.
//! See `docs/macro-server/spaces.md`.
//!
//! The relay must show that every former instance stopped. Until then the hold
//! stays, whatever the host answers. Nothing here restarts a former run: the
//! mandates stay revoked and the connections wait for the owner.
//!
//! For replacement the offline host verifies its own nonce and the relay signature.
use super::{bind_request, check_bound, exchange, ActiveOwner, Owner, INVALID, OFFLINE, SOCKET};
use crate::{
    connect::{
        association::Associated,
        association_store::{record_restored, AssociationError, Outcome},
        canonical::millis,
        ensure, hpke,
        https::HttpsRelay,
        identity::{Binding, Usage},
        keys,
        producer::Clock,
        sealed::SealedSuite,
        session::{RelayOrigin, SigningKey},
        store::SpaceInstanceStore,
        Check, Code,
    },
    policy::PolicyGate,
    recovery::{held_instances, FormerInstance, FormerStop, StopProof},
    store::SpaceStore,
};
use serde_json::json;
use std::{fmt, future::Future, path::Path};

/// The service is stopped and the caller owns its exclusive space lock.
/// An interrupted acknowledgement can be repeated after reopening the space.
pub async fn withdraw(store: &SpaceStore) -> Result<(), AssociationError> {
    let owner = ActiveOwner::discover(store.space().context().space_id()).await?;
    let (_, binding) = SpaceInstanceStore::resume(store, &owner.origin, &owner.instance_id).await?;
    ensure(
        binding.usage == Usage::Personal
            && binding.machine_id == owner.machine_id
            && binding.machine_signing_public_key == owner.public_key,
        "identity_mismatch",
    )?;
    let (key, _) = keys::load(store, Some(&binding), hpke::Suite::import).await?;
    let relay = HttpsRelay::new(owner.origin).map_err(|_| OFFLINE)?;
    withdraw_with(store, &relay, &key, &binding).await
}

pub(crate) async fn withdraw_with(
    store: &SpaceStore,
    relay: &HttpsRelay,
    key: &SigningKey,
    binding: &Binding,
) -> Result<(), AssociationError> {
    let before = relay.revocation(key, binding, false).await?;
    let revoked = match before {
        FormerState::Active => return Err(Code("proof_refused").into()),
        FormerState::Revoked { at_ms } => at_ms,
        FormerState::Acknowledged { revoked_at_ms, .. } => revoked_at_ms,
    };
    crate::recovery::withdraw(store)
        .await
        .map_err(AssociationError::Recovery)?;
    let after = relay.revocation(key, binding, true).await?;
    ensure(
        matches!(after, FormerState::Acknowledged { revoked_at_ms, .. } if revoked_at_ms == revoked),
        "proof_refused",
    )?;
    Ok(())
}

/// What the relay knows of one former instance. Every instant is its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormerState {
    Active,
    /// Revoked for good, but its server did not confirm that it stopped.
    Revoked {
        at_ms: i64,
    },
    /// Its server confirmed, with the key of the instance, that it stopped.
    Acknowledged {
        revoked_at_ms: i64,
        at_ms: i64,
    },
}

/// One answer of the relay, read at once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayState {
    pub observed_at_ms: i64,
    /// Current rights of the new instance.
    pub account_id: String,
    pub instance_id: String,
    pub rights_generation: i64,
    pub rights_validated_at_ms: i64,
    /// Exactly the requested instances, in the same order.
    pub former: Vec<(String, FormerState)>,
}

/// Reads what the relay attests about a restored space.
///
/// An implementation asks the configured relay **during the call**, over its
/// authenticated connection, and refuses any field that it does not know. An
/// answer kept from another call, or handed over by someone else, proves nothing.
pub trait RecoveryRelay {
    /// State of the `former` instances, asked by the new one with its own key.
    fn state(
        &self,
        key: &SigningKey,
        new: &Binding,
        former: &[FormerInstance],
    ) -> impl Future<Output = Check<RelayState>>;

    /// Bytes for the host, which alone decides whether they attest that `former`
    /// is revoked and that the new instance replaces it.
    fn replacement(
        &self,
        key: &SigningKey,
        new: &Binding,
        former: &str,
    ) -> impl Future<Output = Check<Vec<u8>>>;
}

/// Why a restored space does not return to work.
#[derive(Debug)]
pub enum ResumeError {
    /// The space stays exactly as it was, on hold if it was. The host may already
    /// know the new instance: repeat the call with the same association.
    Refused(AssociationError),
    /// The association is recorded and the hold ended, but the host did not
    /// confirm that it started the space. Repeat the call.
    Unbound(Code),
}

impl ResumeError {
    /// Stable code, from the space contract or from the Connect contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Refused(error) => error.code(),
            Self::Unbound(code) => code.as_str(),
        }
    }
}

impl fmt::Display for ResumeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(error) => error.fmt(f),
            Self::Unbound(_) => {
                f.write_str("the association is recorded, but the host did not start the space")
            }
        }
    }
}

impl std::error::Error for ResumeError {}

impl<E: Into<AssociationError>> From<E> for ResumeError {
    fn from(error: E) -> Self {
        Self::Refused(error.into())
    }
}

/// End the hold of a restored space with its new, confirmed association.
///
/// 1. Check the keys of the space against the association.
/// 2. On the machine that already knew this space, have the host replace the
///    revoked instance, then read the identity again from the host.
/// 3. Ask the relay about every former instance, and check its answer.
/// 4. End the hold and record the association in one transaction.
/// 5. Release the space, then have the host start it.
///
/// `store` must be the only owner of the lock. It is closed in every case.
/// Repeating a successful call changes nothing. The caller keeps `associated`
/// until then: it exists only in memory, and Connect does not give it again.
pub async fn resume<H: SealedSuite>(
    store: SpaceStore,
    associated: &Associated,
    relay: &impl RecoveryRelay,
    clock: &impl Clock,
    import: impl FnOnce(&[u8; 32]) -> Check<H>,
) -> Result<Outcome, ResumeError> {
    let gate = match PolicyGate::new(store.space()) {
        Ok(gate) => gate,
        Err(error) => {
            store.close().await;
            return Err(error.into());
        }
    };
    let host = HostSocket {
        path: Path::new(SOCKET),
        uid: 0,
    };
    resume_under(gate, host, store, associated, relay, clock, import).await
}

/// Only the tests give another host than that of the installation.
#[derive(Clone, Copy)]
pub(crate) struct HostSocket<'a> {
    pub(crate) path: &'a Path,
    pub(crate) uid: u32,
}

pub(crate) async fn resume_under<H: SealedSuite>(
    gate: PolicyGate,
    host: HostSocket<'_>,
    store: SpaceStore,
    associated: &Associated,
    relay: &impl RecoveryRelay,
    clock: &impl Clock,
    import: impl FnOnce(&[u8; 32]) -> Check<H>,
) -> Result<Outcome, ResumeError> {
    let recorded = record(&gate, host, &store, associated, relay, clock, import).await;
    let released = super::release(store).await;
    let outcome = recorded?;
    released.map_err(ResumeError::Unbound)?;
    // Also after a replacement: the host could not start a space locked here.
    let binding = associated.binding();
    exchange(host.path, host.uid, bind_request(binding))
        .await
        .and_then(|result| check_bound(&result, binding))
        .map_err(ResumeError::Unbound)?;
    Ok(outcome)
}

/// Same transaction as `resume`, keeping the lock between attempts.
pub(super) async fn record_installed<H: SealedSuite>(
    store: &SpaceStore,
    associated: &Associated,
    relay: &impl RecoveryRelay,
    clock: &impl Clock,
    import: impl FnOnce(&[u8; 32]) -> Check<H>,
) -> Result<Outcome, AssociationError> {
    let gate = PolicyGate::new(store.space())?;
    let host = HostSocket {
        path: Path::new(SOCKET),
        uid: 0,
    };
    record(&gate, host, store, associated, relay, clock, import).await
}

async fn record<H: SealedSuite>(
    gate: &PolicyGate,
    host: HostSocket<'_>,
    store: &SpaceStore,
    associated: &Associated,
    relay: &impl RecoveryRelay,
    clock: &impl Clock,
    import: impl FnOnce(&[u8; 32]) -> Check<H>,
) -> Result<Outcome, AssociationError> {
    let binding = associated.binding();
    ensure(binding.usage == Usage::Personal, "capability_unavailable")?;
    let former = held_instances(store)
        .await
        .map_err(AssociationError::Recovery)?;
    // Without these keys, the new instance could never open a session.
    let known = former.is_none().then_some(binding);
    let (key, suite) = keys::load(store, known, import).await?;
    ensure(
        key.public_key() == binding.instance_signing_public_key
            && suite.public_key() == binding.instance_encryption_public_key,
        "identity_mismatch",
    )?;
    let origin = identify(host, store, associated, &key, relay, former.as_deref()).await?;
    let stops = match &former {
        // An earlier call already ended the hold.
        None => Vec::new(),
        Some(former) => {
            // Another relay or account must not learn these identifiers.
            ensure(
                former.iter().all(|item| {
                    item.relay_origin == origin.as_str() && item.account_id == binding.account_id
                }),
                "identity_mismatch",
            )?;
            let state = relay.state(&key, binding, former).await?;
            check_stops(&origin, associated, former, &state)?
        }
    };
    record_restored(store, gate, &origin, associated, &stops, clock.now()).await
}

/// Have the host know the new instance, unless it waits for a first one. Return
/// the relay that the host configured.
async fn identify(
    host: HostSocket<'_>,
    store: &SpaceStore,
    associated: &Associated,
    key: &SigningKey,
    relay: &impl RecoveryRelay,
    held: Option<&[FormerInstance]>,
) -> Result<RelayOrigin, AssociationError> {
    let binding = associated.binding();
    let space_id = store.space().context().space_id();
    let read = async || exchange(host.path, host.uid, json!({"op":"space.self"})).await;
    let same_machine = |machine_id: &str, public_key: &str| {
        ensure(
            binding.space_id == space_id.as_str()
                && binding.machine_id == machine_id
                && binding.machine_signing_public_key == public_key,
            "identity_mismatch",
        )
    };
    let known = read().await?;
    if known["state"] == "associating" {
        let owner = Owner::from_host(space_id, known)?;
        same_machine(&owner.machine_id, &owner.public_key)?;
        return Ok(owner.origin);
    }
    let owner = ActiveOwner::from_host(space_id, known)?;
    same_machine(&owner.machine_id, &owner.public_key)?;
    if owner.instance_id == binding.instance_id {
        return Ok(owner.origin);
    }
    let former = held.ok_or(Code("already_associated"))?;
    if !former
        .iter()
        .any(|item| item.instance_id == owner.instance_id)
    {
        // The host may have committed a replacement before the previous
        // process stopped, or the database may have been unreadable. Never
        // assume that an instance absent from the restoration stopped here.
        let extra = [FormerInstance {
            instance_id: owner.instance_id.clone(),
            relay_origin: owner.origin.as_str().into(),
            account_id: binding.account_id.clone(),
            may_still_run: true,
        }];
        let state = relay.state(key, binding, &extra).await?;
        if !check_stops(&owner.origin, associated, &extra, &state)?
            .iter()
            .any(|stop| stop.covers(&extra[0]))
        {
            return Err(AssociationError::Recovery(
                crate::recovery::RecoveryError::FormerServerActive,
            ));
        }
    }
    let proof = relay.replacement(key, binding, &owner.instance_id).await?;
    let replaced = owner.replace_at(host.path, host.uid, binding, &proof).await;
    // The answer may be lost after the replacement. Only the host can tell.
    let lost = match replaced {
        Ok(()) => INVALID,
        Err(code @ (OFFLINE | INVALID)) => code,
        Err(code) => return Err(code.into()),
    };
    let current = ActiveOwner::from_host(space_id, read().await?)?;
    same_machine(&current.machine_id, &current.public_key)?;
    if current.instance_id != binding.instance_id || current.origin != owner.origin {
        return Err(lost.into());
    }
    Ok(current.origin)
}

/// Keep what the answer proves about the former instances. One that is still
/// active gives no proof, and the release itself then refuses.
///
/// Only instants of the relay are compared with each other.
pub(crate) fn check_stops(
    origin: &RelayOrigin,
    associated: &Associated,
    former: &[FormerInstance],
    state: &RelayState,
) -> Check<Vec<FormerStop>> {
    let binding = associated.binding();
    ensure(
        state.account_id == binding.account_id && state.instance_id == binding.instance_id,
        "identity_mismatch",
    )?;
    let recorded = millis(&associated.receipt().recorded_at)?;
    ensure(
        state.rights_generation == associated.rights().generation
            && state.rights_validated_at_ms == recorded,
        "operation_conflict",
    )?;
    let asked = former.iter().map(|item| &item.instance_id);
    ensure(
        asked.eq(state.former.iter().map(|(instance_id, _)| instance_id))
            // An older answer would precede the new instance.
            && state.observed_at_ms >= recorded,
        "validation_failed",
    )?;
    let mut stops = Vec::new();
    for (instance_id, former) in &state.former {
        let past = |at_ms: i64| at_ms > 0 && at_ms <= state.observed_at_ms;
        let proof = match *former {
            FormerState::Active => continue,
            FormerState::Revoked { at_ms } if past(at_ms) => StopProof::Revoked {
                revoked_at_ms: at_ms,
                observed_at_ms: state.observed_at_ms,
            },
            FormerState::Acknowledged {
                revoked_at_ms,
                at_ms,
            } if past(revoked_at_ms) && past(at_ms) && revoked_at_ms <= at_ms => {
                StopProof::Acknowledged
            }
            _ => return Err(Code("validation_failed")),
        };
        stops.push(FormerStop {
            relay_origin: origin.as_str().to_owned(),
            instance_id: instance_id.clone(),
            proof,
        });
    }
    Ok(stops)
}

#[cfg(test)]
pub(crate) mod tests;
