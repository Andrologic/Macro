//! `host.db`: identity of the machine, spaces and invitations.
//!
//! It is separate from every `macro.db`, so restoring a space cannot undo its
//! withdrawal. A rollback journal is enough for a single connection.
use super::{files::Files, Account, HostError, HostedSpace, Kind, State};
use crate::{connect::canonical::encode_key, identity::ServerSpaceId};
use ring::{
    rand::{SecureRandom, SystemRandom},
    signature::{Ed25519KeyPair, KeyPair},
};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteSynchronous},
    ConnectOptions, Connection, SqliteConnection,
};
use zeroize::Zeroizing;

/// `MSrv`. Distinguishes `host.db` from any other SQLite file.
const APPLICATION_ID: i64 = 0x4d53_7276;
const VERSION: i64 = 1;

/// Open and check the database, or create it on the first start. Return the
/// identifier of the machine too.
pub(super) async fn open(files: &Files) -> Result<(SqliteConnection, String), HostError> {
    let mut db = SqliteConnectOptions::new()
        .filename(files.database()?)
        .create_if_missing(false)
        .foreign_keys(true)
        .pragma("recursive_triggers", "ON")
        // A purge must also erase the account from the freed pages.
        .pragma("secure_delete", "ON")
        // Also synchronizes the directory, so that a committed withdrawal
        // survives a power loss.
        .synchronous(SqliteSynchronous::Extra)
        .connect()
        .await?;
    let objects: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_schema")
        .fetch_one(&mut db)
        .await?;
    if objects == 0 {
        create(&mut db, files).await?;
    }
    let application: i64 = sqlx::query_scalar("PRAGMA application_id")
        .fetch_one(&mut db)
        .await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut db)
        .await?;
    if (application, version) != (APPLICATION_ID, VERSION) {
        return Err(HostError::InvalidState);
    }
    let health: String = sqlx::query_scalar("PRAGMA quick_check(1)")
        .fetch_one(&mut db)
        .await?;
    let (machine_id, public_key): (String, String) =
        sqlx::query_as("SELECT machine_id, public_key FROM host_machine")
            .fetch_optional(&mut db)
            .await?
            .ok_or(HostError::InvalidState)?;
    let key = files.machine_key()?.ok_or(HostError::InvalidState)?;
    if health != "ok" || public_key_of(&Zeroizing::new(key))? != public_key {
        return Err(HostError::InvalidState);
    }
    Ok((db, machine_id))
}

/// Create the schema and the machine together: a stopped creation leaves an
/// empty database, and at most a key that the next start reuses.
async fn create(db: &mut SqliteConnection, files: &Files) -> Result<(), HostError> {
    if files.has_unrecorded_space(files.recorded_owner()?.as_ref())? {
        return Err(HostError::InvalidState);
    }
    let key = match files.machine_key()? {
        Some(key) => Zeroizing::new(key),
        None => {
            let key = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(|_| random())?;
            files.write_machine_key(key.as_ref())?;
            Zeroizing::new(key.as_ref().to_vec())
        }
    };
    let public_key = public_key_of(&key)?;
    let mut tx = db.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::raw_sql(include_str!("schema.sql"))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO host_machine (singleton, machine_id, public_key) VALUES (1, ?, ?)")
        .bind(new_machine_id()?)
        .bind(public_key)
        .execute(&mut *tx)
        .await?;
    // A pragma takes no parameter. The test suite compares it with the constants.
    sqlx::raw_sql("PRAGMA application_id = 0x4d537276; PRAGMA user_version = 1")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

fn public_key_of(key: &[u8]) -> Result<String, HostError> {
    let pair = Ed25519KeyPair::from_pkcs8(key).map_err(|_| HostError::InvalidState)?;
    Ok(encode_key(pair.public_key().as_ref()))
}

fn random() -> HostError {
    HostError::System(std::io::Error::other("no random source"))
}

fn random_bytes<const N: usize>() -> Result<[u8; N], HostError> {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| random())?;
    Ok(bytes)
}

/// UUID v4.
fn new_machine_id() -> Result<String, HostError> {
    let mut bytes: [u8; 16] = random_bytes()?;
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let mut id: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    for index in [20, 16, 12, 8] {
        id.insert(index, '-');
    }
    Ok(id)
}

