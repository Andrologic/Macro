//! Hold of a restored space, until it is associated again.
use super::{last_restore, now_ms, RecoveryError, Result};
use crate::{
    connect::{canonical::timestamp, MANDATE_MS},
    error::SpaceError,
    store::SpaceStore,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqliteConnection;

/// Connect instance that used this data before the restoration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FormerInstance {
    pub relay_origin: String,
    pub account_id: String,
    pub instance_id: String,
    /// Its server may still be running elsewhere. False only if the restoration
    /// replaced the very database that this instance was using.
    pub may_still_run: bool,
}

/// Instance created for the restored space, confirmed by Connect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reassociation {
    pub relay_origin: String,
    pub account_id: String,
    pub instance_id: String,
    pub rights_generation: i64,
    pub rights_validated_at_ms: i64,
}

/// Revocation of a former instance, confirmed by Connect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormerStop {
    pub relay_origin: String,
    pub instance_id: String,
    pub proof: StopProof,
}

/// Why a revoked instance can no longer start work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopProof {
    /// The former server itself confirmed that it applied the revocation.
    Acknowledged,
    /// The former server did not answer. Its last mandate and rights expire 24
    /// hours after a validation, and none follows the revocation. Both instants
    /// come from the clock of Connect.
    Revoked {
        revoked_at_ms: i64,
        observed_at_ms: i64,
    },
}

impl FormerStop {
    pub(crate) fn covers(&self, former: &FormerInstance) -> bool {
        self.relay_origin == former.relay_origin
            && self.instance_id == former.instance_id
            && match self.proof {
                StopProof::Acknowledged => true,
                StopProof::Revoked {
                    revoked_at_ms,
                    observed_at_ms,
                } => {
                    let delay = if former.may_still_run { MANDATE_MS } else { 0 };
                    revoked_at_ms > 0
                        && observed_at_ms
                            .checked_sub(revoked_at_ms)
                            .is_some_and(|elapsed| elapsed >= delay)
                }
            }
    }
}

/// Refuse a departure while the space is on hold, after a restoration or before
/// its first association. Call it in the transaction that admits the departure.
/// The policy, the rights and the mandate are separate checks.
pub async fn check_hold(connection: &mut SqliteConnection) -> Result<()> {
    let hold: Option<String> =
        sqlx::query_scalar("SELECT hold FROM server_space WHERE singleton = 1")
            .fetch_optional(connection)
            .await?;
    match hold.as_deref() {
        Some("none") => Ok(()),
        _ => Err(RecoveryError::AdmissionClosed),
    }
}

/// End the hold of a restored space. Repeating a successful call does nothing.
///
/// The caller obtained `association` and `stops` from authenticated answers of
/// Connect. Every instance listed in the restoration needs its own proof.
/// Connections and mandates stay unusable until the user authorizes each one.
pub async fn release_hold(
    store: &SpaceStore,
    association: &Reassociation,
    stops: &[FormerStop],
) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    release_in(&mut tx, association, stops).await?;
    tx.commit().await?;
    Ok(())
}

/// Same rules as [`release_hold`], in a transaction that already has the write
/// lock. After a refusal, the caller must roll back.
pub(crate) async fn release_in(
    tx: &mut SqliteConnection,
    association: &Reassociation,
    stops: &[FormerStop],
) -> Result<()> {
    let named = |text: &str| !text.is_empty() && text.len() <= 256;
    if !named(&association.relay_origin)
        || !named(&association.account_id)
        || !named(&association.instance_id)
        || association.rights_generation < 0
    {
        return Err(RecoveryError::InvalidRequest);
    }
    let (hold, same, clock_floor): (String, bool, i64) = sqlx::query_as(
        "SELECT hold, relay_origin IS ? AND account_id IS ? AND instance_id IS ?, clock_floor_ms
         FROM server_space WHERE singleton = 1",
    )
    .bind(&association.relay_origin)
    .bind(&association.account_id)
    .bind(&association.instance_id)
    .fetch_one(&mut *tx)
    .await?;
    let last = last_restore(tx).await?;
    let last = match (hold.as_str(), last) {
        ("none", Some(_)) if same => return Ok(()),
        ("restore", Some(last)) => last,
        _ => return Err(RecoveryError::NotHeld),
    };
    if !last.finished {
        return Err(RecoveryError::UnfinishedRestore);
    }
    // Rights validated in the future would last longer than 24 hours.
    let now = now_ms().max(clock_floor);
    if !(1..=now).contains(&association.rights_validated_at_ms) {
        return Err(RecoveryError::InvalidRequest);
    }
    for former in former_instances(&last.receipt)? {
        if former.relay_origin != association.relay_origin
            || former.account_id != association.account_id
        {
            return Err(RecoveryError::AccountMismatch);
        }
        if former.instance_id == association.instance_id
            || !stops.iter().any(|stop| stop.covers(&former))
        {
            return Err(RecoveryError::FormerServerActive);
        }
    }
    sqlx::query(
        "UPDATE server_space
         SET hold = 'none', relay_origin = ?, account_id = ?, instance_id = ?,
             rights_generation = ?, rights_validated_at_ms = ?, clock_floor_ms = ?",
    )
    .bind(&association.relay_origin)
    .bind(&association.account_id)
    .bind(&association.instance_id)
    .bind(association.rights_generation)
    .bind(association.rights_validated_at_ms)
    .bind(now)
    .execute(tx)
    .await?;
    Ok(())
}

