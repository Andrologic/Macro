//! Independent qualification of restarts: the real binary, two synthetic spaces
//! with different keys, and processes stopped by `SIGKILL`.
//!
//! What the binary left is read directly from the files. Opening a `SpaceStore`
//! first would repair the space and hide what the binary did or did not do.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "also used by the policy tests")]
#[path = "support/installation.rs"]
mod installation;
use installation::*;
mod support;

use macro_server::{
    connections::{ConnectionClass, ConnectionRef, Operation, WriteReason},
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::{ConnectSecret, SpaceStore},
    vault::SpaceKey,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, SqliteConnection};
use std::{
    fs,
    io::Write,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use support::*;

/// A space, and its own key outside its root.
struct Site {
    id: &'static str,
    root: PathBuf,
    credentials: PathBuf,
}

impl Site {
    fn new(spaces: &Installation, id: &'static str) -> Self {
        let credentials = spaces.spaces().join(format!("key-{id}"));
        fs::create_dir(&credentials).unwrap();
        fs::write(credentials.join("space-kek"), [id.as_bytes()[0]; 32]).unwrap();
        Self {
            id,
            root: spaces.create(id),
            credentials,
        }
    }

    async fn open(&self) -> SpaceStore {
        let id = ServerSpaceId::parse(self.id).unwrap();
        let context = SpaceContext::open(id, self.root.clone(), effective_uid()).unwrap();
        let key = SpaceKey::from_credentials(&self.credentials).unwrap();
        SpaceStore::open(context.lock().unwrap(), key)
            .await
            .unwrap()
    }

    /// The binary, as far from a login session as a user process can be.
    fn command(&self, credentials: &Path) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
        command
            .args(["space", "--space-id", self.id, "--root"])
            .arg(&self.root)
            .env_clear()
            .env("CREDENTIALS_DIRECTORY", credentials)
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        // SAFETY: `setsid` is async-signal-safe and touches no memory.
        unsafe {
            command.pre_exec(|| match libc::setsid() {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            });
        }
        with_owners(command, &self.root)
    }

    fn start_with(&self, credentials: &Path) -> (Option<i32>, String) {
        let output = self.command(credentials).output().unwrap();
        let error = String::from_utf8(output.stderr).unwrap();
        (output.status.code(), error)
    }

    /// A complete start accepts the storage, then finds no associated owner.
    #[track_caller]
    fn expect_opened(&self) {
        let (code, error) = self.start_with(&self.credentials);
        assert!(
            is_unassociated(code, &error),
            "{}: {code:?}: {error}",
            self.id
        );
    }

    /// Exit code of a start that is refused earlier.
    #[track_caller]
    fn expect(&self, code: i32) {
        let (found, error) = self.start_with(&self.credentials);
        assert_eq!(found, Some(code), "{}: {error}", self.id);
    }

    /// SQLite may close its last connection after `SpaceStore::close` returns.
    /// Each connection holds the lock until then.
    async fn close(&self, store: SpaceStore) {
        store.close().await;
        for _ in 0..1000 {
            let id = ServerSpaceId::parse(self.id).unwrap();
            let context = SpaceContext::open(id, self.root.clone(), effective_uid()).unwrap();
            if context.lock().is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the lock was never released");
    }

    /// Read a copy of the database, so that the space stays as the binary left it.
    async fn database(&self) -> SqliteConnection {
        let copy = self.credentials.join("inspected");
        let _ = fs::remove_dir_all(&copy);
        fs::create_dir(&copy).unwrap();
        for name in ["macro.db", "macro.db-wal"] {
            let path = self.root.join("data").join(name);
            if path.exists() {
                fs::copy(path, copy.join(name)).unwrap();
            }
        }
        let options = SqliteConnectOptions::new().filename(copy.join("macro.db"));
        options.connect().await.unwrap()
    }

    /// Names of the entries of a vault file, for instance `conn@2`.
    fn entries(&self, file: &str) -> Vec<String> {
        let document = read_json(&self.root.join(file));
        document["entries"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    }
}

fn read_json(path: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

/// Path, mode and content of everything below a directory. Under load, the
/// binary may exit before SQLite removes an empty journal and its index. They
/// hold no data and are left out.
fn snapshot(directory: &Path) -> Vec<(PathBuf, u32, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let metadata = path.symlink_metadata().unwrap();
        if path.ends_with("macro.db-shm") || (path.ends_with("macro.db-wal") && metadata.len() == 0)
        {
            continue;
        }
        let content = if metadata.is_dir() {
            found.extend(snapshot(&path));
            Vec::new()
        } else {
            fs::read(&path).unwrap()
        };
        found.push((path, metadata.permissions().mode(), content));
    }
    found.sort();
    found
}

async fn number(database: &mut SqliteConnection, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(database).await.unwrap()
}

async fn text(database: &mut SqliteConnection, sql: &'static str) -> String {
    sqlx::query_scalar(sql).fetch_one(database).await.unwrap()
}

fn operation(id: String) -> Operation {
    Operation {
        id,
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

/// The same identifiers are used in both spaces.
fn connection(class: ConnectionClass, generation: i64) -> ConnectionRef {
    ConnectionRef {
        id: "conn".into(),
        class,
        binding_sha256: "b".repeat(64),
        generation,
    }
}

fn model(generation: i64) -> ConnectionRef {
    connection(ConnectionClass::Model, generation)
}

fn secret(id: &str, generation: i64) -> String {
    format!("synthetic-{id}-{generation}")
}

/// Give the connection its next value. A cancelled operation keeps its failed
/// receipt, so each process uses its own identifiers.
async fn renew(store: &SpaceStore, id: &str, generation: i64) {
    let receipt = store
        .write_secret(
            &operation(format!("write-{}-{}", std::process::id(), generation + 1)),
            &model(generation),
            WriteReason::Reconnection,
            secret(id, generation + 1).as_bytes(),
        )
        .await
        .unwrap();
    assert!(receipt.succeeded);
}

async fn add_project(store: &SpaceStore, id: &str, name: &str) {
    sqlx::query("INSERT INTO architect_projects (id, name) VALUES (?, ?)")
        .bind(id)
        .bind(name)
        .execute(store.pool())
        .await
        .unwrap();
}

async fn fill(site: &Site) {
    let store = site.open().await;
    add_project(&store, "project", site.id).await;
    renew(&store, site.id, 0).await;
    store
        .set_connect_secret(ConnectSecret::InstanceKey, Some(site.id.as_bytes()))
        .await
        .unwrap();
    site.close(store).await;
}

async fn assert_filled(site: &Site) {
    let store = site.open().await;
    let name: String =
        sqlx::query_scalar("SELECT group_concat(name) FROM architect_projects WHERE id='project'")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!(name, site.id);
    let value = store.read_secret(&model(1)).await.unwrap();
    assert_eq!(value.expose(), secret(site.id, 1).as_bytes());
    let key = store.connect_secret(ConnectSecret::InstanceKey).await;
    assert_eq!(key.unwrap().unwrap().expose(), site.id.as_bytes());
    site.close(store).await;
}

#[tokio::test]
async fn restarts_leave_both_filled_spaces_as_they_were() {
    let spaces = Installation::new();
    let (a, b) = (Site::new(&spaces, A), Site::new(&spaces, B));
    fill(&a).await;
    fill(&b).await;
    let before = snapshot(spaces.spaces());
    for _ in 0..3 {
        // Both at once, then one alone.
        let running = b.command(&b.credentials).spawn().unwrap();
        a.expect_opened();
        let output = running.wait_with_output().unwrap();
        let error = String::from_utf8(output.stderr).unwrap();
        assert_unassociated(output.status.code(), &error);
        a.expect_opened();
        assert!(snapshot(spaces.spaces()) == before);
    }
    assert_filled(&a).await;
    assert_filled(&b).await;
}

#[tokio::test]
async fn a_space_that_cannot_restart_does_not_affect_the_other() {
    let spaces = Installation::new();
    let (a, b) = (Site::new(&spaces, A), Site::new(&spaces, B));
    fill(&a).await;
    fill(&b).await;
    let before = snapshot(spaces.spaces());

    // Each key only opens its own space.
    for (site, other) in [(&a, &b), (&b, &a)] {
        let (code, error) = site.start_with(&other.credentials);
        assert_eq!(code, Some(78), "{error}");
        assert!(error.contains("VAULT_UNAVAILABLE"), "{error}");
        assert!(!error.contains("synthetic"), "{error}");
        assert!(snapshot(spaces.spaces()) == before);
    }

    for file in ["data/macro.db", "vault/model.json", "connect/identity.json"] {
        let path = a.root.join(file);
        let original = fs::read(&path).unwrap();
        fs::write(&path, vec![b'x'; 8192]).unwrap();
        let damaged = snapshot(spaces.spaces());
        a.expect(78);
        b.expect_opened();
        assert!(snapshot(spaces.spaces()) == damaged, "{file}");
        fs::write(&path, original).unwrap();
    }
    a.expect_opened();
    assert!(snapshot(spaces.spaces()) == before);
    assert_filled(&a).await;
    assert_filled(&b).await;
}

/// The library tests cover each step of a write within one process. Here the
/// state is only on the disk and the binary alone must settle it.
#[tokio::test]
async fn the_binary_settles_a_write_interrupted_before_it_started() {
    for stored in [false, true] {
        let spaces = Installation::new();
        let (a, b) = (Site::new(&spaces, A), Site::new(&spaces, B));
        fill(&a).await;
        fill(&b).await;
        let vault = a.root.join("vault/model.json");
        let database = a.root.join("data/macro.db");
        let saved = fs::read(&database).unwrap();
        let mut entries = read_json(&vault);

        // Make a real second entry, then return to the database that precedes it.
        let store = a.open().await;
        renew(&store, a.id, 1).await;
        a.close(store).await;
        let second = read_json(&vault)["entries"]["conn@2"].clone();
        assert!(second.is_object());
        fs::write(&database, saved).unwrap();
        if stored {
            entries["entries"]["conn@2"] = second;
        }
        fs::write(&vault, entries.to_string()).unwrap();
        let store = a.open().await;
        sqlx::raw_sql(
            "INSERT INTO server_operations
                 (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             VALUES ('pending', 'actor_demo', 'connection.write', 'conn',
                 printf('%064d', 0), 0);
             UPDATE server_connections
             SET pending_generation = 2, pending_operation_id = 'pending'",
        )
        .execute(store.pool())
        .await
        .unwrap();
        a.close(store).await;
        // Opening the store removed the entry that nothing had reserved yet.
        fs::write(&vault, entries.to_string()).unwrap();
        let other = snapshot(&b.root);

        a.expect_opened();
        let generation = if stored { 2 } else { 1 };
        let mut found = a.database().await;
        let state = "SELECT state || generation || coalesce(pending_generation, '')
             || coalesce(pending_operation_id, '') FROM server_connections";
        assert_eq!(text(&mut found, state).await, format!("active{generation}"));
        let outcome = "SELECT state FROM server_operations WHERE operation_id = 'pending'";
        let expected = if stored { "succeeded" } else { "failed" };
        assert_eq!(text(&mut found, outcome).await, expected);
        assert_eq!(
            a.entries("vault/model.json"),
            [format!("conn@{generation}")]
        );
        assert!(snapshot(&b.root) == other);

        let store = a.open().await;
        let value = store.read_secret(&model(generation)).await.unwrap();
        assert_eq!(value.expose(), secret(a.id, generation).as_bytes());
        a.close(store).await;
    }
}

const WRITER_ID: &str = "MACRO_SERVER_TEST_WRITER_ID";
const WRITER_ROOT: &str = "MACRO_SERVER_TEST_WRITER_ROOT";
const WRITER_KEY: &str = "MACRO_SERVER_TEST_WRITER_KEY";

/// Not a check by itself: another test runs it in a process it can kill. It
/// replaces the secret without a pause and reports each confirmed generation.
#[tokio::test]
async fn write_until_killed_when_asked() {
    let Ok(id) = std::env::var(WRITER_ID) else {
        return;
    };
    let site = Site {
        id: if id == A { A } else { B },
        root: std::env::var_os(WRITER_ROOT).unwrap().into(),
        credentials: std::env::var_os(WRITER_KEY).unwrap().into(),
    };
    let store = site.open().await;
    let mut generation: i64 =
        sqlx::query_scalar("SELECT coalesce(max(generation), 0) FROM server_connections")
            .fetch_one(store.pool())
            .await
            .unwrap();
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(site.credentials.join("confirmed"))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        renew(&store, site.id, generation).await;
        generation += 1;
        add_project(&store, &format!("project-{generation}"), site.id).await;
        writeln!(log, "{generation}").unwrap();
    }
}

/// Killed with `SIGKILL` when dropped, even after a failed assertion.
struct Writer<'a>(Child, &'a Site);

impl<'a> Writer<'a> {
    fn start(site: &'a Site) -> Self {
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "write_until_killed_when_asked"])
            .env(WRITER_ID, site.id)
            .env(WRITER_ROOT, &site.root)
            .env(WRITER_KEY, &site.credentials)
            .arg("--nocapture")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        Self(child, site)
    }

    /// Wait for a later confirmed generation than `after`.
    fn progress(&mut self, after: i64) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while confirmed(self.1) <= after {
            assert!(self.0.try_wait().unwrap().is_none(), "the writer stopped");
            assert!(Instant::now() < deadline, "the writer is stuck");
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for Writer<'_> {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Generations reported by the writers of a space, without a partial line.
fn confirmations(site: &Site) -> Vec<i64> {
    let log = fs::read_to_string(site.credentials.join("confirmed")).unwrap_or_default();
    let complete = log.rsplit_once('\n').map_or("", |(lines, _)| lines);
    complete.lines().map(|line| line.parse().unwrap()).collect()
}

fn confirmed(site: &Site) -> i64 {
    confirmations(site).last().copied().unwrap_or(0)
}

/// Nothing confirmed is lost, and at most the write in progress is added.
async fn assert_settled(site: &Site) {
    let confirmed = confirmed(site);
    let mut database = site.database().await;
    let generation = number(&mut database, "SELECT generation FROM server_connections").await;
    assert!((confirmed..=confirmed + 1).contains(&generation));
    for (sql, expected) in [
        (
            "SELECT count(*) FROM server_connections
             WHERE state <> 'active' OR pending_generation IS NOT NULL",
            0,
        ),
        (
            "SELECT count(*) FROM server_operations WHERE state = 'accepted'",
            0,
        ),
        (
            "SELECT count(*) FROM server_operations WHERE state = 'succeeded'",
            generation,
        ),
    ] {
        assert_eq!(number(&mut database, sql).await, expected, "{sql}");
    }
    let projects: Vec<String> = sqlx::query_scalar("SELECT id FROM architect_projects")
        .fetch_all(&mut database)
        .await
        .unwrap();
    for generation in confirmations(site) {
        assert!(projects.contains(&format!("project-{generation}")));
    }
    let integrity = text(&mut database, "PRAGMA integrity_check").await;
    assert_eq!(integrity, "ok");
    let owner = "SELECT group_concat(DISTINCT name) FROM architect_projects";
    assert_eq!(text(&mut database, owner).await, site.id);
    assert_eq!(
        site.entries("vault/model.json"),
        [format!("conn@{generation}")]
    );
    for entry in fs::read_dir(site.root.join("vault")).unwrap() {
        assert_eq!(entry.unwrap().file_name(), "model.json");
    }
}

#[tokio::test]
async fn a_killed_process_restarts_while_the_other_space_keeps_running() {
    let spaces = Installation::new();
    let (a, b) = (Site::new(&spaces, A), Site::new(&spaces, B));
    let mut other = Writer::start(&b);
    other.progress(0);
    for round in 0..12 {
        let mut writer = Writer::start(&a);
        writer.progress(confirmed(&a));
        // A different step of the write each time, without choosing which one.
        std::thread::sleep(Duration::from_micros(round * 700));
        drop(writer);

        let progress = confirmed(&b);
        a.expect_opened();
        assert_settled(&a).await;
        b.expect(73);
        other.progress(progress);
    }
    drop(other);
    b.expect_opened();
    assert_settled(&b).await;

    for site in [&a, &b] {
        let store = site.open().await;
        let generation: i64 = sqlx::query_scalar("SELECT generation FROM server_connections")
            .fetch_one(store.pool())
            .await
            .unwrap();
        let value = store.read_secret(&model(generation)).await.unwrap();
        assert_eq!(value.expose(), secret(site.id, generation).as_bytes());
        site.close(store).await;
    }
}

/// Files left when the very first start is killed while SQLite switches the new
/// database to WAL, which still goes through a rollback journal.
const JOURNAL: &str = "data/macro.db-journal";
/// SQLite writes and synchronizes this header before the first change.
const WAL_HEADER: u64 = 32;

#[tokio::test]
async fn the_binary_killed_at_any_time_starts_again() {
    const ROUNDS: u32 = 12;
    let spaces = Installation::new();
    let b = Site::new(&spaces, B);
    fill(&b).await;
    let before = snapshot(&b.root);

    // A first start, then a start of a filled space.
    for filled in [false, true] {
        let mut whole = Duration::ZERO;
        for round in 0..=ROUNDS {
            let trial = Installation::new();
            let a = Site::new(&trial, A);
            if filled {
                fill(&a).await;
            }
            if round == 0 {
                let clock = Instant::now();
                a.expect_opened();
                whole = clock.elapsed();
                continue;
            }
            let mut child = a.command(&a.credentials).spawn().unwrap();
            std::thread::sleep(whole * round / ROUNDS);
            child.kill().unwrap();
            child.wait().unwrap();
            a.expect_opened();
            if filled {
                assert_filled(&a).await;
            }
        }
    }
    b.expect_opened();
    assert!(snapshot(&b.root) == before);
}

/// Both states were observed after a real `SIGKILL`. Nothing was committed, and
/// SQLite empties the database when it is allowed to roll the journal back.
#[tokio::test]
async fn a_first_start_killed_during_the_switch_to_wal_starts_again() {
    let mut refused = Vec::new();
    for page_written in [false, true] {
        let spaces = Installation::new();
        let a = Site::new(&spaces, A);
        let database = a.root.join("data/macro.db");
        fs::write(&database, "").unwrap();
        set_mode(&database, 0o600);
        if page_written {
            let options = SqliteConnectOptions::new().filename(&database);
            let mut connection = options.connect().await.unwrap();
            sqlx::raw_sql("PRAGMA journal_mode = WAL")
                .execute(&mut connection)
                .await
                .unwrap();
            sqlx::Connection::close(connection).await.unwrap();
            assert_eq!(fs::metadata(&database).unwrap().len(), 4096);
        }
        // Magic, no record, nonce, empty original database, sector and page sizes.
        let mut journal = vec![0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
        for field in [0_u32, 7, 0, 512, 4096] {
            journal.extend(field.to_be_bytes());
        }
        journal.resize(512, 0);
        fs::write(a.root.join(JOURNAL), journal).unwrap();
        set_mode(&a.root.join(JOURNAL), 0o600);
        // The second start shows that the refusal is not temporary.
        for _ in 0..2 {
            let (code, error) = a.start_with(&a.credentials);
            if !is_unassociated(code, &error) {
                refused.push(format!("page written: {page_written}, {code:?}: {error}"));
            }
        }
    }
    assert!(refused.is_empty(), "{refused:#?}");
}

/// Observed after a real `SIGKILL` during the synchronization of the header, at
/// the first write that follows a clean stop. The database itself is complete.
#[tokio::test]
async fn a_space_killed_after_the_header_of_its_journal_starts_again() {
    let spaces = Installation::new();
    let a = Site::new(&spaces, A);
    fill(&a).await;
    let data = a.root.join("data");
    let copy = spaces.spaces().join("copy");
    fs::create_dir(&copy).unwrap();
    let options = SqliteConnectOptions::new().filename(data.join("macro.db"));
    let mut connection = options.connect().await.unwrap();
    // A reader creates the index, then the first change starts the journal.
    number(&mut connection, "SELECT count(*) FROM server_space").await;
    for name in ["macro.db", "macro.db-shm"] {
        fs::copy(data.join(name), copy.join(name)).unwrap();
    }
    sqlx::raw_sql("INSERT INTO architect_projects (id, name) VALUES ('late', 'Late')")
        .execute(&mut connection)
        .await
        .unwrap();
    let journal = fs::read(data.join("macro.db-wal")).unwrap();
    fs::write(copy.join("macro.db-wal"), &journal[..WAL_HEADER as usize]).unwrap();
    sqlx::Connection::close(connection).await.unwrap();
    for name in ["macro.db", "macro.db-shm", "macro.db-wal"] {
        fs::copy(copy.join(name), data.join(name)).unwrap();
        set_mode(&data.join(name), 0o600);
    }
    // The second start shows that the refusal is not temporary.
    let starts = [(); 2].map(|_| a.start_with(&a.credentials));
    assert!(
        starts
            .iter()
            .all(|(code, error)| is_unassociated(*code, error)),
        "{starts:#?}"
    );
    assert_filled(&a).await;
}
