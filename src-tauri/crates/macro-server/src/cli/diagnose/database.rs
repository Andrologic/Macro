//! `data/macro.db`, read without creating, migrating or repairing anything.
//!
//! SQLite may create an index, roll a journal back or remove one when it opens a
//! database. Two modes avoid it. `readonly_shm` reads beside the service through
//! the existing index, and never delays its writers. `immutable` takes no lock,
//! for a database without a journal: a change during the read voids the result.
//! In any other state, only the next start may repair the files.
use super::{
    defect,
    files::{self, ReadError},
    ok, unknown, unverified, Finding,
};
use macro_server::{
    connections::{access::PersonalSettings, providers::ProviderError},
    host::{Account, Kind},
    identity::SpaceContext,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection as _, Row, SqliteConnection};
use std::{
    fs::File,
    os::unix::fs::{FileExt, MetadataExt},
    path::Path,
    time::{Duration, Instant},
};

#[allow(dead_code, reason = "only the names are read here, nothing is applied")]
#[path = "../../migrations.rs"]
mod migrations;
use migrations::MIGRATIONS;

const DATABASE: &str = "macro.db";
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];
/// Size of the header of a `-wal` file, which precedes its first change.
const WAL_HEADER: u64 = 32;
/// While it is read, the journal of a running service cannot be reused.
const INTEGRITY_LIMIT: Duration = Duration::from_secs(10);

pub(super) enum Database {
    /// The file is missing or empty.
    Absent,
    Refused(Finding),
    /// The database belongs to this space.
    Read {
        /// `None` if the history is unknown: its tables have no known meaning.
        snapshot: Option<Snapshot>,
        history: Finding,
        integrity: Finding,
    },
}

/// State of the server tables, read in one transaction.
pub(super) struct Snapshot {
    pub completed_runs: i64,
    pub uncertain_operations: i64,
    pub hold: String,
    pub account: Option<Account>,
    pub rights_validated_at_ms: Option<i64>,
    pub clock_floor_ms: i64,
    pub settings: Result<PersonalSettings, Finding>,
    pub connections: Vec<Connection>,
    /// Whether the access was withdrawn, and whether a limit exists.
    pub macro_ai: Option<(bool, bool)>,
}

/// Connection to a model provider.
#[derive(PartialEq, Eq)]
pub(super) struct Connection {
    pub id: String,
    pub binding: String,
    pub state: String,
    pub generation: i64,
}

impl Database {
    /// Whether another read found exactly these connections.
    pub(super) fn has_connections(&self, expected: &Snapshot) -> bool {
        matches!(self, Self::Read { snapshot: Some(found), .. } if found.connections == expected.connections && found.settings == expected.settings)
    }
}

/// Identity, size and dates of the four files. Changes are visible here.
type Fingerprint = [Option<(u64, u64, u64, i64, i64, i64, i64)>; 4];

fn fingerprint(path: &Path) -> Fingerprint {
    ["", SIDECARS[0], SIDECARS[1], SIDECARS[2]].map(|suffix| {
        let found = sidecar(path, suffix).symlink_metadata().ok()?;
        Some((
            found.dev(),
            found.ino(),
            found.len(),
            found.mtime(),
            found.mtime_nsec(),
            found.ctime(),
            found.ctime_nsec(),
        ))
    })
}