/// 130 random bits. 256 is a multiple of 32, so every character is as likely.
pub(super) fn new_space_id() -> Result<ServerSpaceId, HostError> {
    let bytes: [u8; 26] = random_bytes()?;
    let id: String = bytes
        .iter()
        .map(|byte| char::from(b"abcdefghijklmnopqrstuvwxyz234567"[usize::from(byte % 32)]))
        .collect();
    ServerSpaceId::parse(&id).map_err(|_| HostError::InvalidState)
}

type SpaceRow = (
    String,
    String,
    String,
    i64,
    i64,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
);

macro_rules! select_spaces {
    ($rest:literal) => {
        concat!(
            "SELECT space_id, kind, state, revision, uid, relay_origin, account_id,
                    instance_id, purge_after_ms FROM host_spaces ",
            $rest
        )
    };
}

fn space(row: SpaceRow) -> Result<HostedSpace, HostError> {
    let (id, kind, state, revision, uid, relay_origin, account_id, instance_id, purge_after_ms) =
        row;
    Ok(HostedSpace {
        space_id: ServerSpaceId::parse(&id).map_err(|_| HostError::InvalidState)?,
        kind: Kind::parse(&kind).ok_or(HostError::InvalidState)?,
        state: State::parse(&state).ok_or(HostError::InvalidState)?,
        revision,
        uid: u32::try_from(uid).map_err(|_| HostError::InvalidState)?,
        account: relay_origin
            .zip(account_id)
            .map(|(relay_origin, account_id)| Account {
                relay_origin,
                account_id,
            }),
        instance_id,
        purge_after_ms,
    })
}

pub(super) async fn find_space(
    db: &mut SqliteConnection,
    id: &ServerSpaceId,
) -> Result<Option<HostedSpace>, HostError> {
    let row: Option<SpaceRow> = sqlx::query_as(select_spaces!("WHERE space_id = ?"))
        .bind(id.as_str())
        .fetch_optional(db)
        .await?;
    row.map(space).transpose()
}

/// Space whose process may still run under this UID.
pub(super) async fn space_of_uid(
    db: &mut SqliteConnection,
    uid: u32,
) -> Result<Option<HostedSpace>, HostError> {
    let row: Option<SpaceRow> = sqlx::query_as(select_spaces!(
        "WHERE uid = ? AND state NOT IN ('retired', 'purged')"
    ))
    .bind(uid)
    .fetch_optional(db)
    .await?;
    row.map(space).transpose()
}

/// Spaces that are not purged. Withdrawals come first.
pub(super) async fn spaces(db: &mut SqliteConnection) -> Result<Vec<HostedSpace>, HostError> {
    let rows: Vec<SpaceRow> = sqlx::query_as(select_spaces!(
        "WHERE state <> 'purged'
         ORDER BY state NOT IN ('retiring', 'retired'), created_at_ms, space_id"
    ))
    .fetch_all(db)
    .await?;
    rows.into_iter().map(space).collect()
}

pub(super) async fn insert_space(
    db: &mut SqliteConnection,
    id: &ServerSpaceId,
    kind: Kind,
    uid: u32,
    account: Option<&Account>,
    now: i64,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO host_spaces (space_id, kind, uid, relay_origin, account_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id.as_str())
    .bind(kind.as_str())
    .bind(uid)
    .bind(account.map(|account| &account.relay_origin))
    .bind(account.map(|account| &account.account_id))
    .bind(now)
    .execute(db)
    .await?;
    Ok(())
}

/// Record a transition, before its effect. The schema refuses an invalid one.
pub(super) async fn set_state(
    db: &mut SqliteConnection,
    id: &ServerSpaceId,
    state: State,
) -> Result<(), HostError> {
    sqlx::query("UPDATE host_spaces SET state = ?, revision = revision + 1 WHERE space_id = ?")
        .bind(state.as_str())
        .bind(id.as_str())
        .execute(db)
        .await?;
    Ok(())
}

pub(super) async fn guests_allowed(db: &mut SqliteConnection) -> Result<bool, HostError> {
    let authorization: String = sqlx::query_scalar("SELECT guest_authorization FROM host_machine")
        .fetch_one(db)
        .await?;
    Ok(authorization == "active")
}
