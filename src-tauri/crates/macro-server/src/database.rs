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
    os::unix::fs::{FileExt, OpenOptionsExt},
    path::Path,
    sync::Arc,
    time::Duration,
};

const DATABASE: &str = "macro.db";
/// Size of the header of a `-wal` file, which precedes its first change.
const WAL_HEADER: u64 = 32;
/// First bytes of a rollback journal, once its records are synchronized.
const JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];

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
/// that the database of another space can be refused without a trace. The only
/// exception is a sound database of this space with an interrupted change, which
/// SQLite rolls back.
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
    let rollback = match (journal, size) {
        (None, _) => Rollback::Ignored,
        // SQLite would drop the journal, and the changes only it holds.
        (Some(_), None) => return Err(SpaceError::InvalidStorage),
        (Some(length), Some(size)) => rollback(&sidecar("-journal"), length, size)?,
    };
    // Only a database that is not in WAL mode can have a journal to roll back.
    if (size.unwrap_or(0) == 0 || rollback != Rollback::Ignored) && wal.or(shm).is_some() {
        return Err(SpaceError::InvalidStorage);
    }
    if size.unwrap_or(0) == 0 {
        return Ok(Found {
            exists: size.is_some(),
            contents: Contents::Empty,
        });
    }

    let options = options(&path, space);
    let contents = match rollback {
        Rollback::Creation => {
            // The journal says that nothing was committed. Trust it only if the
            // page written since then holds nothing either.
            match read(options.read_only(true).immutable(true), space).await? {
                Contents::Empty => Contents::Empty,
                Contents::Space { .. } => return Err(SpaceError::InvalidStorage),
            }
        }
        Rollback::Pending => match read_rolled_back(&path, space).await? {
            Contents::Empty => Contents::Empty,
            // The files belong to this space and are sound. SQLite can now
            // restore the last committed state, which every reader needs.
            Contents::Space { .. } => read(options, space).await?,
        },
        Rollback::Ignored => {
            let options = options.read_only(true);
            let options = if wal.unwrap_or(0) <= WAL_HEADER {
                // The database file is complete: a journal without any change is
                // as good as none, but SQLite cannot read its header without
                // updating the index. This also avoids creating these files.
                if wal.unwrap_or(0) > 0 && index_has_changes(&sidecar("-shm"))? {
                    return Err(SpaceError::InvalidStorage);
                }
                options.immutable(true)
            } else if shm.is_some() {
                // Read the journal without updating its index.
                options.filename(uri_without_index_writes(&path))
            } else {
                options
            };
            let contents = read(options, space).await;
            if shm.is_none() {
                // SQLite has to create a missing index to read the journal. It
                // holds no data.
                match std::fs::remove_file(sidecar("-shm")) {
                    Err(error) if error.kind() != ErrorKind::NotFound => {
                        return Err(sqlx::Error::Io(error).into())
                    }
                    _ => {}
                }
            }
            contents?
        }
    };
    Ok(Found {
        exists: true,
        contents,
    })
}

/// Read the contents with one connection, closed before returning.
async fn read(
    options: SqliteConnectOptions,
    space: &Arc<LockedSpace>,
) -> Result<Contents, SpaceError> {
    let mut connection = options.connect().await?;
    let contents = read_contents(&mut connection, space.context().space_id()).await;
    connection.close().await?;
    contents
}

/// Let SQLite roll a private copy back, outside the root, then check it. The
/// originals stay as they are until their owner is known.
async fn read_rolled_back(path: &Path, space: &Arc<LockedSpace>) -> Result<Contents, SpaceError> {
    let directory = tempfile::tempdir().map_err(sqlx::Error::Io)?;
    let copy = directory.path().join(DATABASE);
    for suffix in ["", "-journal"] {
        let name = |path: &Path| {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            name
        };
        std::fs::copy(name(path), name(&copy)).map_err(sqlx::Error::Io)?;
    }
    let mut connection = options(&copy, space).connect().await?;
    let contents = async {
        let contents = read_contents(&mut connection, space.context().space_id()).await?;
        let integrity: String = sqlx::query_scalar("PRAGMA integrity_check(1)")
            .fetch_one(&mut connection)
            .await?;
        if integrity != "ok" {
            return Err(SpaceError::InvalidStorage);
        }
        Ok(contents)
    }
    .await;
    connection.close().await?;
    contents
}

