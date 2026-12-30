//! Stops between two steps of a write, on synthetic values. Each step is already
//! committed or synchronized when it returns, so leaving there and opening the
//! space again shows what a stopped process would leave.
use super::*;
use crate::{
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::{ConnectSecret, SpaceStore},
    support::*,
    vault::SpaceKey,
};
use std::{fs, path::Path};

const ID: &str = "conn_demo";

async fn open(root: &Path) -> SpaceStore {
    let directory = root.parent().unwrap();
    create_key(directory);
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(directory).unwrap();
    SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap()
}

/// The same vault, for the steps that `SpaceStore` does not expose.
fn vault(store: &SpaceStore, root: &Path) -> Vault {
    let key = SpaceKey::from_credentials(root.parent().unwrap()).unwrap();
    Vault::open(store.space(), key).unwrap()
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

fn at(generation: i64) -> ConnectionRef {
    ConnectionRef {
        id: ID.into(),
        class: ConnectionClass::Mcp,
        binding_sha256: "b".repeat(64),
        generation,
    }
}

/// A space whose connection is active at generation 1.
async fn connected(root: &Path) -> SpaceStore {
    let store = open(root).await;
    let receipt = store
        .write_secret(
            &operation("first"),
            &at(0),
            WriteReason::Reconnection,
            b"one",
        )
        .await
        .unwrap();
    assert!(receipt.succeeded);
    store
}

async fn value(store: &SpaceStore, generation: i64) -> Result<Vec<u8>, &'static str> {
    let secret = store.read_secret(&at(generation)).await;
    secret
        .map(|value| value.expose().to_vec())
        .map_err(|error| error.code())
}

async fn text(store: &SpaceStore, sql: &'static str) -> String {
    sqlx::query_scalar(sql)
        .fetch_one(store.pool())
        .await
        .unwrap()
}

async fn replay(store: &SpaceStore, id: &str, generation: i64) -> Receipt {
    store
        .write_secret(
            &operation(id),
            &at(generation),
            WriteReason::Renewal,
            b"late",
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn a_stop_after_the_reservation_keeps_the_previous_value() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    reserve(
        store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap(),
        &operation("next"),
        &at(1),
        WriteReason::Renewal,
    )
    .await
    .unwrap();
    // The previous value stays usable during the write.
    assert_eq!(value(&store, 1).await.unwrap(), b"one");
    store.close().await;

    let store = open(&a).await;
    assert_eq!(value(&store, 1).await.unwrap(), b"one");
    // The interrupted operation failed for good. A new one can start.
    let receipt = replay(&store, "next", 1).await;
    assert!(!receipt.succeeded);
    assert_eq!(receipt.body["code"], "VAULT_UNAVAILABLE");
    assert!(replay(&store, "again", 1).await.succeeded);
    assert_eq!(value(&store, 2).await.unwrap(), b"late");
}

#[tokio::test]
async fn a_stop_after_the_vault_keeps_the_new_value() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let vault = vault(&store, &a);
    reserve(
        store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap(),
        &operation("next"),
        &at(1),
        WriteReason::Renewal,
    )
    .await
    .unwrap();
    super::store(&vault, &at(1), b"two").unwrap();
    assert_eq!(vault.ids(Class::Mcp).unwrap().len(), 2);
    store.close().await;

    // A refresh token may be valid once only, so it must not be lost.
    let store = open(&a).await;
    assert_eq!(value(&store, 2).await.unwrap(), b"two");
    assert_eq!(value(&store, 1).await, Err("GENERATION_CONFLICT"));
    assert_eq!(vault.ids(Class::Mcp).unwrap(), [(ID.to_owned(), 2)]);
    let receipt = replay(&store, "next", 1).await;
    assert!(receipt.succeeded);
    assert_eq!(receipt.body["generation"], 2);
    assert_eq!(value(&store, 2).await.unwrap(), b"two");
}