fn sidecar(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

pub(super) async fn read(space: &SpaceContext, kind: Kind) -> Database {
    let data = space.root().join("data");
    if files::private_directory(&data) != Some(true) {
        return Database::Refused(defect("the data directory is missing or not private"));
    }
    let path = data.join(DATABASE);
    let before = fingerprint(&path);
    let sizes = || {
        let size = |suffix| files::private_size(&sidecar(&path, suffix));
        Ok([
            size("")?,
            size(SIDECARS[0])?,
            size(SIDECARS[1])?,
            size(SIDECARS[2])?,
        ])
    };
    let [size, wal, shm, journal] = match sizes() {
        Ok(sizes) => sizes,
        Err(ReadError::Refused) => {
            return Database::Refused(defect("a database file is not private"))
        }
        Err(_) => return Database::Refused(unknown("the database files cannot be examined")),
    };
    if size.unwrap_or(0) == 0 {
        return match [wal, shm, journal] {
            [None, None, None] => Database::Absent,
            _ => Database::Refused(unverified(
                "a creation did not finish, the next start has to settle it",
            )),
        };
    }
    if journal.unwrap_or(0) > 0 {
        return Database::Refused(unverified(
            "a change was interrupted, the next start has to settle it",
        ));
    }
    let wal = wal.unwrap_or(0);
    if shm.is_some() {
        match read_with(&path, "readonly_shm=1", space, kind).await {
            // Nothing holds the index and it cannot be used alone.
            Err(Failure::NeedsRecovery) if wal <= WAL_HEADER => {
                if index_has_changes(&sidecar(&path, "-shm")) {
                    return settle(
                        &path,
                        before,
                        Database::Refused(defect("the journal lost committed changes")),
                    );
                }
            }
            result => {
                let result = result.unwrap_or_else(Failure::into);
                // The service may write meanwhile, but not replace the file.
                let same = |print: Fingerprint| print[0].map(|(dev, ino, ..)| (dev, ino));
                return if same(fingerprint(&path)) == same(before) {
                    result
                } else {
                    changed()
                };
            }
        }
    } else if wal > WAL_HEADER {
        return Database::Refused(unverified(
            "the journal has no index, the next start has to recover it",
        ));
    }
    let result = read_with(&path, "immutable=1", space, kind).await;
    settle(&path, before, result.unwrap_or_else(Failure::into))
}

/// Keep a result read without a lock only if no file changed.
fn settle(path: &Path, before: Fingerprint, result: Database) -> Database {
    if fingerprint(path) == before {
        result
    } else {
        changed()
    }
}

fn changed() -> Database {
    Database::Refused(unknown("the database changed during the check, repeat it"))
}

/// Whether an index refers to changes of its journal. Byte 12 tells whether its
/// header is set. The number of the last change follows.
fn index_has_changes(path: &Path) -> bool {
    let mut header = [0; 20];
    File::open(path)
        .and_then(|file| file.read_exact_at(&mut header, 0))
        .is_ok_and(|()| header[12] != 0 && header[16..] != [0; 4])
}

enum Failure {
    Damaged,
    Foreign,
    Busy,
    TimeLimit,
    NeedsRecovery,
    Other,
}

impl From<sqlx::Error> for Failure {
    fn from(error: sqlx::Error) -> Self {
        // The low byte of an extended SQLite code is its primary code.
        let code = error
            .as_database_error()
            .and_then(|error| error.code()?.parse::<u32>().ok())
            .map(|code| code & 0xff);
        match code {
            Some(5 | 6) => Self::Busy,
            // Read-only, or no usable index.
            Some(8 | 14) => Self::NeedsRecovery,
            Some(9) => Self::TimeLimit,
            Some(11 | 26) => Self::Damaged,
            _ => Self::Other,
        }
    }
}

impl From<Failure> for Finding {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Damaged => defect("the database is damaged"),
            Failure::Foreign => defect("the database does not belong to this space"),
            Failure::Busy => unknown("the database is busy, repeat the check"),
            Failure::TimeLimit => unverified("not finished within the time limit"),
            Failure::NeedsRecovery => {
                unverified("the journal needs a recovery, which only a start may do")
            }
            Failure::Other => unknown("the database cannot be read"),
        }
    }
}

impl From<Failure> for Database {
    fn from(failure: Failure) -> Self {
        Self::Refused(failure.into())
    }
}

async fn read_with(
    path: &Path,
    mode: &str,
    space: &SpaceContext,
    kind: Kind,
) -> Result<Database, Failure> {
    let mut connection = SqliteConnectOptions::new()
        .filename(uri(path, mode))
        .create_if_missing(false)
        .read_only(true)
        .busy_timeout(Duration::from_secs(1))
        .pragma("query_only", "ON")
        .connect()
        .await?;
    let result = read_contents(&mut connection, space.space_id().as_str(), kind).await;
    // Nothing was written, so a failed closure loses nothing.
    let _ = connection.close().await;
    result
}

/// SQLite URI of a path.
fn uri(path: &Path, mode: &str) -> String {
    let mut uri = String::from("file:");
    for byte in path.as_os_str().as_encoded_bytes() {
        match byte {
            b'/' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => uri.push(char::from(*byte)),
            _ => uri.push_str(&format!("%{byte:02X}")),
        }
    }
    format!("{uri}?{mode}")
}

