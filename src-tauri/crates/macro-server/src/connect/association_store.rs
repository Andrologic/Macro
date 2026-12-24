//! Recording of a confirmed association in the database of its space.
//!
//! The association, the first device and the receipt are written in one
//! transaction, or not at all. **No command calls this module yet.**
use super::{
    association::Associated,
    canonical::{millis, untyped},
    ensure,
    identity::Usage,
    receipt::Receipt,
    rights::reserved,
    session::RelayOrigin,
    Code,
};
use crate::{
    error::SpaceError,
    host::{Account, Kind},
    policy::{AdmissionError, ClosedReason, Policy, PolicyGate},
    recovery::{release_in, FormerStop, Reassociation, RecoveryError},
    store::SpaceStore,
};
use sqlx::SqliteConnection;
use std::fmt;

/// Effect of a successful call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Recorded,
    /// The same association was already recorded. Nothing was written, and the
    /// rights of the device may have changed since.
    Existing,
}

/// Why an association is not recorded. Nothing was written, unless the commit
/// itself failed: repeat the call to learn its outcome.
#[derive(Debug)]
pub enum AssociationError {
    /// The host, the hold of a restored space or SQLite refused.
    Space(AdmissionError),
    /// The confirmation does not suit this space.
    Refused(Code),
    /// The hold of a restored space cannot end.
    Recovery(RecoveryError),
}

impl AssociationError {
    /// Stable code, from the space contract or from the Connect contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Space(error) => error.code(),
            Self::Refused(code) => code.as_str(),
            Self::Recovery(error) => error.code(),
        }
    }
}