#[tokio::test]
async fn a_stop_before_the_cleanup_leaves_no_old_value_in_use() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let vault = vault(&store, &a);
    assert!(replay(&store, "next", 1).await.succeeded);
    // Put back what the last step removed.
    for (class, id) in [
        (Class::Mcp, ID),
        (Class::Mcp, "conn_unknown"),
        (Class::Model, ID),
    ] {
        vault.put(class, id, 1, b"old", |_, _| true).unwrap();
    }
    store.close().await;

    let store = open(&a).await;
    assert_eq!(vault.ids(Class::Mcp).unwrap(), [(ID.to_owned(), 2)]);
    assert!(vault.ids(Class::Model).unwrap().is_empty());
    assert_eq!(value(&store, 2).await.unwrap(), b"late");
}

#[tokio::test]
async fn a_revocation_defeats_a_renewal_at_any_step() {
    // The renewal is stopped after `steps` of its two first steps.
    for steps in 0..=2 {
        let spaces = Spaces::new();
        let a = spaces.create(A);
        let store = connected(&a).await;
        let vault = vault(&store, &a);
        if steps > 0 {
            reserve(
                store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap(),
                &operation("next"),
                &at(1),
                WriteReason::Renewal,
            )
            .await
            .unwrap();
        }
        if steps > 1 {
            super::store(&vault, &at(1), b"two").unwrap();
        }
        let revoked = store
            .revoke_connection(&operation("revoke"), ID)
            .await
            .unwrap();
        assert!(revoked.succeeded);
        assert!(vault.is_empty().unwrap());
        // The value obtained before the revocation arrives too late.
        super::store(&vault, &at(1), b"two").unwrap();
        let late = store
            .write_secret(&operation("late"), &at(1), WriteReason::Renewal, b"two")
            .await;
        assert_eq!(late.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
        if steps > 0 {
            assert!(!replay(&store, "next", 1).await.succeeded);
        }
        store.close().await;

        let store = open(&a).await;
        for generation in 0..5 {
            assert_eq!(
                value(&store, generation).await,
                Err("CONNECTION_REAUTH_REQUIRED")
            );
        }
        assert!(vault.is_empty().unwrap());
        // The user may connect again, from the current generation only.
        let current = revoked.body["generation"].as_i64().unwrap();
        for (generation, expected) in [(1, false), (current, true)] {
            let result = store
                .write_secret(
                    &operation(&format!("reconnect{generation}")),
                    &at(generation),
                    WriteReason::Reconnection,
                    b"three",
                )
                .await;
            assert_eq!(result.is_ok(), expected);
        }
        assert_eq!(value(&store, current + 1).await.unwrap(), b"three");
    }
}

#[tokio::test]
async fn a_missing_entry_asks_for_a_new_secret() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    connected(&a).await.close().await;
    // A restored space has its database but not its vault.
    fs::remove_dir_all(a.join("vault")).unwrap();
    let store = open(&a).await;
    let state: String = sqlx::query_scalar("SELECT state FROM server_connections")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(state, "reauth_required");
    assert_eq!(value(&store, 1).await, Err("CONNECTION_REAUTH_REQUIRED"));
}

#[tokio::test]
async fn a_repeated_operation_returns_its_receipt_and_never_changes() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let first = replay(&store, "next", 1).await;
    assert_eq!(replay(&store, "next", 1).await, first);
    assert_eq!(value(&store, 2).await.unwrap(), b"late");

    let changed = [
        Operation {
            actor: "other".into(),
            ..operation("next")
        },
        Operation {
            params_sha256: "c".repeat(64),
            ..operation("next")
        },
    ];
    for operation in &changed {
        let result = store
            .write_secret(operation, &at(2), WriteReason::Renewal, b"x")
            .await;
        assert_eq!(result.unwrap_err().code(), "OPERATION_CONFLICT");
    }
    // Another kind of operation cannot reuse the identifier either.
    let result = store.revoke_connection(&changed[0], ID).await;
    assert_eq!(result.unwrap_err().code(), "OPERATION_CONFLICT");

    let revoked = store
        .revoke_connection(&operation("revoke"), ID)
        .await
        .unwrap();
    let again = store
        .revoke_connection(&operation("revoke"), ID)
        .await
        .unwrap();
    assert_eq!(again, revoked);
}

