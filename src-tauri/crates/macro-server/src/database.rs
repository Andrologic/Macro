//! Opening of `data/macro.db`, bound to the identity of its space.
use crate::{
    error::SpaceError,
    identity::{check_private_directory, ServerSpaceId},
    lock::{is_private_file, LockedSpace},
    migrations::{self, MIGRATIONS},
};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    ConnectOptions, Connection, SqliteConnection, SqlitePool,
};
use std::{
    fs::{File, OpenOptions},
    io::ErrorKind,
    os::unix::fs::OpenOptionsExt,
    path::Path,
    sync::Arc,
    time::Duration,
};

const DATABASE: &str = "macro.db";

/// Database found below a locked root, whose identity was checked.
pub(crate) struct Found {
    exists: bool,
    contents: Contents,
}

impl Found {
    /// Nothing was committed yet. A creation may have been interrupted.
    pub(crate) fn is_empty(&self) -> bool {
        matches!(self.contents, Contents::Empty)
    }
}

enum Contents {
    Empty,
    /// A database of this space, with this many migrations applied.
    Space {
        applied: usize,
    },
}

/// Check the files, the identity and the history. The root is left as it was, so
/// that the database of another space can be refused without a trace.
pub(crate) async fn inspect(space: &Arc<LockedSpace>) -> Result<Found, SpaceError> {
    let context = space.context();
    let data = context.root().join("data");
    check_private_directory(&data, context.uid())?;
    let path = data.join(DATABASE);
    let sidecar = |suffix| data.join(format!("{DATABASE}{suffix}"));
    let size = private_size(&path, context.uid())?;
    let wal = private_size(&sidecar("-wal"), context.uid())?;
    let shm = private_size(&sidecar("-shm"), context.uid())?;
    let journal = private_size(&sidecar("-journal"), context.uid())?;
    if size.unwrap_or(0) == 0 {
        // SQLite would drop the journal, and the changes only it holds.
        if wal.or(shm).or(journal).is_some() {
            return Err(SpaceError::InvalidStorage);
        }
        return Ok(Found {
            exists: size.is_some(),
            contents: Contents::Empty,
        });
    }

    let options = options(&path, space).read_only(true);
    let options = if wal.unwrap_or(0) == 0 && journal.unwrap_or(0) == 0 {
        // The database file is complete. Without this, SQLite creates a journal
        // and its index even for a reader.
        options.immutable(true)
    } else if shm.is_some() {
        // Read the journal without updating its index.
        options.filename(uri_without_index_writes(&path))
    } else {
        options
    };
    let contents = async {
        let mut connection = options.connect().await?;
        let contents = read_contents(&mut connection, context.space_id()).await;
        connection.close().await?;
        contents
    }
    .await;
    if shm.is_none() {
        // SQLite has to create a missing index to read the journal. It holds no data.
        match std::fs::remove_file(sidecar("-shm")) {
            Err(error) if error.kind() != ErrorKind::NotFound => {
                return Err(sqlx::Error::Io(error).into())
            }
            _ => {}
        }
    }
    Ok(Found {
        exists: true,
        contents: contents?,
    })
}

/// Open the inspected database for the engine and the server, creating it on the
/// first start.
pub(crate) async fn open(space: &Arc<LockedSpace>, found: Found) -> Result<SqlitePool, SpaceError> {
    let data = space.context().root().join("data");
    let path = data.join(DATABASE);
    if !found.exists {
        create_private_file(&path).map_err(sqlx::Error::Io)?;
    }
    // Also after a stop between the creation and this step.
    File::open(&data)
        .and_then(|directory| directory.sync_all())
        .map_err(sqlx::Error::Io)?;
    let pool = SqlitePoolOptions::new()
        .min_connections(0)
        .max_connections(5)
        .connect_with(
            options(&path, space)
                .journal_mode(SqliteJournalMode::Wal)
                // Receipts, reservations and revocations must survive a power
                // loss. In WAL mode, NORMAL only protects consistency.
                .synchronous(SqliteSynchronous::Full),
        )
        .await?;
    match migrate(&pool, space.context().space_id()).await {
        Ok(()) => Ok(pool),
        Err(error) => {
            pool.close().await;
            Err(error)
        }
    }
}

