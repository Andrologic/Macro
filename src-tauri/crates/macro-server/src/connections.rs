//! Lifecycle of the secret of a connection, across SQLite and the vault.
//!
//! A write reserves the next generation in SQLite, adds the entry to the vault,
//! activates it in SQLite, then removes the previous entry. `settle` completes
//! or cancels whatever a stop left between two of these steps. The caller holds
//! the vault for the whole operation, so two writes never overlap.
use crate::{
    error::SpaceError,
    vault::{Class, SecretValue, Vault, MAX_VALUE},
};
use serde_json::{json, Value};
use sqlx::{Row, Sqlite, SqliteConnection, SqlitePool, Transaction};
use std::time::{SystemTime, UNIX_EPOCH};

pub mod access;
pub(crate) use crate::destination;
pub mod mcp;
pub mod providers;

/// What a connection gives access to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionClass {
    Model,
    Mcp,
}

impl From<ConnectionClass> for Class {
    fn from(class: ConnectionClass) -> Self {
        match class {
            ConnectionClass::Model => Self::Model,
            ConnectionClass::Mcp => Self::Mcp,
        }
    }
}

/// A connection as its user last saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionRef {
    /// 1 to 128 characters from `[A-Za-z0-9_-]`.
    pub id: String,
    pub class: ConnectionClass,
    /// SHA-256 of the origin, server, name and destination. Another
    /// destination needs another connection.
    pub binding_sha256: String,
    /// Zero before the first secret.
    pub generation: i64,
}

/// Request of an authenticated actor. Repeating it returns its first receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Operation {
    pub id: String,
    pub actor: String,
    /// Fingerprint of the parameters, without any secret.
    pub params_sha256: String,
}

/// Why a secret is replaced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteReason {
    /// Refresh by the server itself. The connection must still be active.
    Renewal,
    /// Decision of the user, who may connect again after a revocation.
    Reconnection,
}

/// Recorded outcome of an operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub succeeded: bool,
    pub body: Value,
}

const WRITE: &str = "connection.write";
const REVOKE: &str = "connection.revoke";

struct Connection {
    class: Class,
    binding: String,
    active: bool,
    generation: i64,
    pending: Option<(i64, String)>,
}

pub(crate) async fn read(
    pool: &SqlitePool,
    vault: &Vault,
    id: &str,
    class: ConnectionClass,
    binding: &str,
    expected: Option<i64>,
) -> Result<(i64, SecretValue), SpaceError> {
    let class = class.into();
    let current = find(&mut *pool.acquire().await?, id)
        .await?
        .filter(|current| current.active && current.class == class && current.binding == binding)
        .ok_or(SpaceError::ReauthRequired)?;
    if expected.is_some_and(|generation| generation != current.generation) {
        return Err(SpaceError::GenerationConflict);
    }
    let secret = vault
        .get(class, id, current.generation)?
        .ok_or(SpaceError::ReauthRequired)?;
    Ok((current.generation, secret))
}

/// Check of an operation that needs no other right than its caller has.
pub(crate) async fn unchecked(_: &mut SqliteConnection) -> Result<(), SpaceError> {
    Ok(())
}

/// Start the transaction of a change, once `check` accepts it. `check` runs
/// under the write lock of SQLite, so what it reads there cannot change before
/// the commit. It must not use the vault, which the caller already holds.
async fn begin_checked<E: From<SpaceError>>(
    pool: &SqlitePool,
    check: impl AsyncFnOnce(&mut SqliteConnection) -> Result<(), E>,
) -> Result<Transaction<'static, Sqlite>, E> {
    let begun = pool.begin_with("BEGIN IMMEDIATE").await;
    let mut tx = begun.map_err(SpaceError::from)?;
    check(&mut tx).await?;
    Ok(tx)
}

/// `check` decides in the transaction that reserves the write. After a refusal,
/// nothing is reserved and the vault does not receive the value.
pub(crate) async fn write<E: From<SpaceError>>(
    pool: &SqlitePool,
    vault: &Vault,
    operation: &Operation,
    connection: &ConnectionRef,
    reason: WriteReason,
    value: &[u8],
    check: impl AsyncFnOnce(&mut SqliteConnection) -> Result<(), E>,
) -> Result<Receipt, E> {
    check_request(operation, &connection.id)?;
    if !is_sha256(&connection.binding_sha256)
        || connection.generation < 0
        || value.is_empty()
        || value.len() > MAX_VALUE
    {
        return Err(SpaceError::InvalidRequest.into());
    }
    // Also removes any older entry that has the generation reserved below.
    settle(pool, vault, &connection.id).await?;
    let tx = begin_checked(pool, check).await?;
    if let Some(receipt) = reserve(tx, operation, connection, reason).await? {
        return Ok(receipt);
    }
    // After a failure, the entry may or may not be visible. `settle` cancels the
    // write, or makes the entry durable before it confirms anything. If it can do
    // neither, the write stays reserved and the caller gets an error.
    let _ = store(vault, connection, value);
    settle(pool, vault, &connection.id).await?;
    let mut db = pool.acquire().await.map_err(SpaceError::from)?;
    let receipt = receipt(&mut db, operation, WRITE, &connection.id).await?;
    Ok(receipt.ok_or(SpaceError::VaultUnavailable)?)
}