#[tokio::test]
async fn a_current_read_waits_for_a_renewal_but_never_follows_a_revocation() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let known = at(1);
    let current = || store.read_current_secret(&known.id, known.class, &known.binding_sha256);
    // The writer takes the vault lock before its first database operation.
    let (updated, read) = tokio::join!(biased; replay(&store, "next", 1), current());
    assert!(updated.succeeded);
    let (generation, key) = read.unwrap();
    assert_eq!(generation, 2);
    assert_eq!(key.expose(), b"late");
    assert_eq!(value(&store, 1).await, Err("GENERATION_CONFLICT"));
    store
        .revoke_connection(&operation("revoke"), ID)
        .await
        .unwrap();
    assert!(matches!(current().await, Err(SpaceError::ReauthRequired)));
}

#[tokio::test]
async fn a_different_connection_is_never_served() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let other_binding = ConnectionRef {
        binding_sha256: "c".repeat(64),
        ..at(1)
    };
    let other_class = ConnectionRef {
        class: ConnectionClass::Model,
        ..at(1)
    };
    let unknown = ConnectionRef {
        id: "conn_other".into(),
        ..at(1)
    };
    for connection in [other_binding, other_class, unknown] {
        let read = store.read_secret(&connection).await.map(|_| ());
        assert_eq!(read.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
        let current = store
            .read_current_secret(&connection.id, connection.class, &connection.binding_sha256)
            .await;
        assert!(matches!(current, Err(SpaceError::ReauthRequired)));
        let write = store
            .write_secret(&operation("w"), &connection, WriteReason::Renewal, b"x")
            .await;
        assert_eq!(write.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
    }
    let absent = store
        .revoke_connection(&operation("r"), "conn_other")
        .await
        .unwrap_err();
    assert_eq!(absent.code(), "RESOURCE_NOT_FOUND");
    for id in ["", "a@1", "a/b", "é"] {
        let connection = ConnectionRef {
            id: id.into(),
            ..at(0)
        };
        let result = store
            .write_secret(
                &operation("w"),
                &connection,
                WriteReason::Reconnection,
                b"x",
            )
            .await;
        assert_eq!(result.unwrap_err().code(), "INVALID_REQUEST");
    }
}

/// Without the right to read it, a directory accepts a replacement but cannot be
/// opened to be synchronized: the new file is visible and may still be lost.
const NO_SYNC: u32 = 0o300;

#[tokio::test]
async fn a_visible_entry_is_not_confirmed_until_it_is_synchronized() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let vault = vault(&store, &a);
    let directory = a.join("vault");
    let state = "SELECT state || pending_generation FROM server_connections";
    let pending = "SELECT state FROM server_operations WHERE operation_id = 'next'";

    set_mode(&directory, NO_SYNC);
    for _ in 0..2 {
        let result = store
            .write_secret(&operation("next"), &at(1), WriteReason::Renewal, b"two")
            .await;
        assert_eq!(result.unwrap_err().code(), "VAULT_UNAVAILABLE");
        assert_eq!(vault.ids(Class::Mcp).unwrap().len(), 2);
        assert_eq!(text(&store, state).await, "active2");
        assert_eq!(text(&store, pending).await, "accepted");
        assert_eq!(value(&store, 1).await.unwrap(), b"one");
    }

    // The same process confirms once the disk accepts the entry.
    set_mode(&directory, 0o700);
    assert!(replay(&store, "next", 1).await.succeeded);
    assert_eq!(value(&store, 2).await.unwrap(), b"two");
}

