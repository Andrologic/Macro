//! Access of the instance, kept as a connection of the space. The vault, the
//! generations, the revocation and the restoration are those of `connections`.
use super::{Result, ServiceInstance};
use crate::{
    connect::canonical::sha256_hex,
    connections::{ConnectionClass, ConnectionRef, Operation},
    error::SpaceError,
    store::SpaceStore,
};
use serde_json::json;
use sqlx::SqliteConnection;

/// Followed by 32 hexadecimal digits of the binding.
const PREFIX: &str = "macro-ai-service-";

/// Connection of this instance at this destination, without its generation. A new
/// instance or destination has another one, so an access is never reused.
pub(super) fn connection(instance: &ServiceInstance, destination: &str) -> ConnectionRef {
    let material = json!([
        "macro-server-macro-ai-access/1",
        instance.space_id,
        instance.relay_origin,
        instance.account_id,
        instance.instance_id,
        destination
    ]);
    let binding_sha256 = sha256_hex(material.to_string().as_bytes());
    ConnectionRef {
        id: format!("{PREFIX}{}", &binding_sha256[..32]),
        class: ConnectionClass::Model,
        binding_sha256,
        generation: 0,
    }
}

/// Set the current generation, and tell whether the access is usable.
pub(super) async fn refresh(
    tx: &mut SqliteConnection,
    connection: &mut ConnectionRef,
) -> Result<bool> {
    let row: Option<(bool, bool, i64)> = sqlx::query_as(
        "SELECT class = 'model' AND binding_sha256 = ?, state = 'active', generation
         FROM server_connections WHERE connection_id = ?",
    )
    .bind(&connection.binding_sha256)
    .bind(&connection.id)
    .fetch_optional(tx)
    .await?;
    match row {
        None => Ok(false),
        Some((false, ..)) => Err(SpaceError::ReauthRequired.into()),
        Some((true, active, generation)) => {
            connection.generation = generation;
            Ok(active)
        }
    }
}

/// `Some(confirmed)` once the access was withdrawn from this space.
pub(super) async fn withdrawal(tx: &mut SqliteConnection) -> Result<Option<bool>> {
    Ok(
        sqlx::query_scalar("SELECT service_confirmed FROM server_macro_ai_withdrawal")
            .fetch_optional(tx)
            .await?,
    )
}

/// Revoke every access other than `kept`, and that one too after a withdrawal.
pub(super) async fn revoke_others(store: &SpaceStore, kept: Option<&str>) -> Result<()> {
    let mut db = store.pool().acquire().await?;
    let kept = match withdrawal(&mut db).await? {
        Some(_) => None,
        None => kept,
    };
    let usable: Vec<(String, i64)> = sqlx::query_as(
        "SELECT connection_id, generation FROM server_connections
         WHERE class = 'model' AND state <> 'revoked' AND connection_id IS NOT ?
           AND substr(connection_id, 1, length(?)) = ?",
    )
    .bind(kept)
    .bind(PREFIX)
    .bind(PREFIX)
    .fetch_all(&mut *db)
    .await?;
    drop(db);
    for (id, generation) in usable {
        let operation = Operation {
            // A revocation raises the generation, so this name is used once.
            id: format!("macro-ai-revoke:{id}:{generation}"),
            actor: "macro-server".into(),
            params_sha256: sha256_hex(id.as_bytes()),
        };
        store.revoke_connection(&operation, &id).await?;
    }
    Ok(())
}