async fn read_contents(
    connection: &mut SqliteConnection,
    id: &str,
    kind: Kind,
) -> Result<Database, Failure> {
    let mut tx = connection.begin().await?;
    let tables: Vec<String> = sqlx::query_scalar("SELECT name FROM sqlite_schema")
        .fetch_all(&mut *tx)
        .await?;
    if tables.is_empty() {
        return Ok(Database::Absent);
    }
    let has = |name: &str| tables.iter().any(|table| table == name);
    if !has("schema_migrations") || !has("server_space") {
        return Err(Failure::Foreign);
    }
    let owner: Option<String> =
        sqlx::query_scalar("SELECT space_id FROM server_space WHERE singleton = 1")
            .fetch_optional(&mut *tx)
            .await?;
    // Nothing else is read from the database of another space.
    if owner.as_deref() != Some(id) {
        return Err(Failure::Foreign);
    }
    let stamps: Vec<(i64, String)> =
        sqlx::query_as("SELECT version, name FROM schema_migrations ORDER BY version")
            .fetch_all(&mut *tx)
            .await?;
    let known = stamps.len() <= MIGRATIONS.len()
        && stamps
            .iter()
            .zip(MIGRATIONS)
            .all(|((version, name), known)| *version == known.version && name == known.name);
    let missing = MIGRATIONS.len().saturating_sub(stamps.len());
    let history = match (known, missing) {
        (false, _) => defect("the schema comes from an unknown version"),
        (true, 0) => ok("the schema is the one of this program"),
        (true, _) => ok(format!(
            "the schema is older and known, the next start applies {missing} migrations"
        )),
    };
    let snapshot = if known {
        Some(read_snapshot(&mut tx, has("server_macro_ai_limits"), kind).await?)
    } else {
        None
    };
    tx.rollback().await?;
    Ok(Database::Read {
        snapshot,
        history,
        integrity: integrity(connection).await.unwrap_or_else(Failure::into),
    })
}

async fn read_snapshot(
    tx: &mut SqliteConnection,
    macro_ai: bool,
    kind: Kind,
) -> Result<Snapshot, Failure> {
    let row = sqlx::query(
        "SELECT hold, relay_origin, account_id, rights_validated_at_ms, clock_floor_ms
         FROM server_space WHERE singleton = 1",
    )
    .fetch_one(&mut *tx)
    .await?;
    let account = row
        .try_get::<Option<String>, _>("relay_origin")?
        .zip(row.try_get("account_id")?)
        .map(|(relay_origin, account_id)| Account {
            relay_origin,
            account_id,
        });
    let connections: Vec<(String, String, i64, String)> = sqlx::query_as(
        "SELECT connection_id, state, generation, binding_sha256 FROM server_connections
         WHERE class = 'model' ORDER BY connection_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let macro_ai = if macro_ai {
        let state: (bool, bool) = sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM server_macro_ai_withdrawal),
                    EXISTS (SELECT 1 FROM server_macro_ai_limits)",
        )
        .fetch_one(&mut *tx)
        .await?;
        Some(state)
    } else {
        None
    };
    let settings = PersonalSettings::read_from(tx, kind)
        .await
        .map_err(|error| match error {
            ProviderError::InvalidDeclaration => {
                defect("invalid personal providers or default model")
            }
            _ => unknown("cannot check the saved model declarations"),
        });
    let (completed_runs, uncertain_operations) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_runs WHERE ended_at_ms IS NOT NULL),
                (SELECT count(*) FROM server_operations WHERE state = 'unknown')",
    )
    .fetch_one(&mut *tx)
    .await?;
    Ok(Snapshot {
        completed_runs,
        uncertain_operations,
        settings,
        hold: row.try_get("hold")?,
        account,
        rights_validated_at_ms: row.try_get("rights_validated_at_ms")?,
        clock_floor_ms: row.try_get("clock_floor_ms")?,
        connections: connections
            .into_iter()
            .map(|(id, state, generation, binding)| Connection {
                binding,
                id,
                state,
                generation,
            })
            .collect(),
        macro_ai,
    })
}

async fn integrity(connection: &mut SqliteConnection) -> Result<Finding, Failure> {
    let deadline = Instant::now() + INTEGRITY_LIMIT;
    connection
        .lock_handle()
        .await?
        .set_progress_handler(10_000, move || Instant::now() < deadline);
    // The answer may quote the schema or a value, so it is never shown.
    let answer: String = sqlx::query_scalar("PRAGMA integrity_check(1)")
        .fetch_one(connection)
        .await?;
    Ok(if answer == "ok" {
        ok("SQLite finds no damage")
    } else {
        defect("SQLite finds damage in the database")
    })
}