#[tokio::test]
async fn a_restart_synchronizes_an_entry_before_confirming_it() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    let directory = a.join("vault");
    set_mode(&directory, NO_SYNC);
    store
        .write_secret(&operation("next"), &at(1), WriteReason::Renewal, b"two")
        .await
        .unwrap_err();
    set_mode(&directory, 0o700);

    // As after a restart: nothing says whether the visible file was synchronized.
    let restarted = vault(&store, &a);
    set_mode(&directory, NO_SYNC);
    let error = settle_all(store.pool(), &restarted).await.unwrap_err();
    assert_eq!(error.code(), "VAULT_UNAVAILABLE");
    let pending = "SELECT state FROM server_operations WHERE operation_id = 'next'";
    assert_eq!(text(&store, pending).await, "accepted");
    set_mode(&directory, 0o700);
    store.close().await;

    let store = open(&a).await;
    assert_eq!(value(&store, 2).await.unwrap(), b"two");
    assert!(replay(&store, "next", 1).await.succeeded);
}

#[tokio::test]
async fn an_unsynchronized_connect_secret_is_not_returned() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(&a).await;
    let key = ConnectSecret::InstanceKey;
    set_mode(&a.join("connect"), NO_SYNC);
    assert!(store.set_connect_secret(key, Some(b"new")).await.is_err());
    assert!(store.connect_secret(key).await.is_err());
    set_mode(&a.join("connect"), 0o700);
    let value = store.connect_secret(key).await.unwrap().unwrap();
    assert_eq!(value.expose(), b"new");
}

#[tokio::test]
async fn a_vault_that_cannot_be_written_fails_the_write_only() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = connected(&a).await;
    // The files stay readable, but nothing can be replaced.
    set_mode(&a.join("vault"), 0o500);
    let receipt = replay(&store, "next", 1).await;
    assert!(!receipt.succeeded);
    assert_eq!(value(&store, 1).await.unwrap(), b"one");
    // A revocation takes effect even if the old entry cannot be removed yet.
    let revoked = store.revoke_connection(&operation("revoke"), ID).await;
    assert!(revoked.unwrap().succeeded);
    assert_eq!(value(&store, 1).await, Err("CONNECTION_REAUTH_REQUIRED"));
    set_mode(&a.join("vault"), 0o700);
    store.close().await;
    let store = open(&a).await;
    assert!(vault(&store, &a).is_empty().unwrap());
}

/// Leave a change in the transaction of the check, show that no other writer can
/// start meanwhile, then refuse.
async fn refuse_under_the_lock(
    store: &SpaceStore,
    tx: &mut SqliteConnection,
) -> Result<(), SpaceError> {
    sqlx::query("UPDATE server_connections SET state = 'reauth_required'")
        .execute(tx)
        .await?;
    // Detached, so that this delay does not go back to the pool.
    let mut other = store.pool().acquire().await?.detach();
    sqlx::raw_sql("PRAGMA busy_timeout = 0")
        .execute(&mut other)
        .await?;
    let begun = sqlx::raw_sql("BEGIN IMMEDIATE").execute(&mut other).await;
    assert!(begun.is_err(), "the check does not hold the write lock");
    Err(SpaceError::OperationConflict)
}

#[tokio::test]
async fn a_check_decides_in_the_transaction_of_the_change() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let written = store
        .write_secret_checked(
            &operation("checked"),
            &at(1),
            WriteReason::Renewal,
            b"two",
            async |tx| refuse_under_the_lock(&store, tx).await,
        )
        .await;
    assert!(matches!(written, Err(SpaceError::OperationConflict)));
    let revoked = store
        .revoke_connection_checked(&operation("checked"), ID, async |tx| {
            refuse_under_the_lock(&store, tx).await
        })
        .await;
    assert!(matches!(revoked, Err(SpaceError::OperationConflict)));
    // Neither the change of the check nor the operation remains.
    assert_eq!(value(&store, 1).await.unwrap(), b"one");
    let again = store
        .write_secret(&operation("checked"), &at(1), WriteReason::Renewal, b"two")
        .await;
    assert!(again.unwrap().succeeded);
    assert_eq!(value(&store, 2).await.unwrap(), b"two");
}