/// Close for good a space whose instance Connect revoked, for instance once another
/// server took over its work. Repeating the call changes nothing.
///
/// In one transaction: the hold, the rights of the space, its mandates and its
/// connections, including a secret being written. Without it, the mandates may
/// outlive the revocation by 24 hours, even with an unreachable relay. After it, no
/// start of the server admits a departure. **Confirm the stop to Connect only once
/// it succeeded** and the runs of this process ended.
///
/// The caller read the revocation from Connect. The instance stays recorded: a
/// later restoration still names it. Only a restoration can put this space back to
/// work.
pub async fn withdraw(store: &SpaceStore) -> Result<()> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await?;
    withdraw_in(&mut tx).await?;
    tx.commit().await?;
    // The secrets are already unusable. The next opening also erases them.
    let _ = store.erase_revoked().await;
    Ok(())
}

/// Same rules as [`withdraw`], in a transaction that already has the write lock.
/// After a refusal, the caller must roll back.
pub(crate) async fn withdraw_in(tx: &mut SqliteConnection) -> Result<()> {
    let (associated, clock_floor): (bool, i64) = sqlx::query_as(
        "SELECT hold <> 'restore' AND instance_id IS NOT NULL, clock_floor_ms
         FROM server_space WHERE singleton = 1",
    )
    .fetch_one(&mut *tx)
    .await?;
    if !associated {
        return Err(RecoveryError::InvalidRequest);
    }
    let now = now_ms().max(clock_floor);
    let at = timestamp(now).map_err(|_| SpaceError::InvalidStorage)?;
    sqlx::query(
        "UPDATE server_space
         SET hold = 'association', rights_validated_at_ms = NULL, clock_floor_ms = ?",
    )
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE server_deployments SET mandate = 'revoked' WHERE mandate = 'active'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE server_mandates SET revoked_at = ? WHERE revoked_at IS NULL")
        .bind(at)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE server_operations SET state = 'failed', receipt_json = ?
         WHERE state = 'accepted' AND operation_id IN
             (SELECT pending_operation_id FROM server_connections)",
    )
    .bind(json!({ "code": SpaceError::ReauthRequired.code() }).to_string())
    .execute(&mut *tx)
    .await?;
    // A value being written under the pending generation must not come back.
    sqlx::query(
        "UPDATE server_connections
         SET state = 'revoked', generation = coalesce(pending_generation, generation) + 1,
             pending_generation = NULL, pending_operation_id = NULL
         WHERE state <> 'revoked' OR pending_generation IS NOT NULL",
    )
    .execute(&mut *tx)
    .await?;
    Ok(())
}

/// Whether [`withdraw`] closed this space. Its stop may still have to be confirmed
/// to Connect. A space that waits for its first association has no instance.
pub(crate) async fn is_withdrawn(store: &SpaceStore) -> Result<bool> {
    let withdrawn: Option<bool> = sqlx::query_scalar(
        "SELECT hold = 'association' AND instance_id IS NOT NULL FROM server_space
         WHERE singleton = 1",
    )
    .fetch_optional(store.pool())
    .await?;
    // The admission reports a missing row.
    Ok(withdrawn.unwrap_or(false))
}

/// Instances that must have stopped before the hold of this space ends, or
/// `None` once it ended. Refuse a space that was never restored, or not entirely.
pub(crate) async fn held_instances(store: &SpaceStore) -> Result<Option<Vec<FormerInstance>>> {
    let mut tx = store.pool().begin().await?;
    let hold: String = sqlx::query_scalar("SELECT hold FROM server_space WHERE singleton = 1")
        .fetch_one(&mut *tx)
        .await?;
    match (hold.as_str(), last_restore(&mut tx).await?) {
        ("none", Some(_)) => Ok(None),
        ("restore", Some(last)) if last.finished => former_instances(&last.receipt).map(Some),
        ("restore", Some(_)) => Err(RecoveryError::UnfinishedRestore),
        _ => Err(RecoveryError::NotHeld),
    }
}

/// Instances that may act on the data of an open database. A hold that was not
/// released keeps those of the previous restoration.
pub(super) async fn known_instances(
    connection: &mut SqliteConnection,
    may_still_run: bool,
) -> Result<Vec<FormerInstance>> {
    let (hold, relay_origin, account_id, instance_id): (
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT hold, relay_origin, account_id, instance_id FROM server_space
         WHERE singleton = 1",
    )
    .fetch_one(&mut *connection)
    .await?;
    let mut known = Vec::new();
    if let (Some(relay_origin), Some(account_id), Some(instance_id)) =
        (relay_origin, account_id, instance_id)
    {
        known.push(FormerInstance {
            relay_origin,
            account_id,
            instance_id,
            may_still_run,
        });
    }
    if hold == "restore" {
        if let Some(last) = last_restore(connection).await? {
            known.extend(former_instances(&last.receipt)?);
        }
    }
    Ok(known)
}

fn former_instances(receipt: &serde_json::Value) -> Result<Vec<FormerInstance>> {
    serde_json::from_value(receipt["formerInstances"].clone())
        .map_err(|_| SpaceError::InvalidStorage.into())
}