impl fmt::Display for AssociationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Space(error) => error.fmt(f),
            Self::Refused(code) => code.fmt(f),
            Self::Recovery(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for AssociationError {}

impl<E: Into<AdmissionError>> From<E> for AssociationError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

impl From<Code> for AssociationError {
    fn from(code: Code) -> Self {
        Self::Refused(code)
    }
}

/// What the host says of the space.
struct HostView {
    kind: Kind,
    account: Option<Account>,
    closed: Option<ClosedReason>,
}

impl From<Policy> for HostView {
    fn from(policy: Policy) -> Self {
        Self {
            kind: policy.kind(),
            account: policy.account().cloned(),
            closed: policy.closed(),
        }
    }
}

/// Record a confirmed association, its first device and its receipt.
///
/// The space must be waiting for its first association, both here and for the
/// host. A restored space stays on hold and is refused, see [`record_restored`].
/// Repeating a call changes nothing.
///
/// This admits no departure. The caller must then have the host bind the space,
/// which checks that the account and the instance are unique on the machine.
///
/// What this function cannot verify, and the caller must guarantee:
/// - the offer was built from the `MachineId` and the key given by the host, and
///   from the keys that this space keeps;
/// - the answer given to `PendingOffer::complete` was authenticated as coming
///   from `origin`, the relay configured on this server;
/// - `now` is the current time, in milliseconds since the Unix epoch.
pub async fn record_association(
    space: &SpaceStore,
    origin: &RelayOrigin,
    associated: &Associated,
    now: i64,
) -> Result<Outcome, AssociationError> {
    let gate = PolicyGate::new(space.space())?;
    record(space, origin, associated, now, || {
        gate.storage().map(HostView::from)
    })
    .await
}

/// `host` reads the policy. It is called under the write lock of SQLite.
async fn record(
    space: &SpaceStore,
    origin: &RelayOrigin,
    associated: &Associated,
    now: i64,
    host: impl FnOnce() -> Result<HostView, AdmissionError>,
) -> Result<Outcome, AssociationError> {
    let mut tx = space.pool().begin_with("BEGIN IMMEDIATE").await?;
    let outcome = record_in(&mut tx, space, origin, associated, now, host).await?;
    tx.commit().await?;
    Ok(outcome)
}

/// End the hold of a restored space and record its new association, both or
/// neither. A stop can therefore never leave a space that is free to work but
/// knows no device, or one whose receipt is lost.
///
/// `stops` must come from the relay, read just before this call: see
/// [`super::host_client::reassociation`]. The guarantees that
/// [`record_association`] expects from its caller also apply. The connections and
/// the mandates of the restored space stay unusable.
pub(super) async fn record_restored(
    space: &SpaceStore,
    gate: &PolicyGate,
    origin: &RelayOrigin,
    associated: &Associated,
    stops: &[FormerStop],
    now: i64,
) -> Result<Outcome, AssociationError> {
    let association = Reassociation {
        relay_origin: origin.as_str().to_owned(),
        account_id: associated.binding.account_id.clone(),
        instance_id: associated.binding.instance_id.clone(),
        rights_generation: associated.rights.generation,
        rights_validated_at_ms: millis(&associated.receipt.recorded_at)?,
    };
    let mut tx = space.pool().begin_with("BEGIN IMMEDIATE").await?;
    release_in(&mut tx, &association, stops)
        .await
        .map_err(AssociationError::Recovery)?;
    let host = || gate.storage().map(HostView::from);
    let outcome = record_in(&mut tx, space, origin, associated, now, host).await?;
    tx.commit().await?;
    Ok(outcome)
}

/// The caller holds the write lock, and rolls back after a refusal.
async fn record_in(
    tx: &mut SqliteConnection,
    space: &SpaceStore,
    origin: &RelayOrigin,
    associated: &Associated,
    now: i64,
    host: impl FnOnce() -> Result<HostView, AdmissionError>,
) -> Result<Outcome, AssociationError> {
    let Associated {
        binding,
        rights,
        device_key,
        receipt,
    } = associated;
    let (space_id, hold, clock_floor): (String, String, i64) = sqlx::query_as(
        "SELECT space_id, hold, clock_floor_ms FROM server_space WHERE singleton = 1",
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(SpaceError::ForeignDatabase)?;
    if space_id != space.space().context().space_id().as_str() {
        return Err(SpaceError::ForeignDatabase.into());
    }
    ensure(binding.space_id == space_id, "identity_mismatch")?;

    let host = host()?;
    let usage = match host.kind {
        Kind::Owner => Usage::Personal,
        Kind::Guest => Usage::Invited,
    };
    ensure(binding.usage == usage, "identity_mismatch")?;
    let account = Account {
        relay_origin: origin.as_str().to_owned(),
        account_id: binding.account_id.clone(),
    };
    // Only an owner that the host has not bound yet has no account.
    if host.account.is_some_and(|known| known != account) {
        return Err(AdmissionError::AccountMismatch.into());
    }
    let excessive = |permission| reserved(usage, permission);
    ensure(
        !rights.permissions.iter().copied().any(excessive),
        "forbidden",
    )?;
    if hold == "restore" {
        return Err(AdmissionError::Held.into());
    }

    let (free, same): (bool, bool) = sqlx::query_as(
        "SELECT relay_origin IS NULL AND account_id IS NULL AND instance_id IS NULL,
                relay_origin IS ? AND account_id IS ? AND instance_id IS ?
         FROM server_space WHERE singleton = 1",
    )
    .bind(&account.relay_origin)
    .bind(&account.account_id)
    .bind(&binding.instance_id)
    .fetch_one(&mut *tx)
    .await?;
    let first = hold == "association" && free;
    ensure(first || (hold == "none" && same), "already_associated")?;
    if let Some(stored) = find_receipt(tx, receipt, &binding.instance_id).await? {
        // The digest of the parameters covers the key of the device.
        ensure(same && stored == *receipt, "operation_conflict")?;
        return Ok(Outcome::Existing);
    }
    let used: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM server_devices WHERE instance_id = ?1)
             OR EXISTS (SELECT 1 FROM server_connect_receipts WHERE instance_id = ?1)",
    )
    .bind(&binding.instance_id)
    .fetch_one(&mut *tx)
    .await?;
    ensure(!used, "operation_conflict")?;

    let validated_at = millis(&receipt.recorded_at)?;
    if first {
        // Otherwise the host already bound an instance, that this database lost.
        ensure(
            host.closed == Some(ClosedReason::AssociationRequired),
            "already_associated",
        )?;
        // Rights validated in the future would last longer than 24 hours.
        let now = now.max(clock_floor);
        ensure((1..=now).contains(&validated_at), "clock_untrusted")?;
        sqlx::query(
            "UPDATE server_space
             SET hold = 'none', relay_origin = ?, account_id = ?, instance_id = ?,
                 rights_generation = ?, rights_validated_at_ms = ?, clock_floor_ms = ?
             WHERE singleton = 1",
        )
        .bind(&account.relay_origin)
        .bind(&account.account_id)
        .bind(&binding.instance_id)
        .bind(rights.generation)
        .bind(validated_at)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    } else {
        // release_in recorded the scope and lifetime before the device.
        // Never attach a different grant to that validation.
        let matches: bool = sqlx::query_scalar(
            "SELECT rights_generation = ? AND rights_validated_at_ms IS ?
             FROM server_space WHERE singleton = 1",
        )
        .bind(rights.generation)
        .bind(validated_at)
        .fetch_one(&mut *tx)
        .await?;
        ensure(matches, "operation_conflict")?;
    }
    // Connect granted these rights itself, so they are already published.
    sqlx::query(
        "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
             published_generation, permissions_json, encryption_key)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)",
    )
    .bind(&binding.instance_id)
    .bind(&rights.session_id)
    .bind(&rights.device_id)
    .bind(rights.generation)
    .bind(untyped(&rights.permissions)?.to_string())
    .bind(device_key)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO server_connect_receipts (instance_id, operation_id, receipt_json)
         VALUES (?, ?, ?)",
    )
    .bind(&binding.instance_id)
    .bind(&receipt.operation_id)
    .bind(untyped(receipt)?.to_string())
    .execute(tx)
    .await?;
    Ok(Outcome::Recorded)
}

async fn find_receipt(
    connection: &mut SqliteConnection,
    receipt: &Receipt,
    instance_id: &str,
) -> Result<Option<Receipt>, AssociationError> {
    let stored: Option<String> = sqlx::query_scalar(
        "SELECT receipt_json FROM server_connect_receipts
         WHERE instance_id = ? AND operation_id = ?",
    )
    .bind(instance_id)
    .bind(&receipt.operation_id)
    .fetch_optional(connection)
    .await?;
    stored
        .map(|text| serde_json::from_str(&text).map_err(|_| SpaceError::InvalidStorage.into()))
        .transpose()
}

#[cfg(test)]
pub(crate) mod tests;