/// Options of every connection to the database. Each one keeps the space locked
/// until SQLite has really closed it.
fn options(path: &Path, space: &Arc<LockedSpace>) -> SqliteConnectOptions {
    let space = Arc::clone(space);
    SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .foreign_keys(true)
        // The shared schema relies on delete triggers during a REPLACE.
        .pragma("recursive_triggers", "ON")
        .busy_timeout(Duration::from_secs(30))
        // Never used to compare text. SQLite frees a collation when it closes
        // the connection, even one detached from its pool or closed by a worker
        // thread after everything else was dropped.
        .collation("macro_space_lock", move |left, right| {
            let _held = &space;
            left.cmp(right)
        })
}

/// SQLite URI of a path. The parameter forbids writes to the `-shm` file.
fn uri_without_index_writes(path: &Path) -> String {
    let mut uri = String::from("file:");
    for byte in path.as_os_str().as_encoded_bytes() {
        match byte {
            b'/' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => uri.push(char::from(*byte)),
            _ => uri.push_str(&format!("%{byte:02X}")),
        }
    }
    uri + "?readonly_shm=1"
}

/// Apply the missing migrations and the identity in one transaction. A stopped
/// creation therefore leaves an empty database, never a partial one.
async fn migrate(pool: &SqlitePool, space_id: &ServerSpaceId) -> Result<(), SpaceError> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    match read_contents(&mut tx, space_id).await? {
        Contents::Space { applied } => migrations::apply(&mut tx, applied).await?,
        Contents::Empty => {
            migrations::create_journals(&mut tx).await?;
            migrations::apply(&mut tx, 0).await?;
            sqlx::query("INSERT INTO server_space (singleton, space_id) VALUES (1, ?)")
                .bind(space_id.as_str())
                .execute(&mut *tx)
                .await?;
            // As in a new Desktop profile, there is no older library to import.
            sqlx::query("INSERT INTO architect_legacy_import VALUES (1, 0, 0)")
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Check the history and the identity without writing.
async fn read_contents(
    connection: &mut SqliteConnection,
    space_id: &ServerSpaceId,
) -> Result<Contents, SpaceError> {
    let tables: Vec<String> = sqlx::query_scalar("SELECT name FROM sqlite_schema")
        .fetch_all(&mut *connection)
        .await?;
    if tables.is_empty() {
        return Ok(Contents::Empty);
    }
    let has = |name: &str| tables.iter().any(|table| table == name);
    // A Desktop profile has the table without its row. It is not adopted.
    if !has("schema_migrations") || !has("server_space") {
        return Err(SpaceError::ForeignDatabase);
    }
    let owner: Option<String> =
        sqlx::query_scalar("SELECT space_id FROM server_space WHERE singleton = 1")
            .fetch_optional(&mut *connection)
            .await?;
    if owner.as_deref() != Some(space_id.as_str()) {
        return Err(SpaceError::ForeignDatabase);
    }
    let stamps: Vec<(i64, String)> =
        sqlx::query_as("SELECT version, name FROM schema_migrations ORDER BY version")
            .fetch_all(&mut *connection)
            .await?;
    let known = stamps.len() <= MIGRATIONS.len()
        && stamps
            .iter()
            .zip(MIGRATIONS)
            .all(|((version, name), known)| *version == known.version && name == known.name);
    if !known {
        return Err(SpaceError::InvalidStorage);
    }
    Ok(Contents::Space {
        applied: stamps.len(),
    })
}

/// Size of an existing private file. Links and shared files are refused.
fn private_size(path: &Path, uid: u32) -> Result<Option<u64>, SpaceError> {
    match path.symlink_metadata() {
        Ok(metadata) if is_private_file(&metadata, uid) => Ok(Some(metadata.len())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        _ => Err(SpaceError::InvalidStorage),
    }
}

/// SQLite gives its journals the mode of the database.
fn create_private_file(path: &Path) -> std::io::Result<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map(drop)
}