/// First step of a write, which ends the transaction of its check. Returns the
/// receipt of a repeated operation.
async fn reserve(
    mut tx: Transaction<'_, Sqlite>,
    operation: &Operation,
    connection: &ConnectionRef,
    reason: WriteReason,
) -> Result<Option<Receipt>, SpaceError> {
    let class: Class = connection.class.into();
    if let Some(receipt) = receipt(&mut tx, operation, WRITE, &connection.id).await? {
        return Ok(Some(receipt));
    }
    match find(&mut tx, &connection.id).await? {
        Some(current) => {
            if current.class != class
                || current.binding != connection.binding_sha256
                || (reason == WriteReason::Renewal && !current.active)
            {
                return Err(SpaceError::ReauthRequired);
            }
            if current.generation != connection.generation || current.pending.is_some() {
                return Err(SpaceError::GenerationConflict);
            }
        }
        None if reason == WriteReason::Renewal => return Err(SpaceError::ReauthRequired),
        None if connection.generation != 0 => return Err(SpaceError::GenerationConflict),
        None => {
            sqlx::query(
                "INSERT INTO server_connections (connection_id, class, binding_sha256)
                 VALUES (?, ?, ?)",
            )
            .bind(&connection.id)
            .bind(class.as_str())
            .bind(&connection.binding_sha256)
            .execute(&mut *tx)
            .await?;
        }
    }
    record(&mut tx, operation, WRITE, &connection.id, None).await?;
    sqlx::query(
        "UPDATE server_connections
         SET pending_generation = generation + 1, pending_operation_id = ?
         WHERE connection_id = ?",
    )
    .bind(&operation.id)
    .bind(&connection.id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(None)
}

/// Second step of a write. The previous entry stays until the activation.
fn store(vault: &Vault, connection: &ConnectionRef, value: &[u8]) -> Result<(), SpaceError> {
    vault.put(
        connection.class.into(),
        &connection.id,
        connection.generation + 1,
        value,
        |_, _| true,
    )
}

/// Make every value of a connection unusable, including one being written.
/// `check` decides in the transaction that revokes.
pub(crate) async fn revoke<E: From<SpaceError>>(
    pool: &SqlitePool,
    vault: &Vault,
    operation: &Operation,
    id: &str,
    check: impl AsyncFnOnce(&mut SqliteConnection) -> Result<(), E>,
) -> Result<Receipt, E> {
    check_request(operation, id)?;
    let tx = begin_checked(pool, check).await?;
    Ok(revoke_in(tx, pool, vault, operation, id).await?)
}

async fn revoke_in(
    mut tx: Transaction<'_, Sqlite>,
    pool: &SqlitePool,
    vault: &Vault,
    operation: &Operation,
    id: &str,
) -> Result<Receipt, SpaceError> {
    if let Some(receipt) = receipt(&mut tx, operation, REVOKE, id).await? {
        return Ok(receipt);
    }
    let current = find(&mut tx, id).await?.ok_or(SpaceError::NotFound)?;
    let last = current.pending.as_ref().map(|(pending, _)| *pending);
    let generation = last.unwrap_or(current.generation) + 1;
    let body = json!({ "connectionId": id, "state": "revoked", "generation": generation });
    record(&mut tx, operation, REVOKE, id, Some(&body)).await?;
    sqlx::query(
        "UPDATE server_connections
         SET state = 'revoked', generation = ?,
             pending_generation = NULL, pending_operation_id = NULL
         WHERE connection_id = ?",
    )
    .bind(generation)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if let Some((_, pending)) = &current.pending {
        finish(
            &mut tx,
            pending,
            false,
            &failure(&SpaceError::ReauthRequired),
        )
        .await?;
    }
    tx.commit().await?;
    // The values are already unusable. If the vault cannot be written now, the
    // next operation on this connection or the next start removes them.
    let _ = settle(pool, vault, id).await;
    Ok(Receipt {
        succeeded: true,
        body,
    })
}

/// Bring every connection and the vault back to a consistent state.
pub(crate) async fn settle_all(pool: &SqlitePool, vault: &Vault) -> Result<(), SpaceError> {
    let known: Vec<(String, String)> =
        sqlx::query_as("SELECT connection_id, class FROM server_connections")
            .fetch_all(pool)
            .await?;
    for (id, _) in &known {
        settle(pool, vault, id).await?;
    }
    for class in [Class::Model, Class::Mcp] {
        vault.retain(class, |id, _| {
            known
                .iter()
                .any(|(known, of)| known == id && of == class.as_str())
        })?;
    }
    Ok(())
}

/// Finish the reserved write if its entry exists, otherwise cancel it. Then
/// keep only the entry in use, and ask for a new secret if it is missing.
async fn settle(pool: &SqlitePool, vault: &Vault, id: &str) -> Result<(), SpaceError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let Some(mut current) = find(&mut tx, id).await? else {
        return Ok(());
    };
    if let Some((pending, operation)) = current.pending.take() {
        if vault.get(current.class, id, pending)?.is_some() {
            vault.make_durable(current.class)?;
            (current.active, current.generation) = (true, pending);
            let body = json!({ "connectionId": id, "state": "active", "generation": pending });
            finish(&mut tx, &operation, true, &body).await?;
        } else {
            let body = failure(&SpaceError::VaultUnavailable);
            finish(&mut tx, &operation, false, &body).await?;
        }
        sqlx::query(
            "UPDATE server_connections
             SET state = iif(?, 'active', state), generation = ?,
                 pending_generation = NULL, pending_operation_id = NULL
             WHERE connection_id = ?",
        )
        .bind(current.active)
        .bind(current.generation)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    let entries = vault.ids(current.class)?;
    let in_use =
        |entry: &str, generation| entry == id && current.active && generation == current.generation;
    if current.active && !entries.iter().any(|(entry, g)| in_use(entry, *g)) {
        sqlx::query(
            "UPDATE server_connections SET state = 'reauth_required' WHERE connection_id = ?",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    vault.retain(current.class, |entry, generation| {
        entry != id || in_use(entry, generation)
    })
}

async fn find(
    connection: &mut SqliteConnection,
    id: &str,
) -> Result<Option<Connection>, SpaceError> {
    let row = sqlx::query(
        "SELECT class, binding_sha256, state = 'active' AS active, generation,
                pending_generation, pending_operation_id
         FROM server_connections WHERE connection_id = ?",
    )
    .bind(id)
    .fetch_optional(connection)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let class = match row.try_get("class")? {
        "model" => Class::Model,
        "mcp" => Class::Mcp,
        _ => return Err(SpaceError::InvalidStorage),
    };
    let pending: Option<i64> = row.try_get("pending_generation")?;
    let operation: Option<String> = row.try_get("pending_operation_id")?;
    Ok(Some(Connection {
        class,
        binding: row.try_get("binding_sha256")?,
        active: row.try_get("active")?,
        generation: row.try_get("generation")?,
        pending: pending.zip(operation),
    }))
}

/// Receipt of an operation that was already recorded. The same identifier with
/// another actor, kind, target or fingerprint is refused.
async fn receipt(
    connection: &mut SqliteConnection,
    operation: &Operation,
    kind: &str,
    target: &str,
) -> Result<Option<Receipt>, SpaceError> {
    let row = sqlx::query(
        "SELECT actor_id = ? AND kind = ? AND target_id = ? AND params_sha256 = ? AS same,
                state, receipt_json
         FROM server_operations WHERE operation_id = ?",
    )
    .bind(&operation.actor)
    .bind(kind)
    .bind(target)
    .bind(&operation.params_sha256)
    .bind(&operation.id)
    .fetch_optional(connection)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    if !row.try_get::<bool, _>("same")? {
        return Err(SpaceError::OperationConflict);
    }
    let body: Option<String> = row.try_get("receipt_json")?;
    let body = body
        .and_then(|body| serde_json::from_str(&body).ok())
        .ok_or(SpaceError::InvalidStorage)?;
    Ok(Some(Receipt {
        succeeded: row.try_get::<&str, _>("state")? == "succeeded",
        body,
    }))
}

/// Record an operation, already successful if it has a receipt.
async fn record(
    connection: &mut SqliteConnection,
    operation: &Operation,
    kind: &str,
    target: &str,
    receipt: Option<&Value>,
) -> Result<(), SpaceError> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64);
    sqlx::query(
        "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, state, receipt_json,
              created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&operation.id)
    .bind(&operation.actor)
    .bind(kind)
    .bind(target)
    .bind(&operation.params_sha256)
    .bind(receipt.map_or("accepted", |_| "succeeded"))
    .bind(receipt.map(Value::to_string))
    .bind(now)
    .execute(connection)
    .await?;
    Ok(())
}

async fn finish(
    connection: &mut SqliteConnection,
    operation: &str,
    succeeded: bool,
    receipt: &Value,
) -> Result<(), SpaceError> {
    sqlx::query("UPDATE server_operations SET state = ?, receipt_json = ? WHERE operation_id = ?")
        .bind(if succeeded { "succeeded" } else { "failed" })
        .bind(receipt.to_string())
        .bind(operation)
        .execute(connection)
        .await?;
    Ok(())
}

fn failure(error: &SpaceError) -> Value {
    json!({ "code": error.code() })
}

fn check_request(operation: &Operation, id: &str) -> Result<(), SpaceError> {
    let named = |text: &str| !text.is_empty() && text.len() <= 256;
    let valid = (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        && named(&operation.id)
        && named(&operation.actor)
        && is_sha256(&operation.params_sha256);
    valid.then_some(()).ok_or(SpaceError::InvalidRequest)
}

fn is_sha256(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
mod tests;