/// What SQLite would do with a `-journal` file.
#[derive(PartialEq, Eq)]
enum Rollback {
    /// Nothing: no change of the database started.
    Ignored,
    /// Empty the database: its very first change was interrupted.
    Creation,
    /// Restore the pages of the last committed state.
    Pending,
}

/// Check a rollback journal without changing it. SQLite silently stops at the
/// first damaged record, then deletes the journal. Refuse such a journal instead.
///
/// SQLite synchronizes the records before it writes the start of their header,
/// so an interruption never leaves a complete header with missing records.
/// Format: <https://www.sqlite.org/fileformat.html#the_rollback_journal>.
fn rollback(path: &Path, length: u64, size: u64) -> Result<Rollback, SpaceError> {
    if length == 0 {
        return Ok(Rollback::Ignored);
    }
    let file = File::open(path).map_err(sqlx::Error::Io)?;
    let read = |buffer: &mut [u8], offset| match file.read_exact_at(buffer, offset) {
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Err(SpaceError::InvalidStorage),
        result => result.map_err(|error| sqlx::Error::Io(error).into()),
    };
    let mut first = [0];
    read(&mut first, 0)?;
    if first == [0] && size > 0 {
        return Ok(Rollback::Ignored);
    }
    let field = |bytes: &[u8], at: usize| {
        u32::from_be_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
    };
    let mut header = [0; 28];
    read(&mut header, 0)?;
    let original_pages = field(&header, 16);
    // An empty database whose journal starts from pages has lost them.
    if size == 0 && original_pages > 0 {
        return Err(SpaceError::InvalidStorage);
    }
    if header[..12] == [0; 12] {
        return Ok(Rollback::Ignored);
    }
    let (sector, page) = (field(&header, 20), field(&header, 24));
    if !sector.is_power_of_two()
        || !(32..=65536).contains(&sector)
        || !page.is_power_of_two()
        || !(512..=65536).contains(&page)
    {
        return Err(SpaceError::InvalidStorage);
    }
    let (sector, page_size) = (u64::from(sector), page as usize);
    let mut record = vec![0; page_size + 8];
    let mut offset = 0;
    while offset == 0 || offset + sector <= length {
        read(&mut header, offset)?;
        if offset > 0 && header[..8] == [0; 8] {
            // The next records were not synchronized, nor their pages changed.
            break;
        }
        if header[..8] != JOURNAL_MAGIC || offset + sector > length {
            return Err(SpaceError::InvalidStorage);
        }
        let (records, seed) = (field(&header, 8), field(&header, 12));
        offset += sector;
        for _ in 0..records {
            read(&mut record, offset)?;
            let content = &record[4..4 + page_size];
            let sum = (1..page_size)
                .rev()
                .filter(|at| (page_size - at) % 200 == 0)
                .fold(seed, |sum, at| sum.wrapping_add(content[at].into()));
            if field(&record, 0) == 0 || field(&record, 4 + page_size) != sum {
                return Err(SpaceError::InvalidStorage);
            }
            offset += record.len() as u64;
        }
        offset = offset.next_multiple_of(sector);
    }
    // The name of a journal shared with other databases ends with this value.
    // This server never writes one, and SQLite could delete the file it names.
    let mut end = [0; 8];
    read(&mut end, length.saturating_sub(8))?;
    if end == JOURNAL_MAGIC {
        return Err(SpaceError::InvalidStorage);
    }
    match original_pages {
        0 if size == 0 || size == u64::from(page) => Ok(Rollback::Creation),
        0 => Err(SpaceError::InvalidStorage),
        _ => Ok(Rollback::Pending),
    }
}

/// Whether an index refers to changes in its journal. They were committed, so a
/// journal without them is damaged.
fn index_has_changes(path: &Path) -> Result<bool, SpaceError> {
    let mut header = [0; 20];
    match File::open(path).and_then(|file| file.read_exact_at(&mut header, 0)) {
        // Byte 12 tells whether the header is set. The number of the last
        // change follows, in the byte order of the machine.
        Ok(()) => Ok(header[12] != 0 && header[16..] != [0; 4]),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::UnexpectedEof) => {
            Ok(false)
        }
        Err(error) => Err(sqlx::Error::Io(error).into()),
    }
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
