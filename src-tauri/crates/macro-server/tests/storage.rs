//! Creation, reopening and refusal of the database, on synthetic spaces.
#![cfg(target_os = "linux")]
mod support;

use macro_server::{
    connections::{ConnectionClass, ConnectionRef, Operation, WriteReason},
    error::SpaceError,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    recovery::resume_and_open,
    store::{ConnectSecret, SpaceStore},
    vault::SpaceKey,
};
use sqlx::{sqlite::SqliteConnectOptions, ConnectOptions, Connection};
use std::{
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use support::*;

async fn open(id: &str, root: &Path) -> Result<SpaceStore, SpaceError> {
    let credentials = root.parent().unwrap();
    create_key(credentials);
    let key = SpaceKey::from_credentials(credentials)?;
    let id = ServerSpaceId::parse(id).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    SpaceStore::open(context.lock().unwrap(), key).await
}

async fn refusal(id: &str, root: &Path) -> &'static str {
    open(id, root).await.unwrap_err().code()
}

async fn execute(store: &SpaceStore, sql: &'static str) {
    sqlx::raw_sql(sql).execute(store.pool()).await.unwrap();
}

async fn text(store: &SpaceStore, sql: &'static str) -> String {
    sqlx::query_scalar(sql)
        .fetch_one(store.pool())
        .await
        .unwrap()
}

#[tokio::test]
async fn a_space_keeps_its_identity_and_its_data_when_reopened() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    let identity = "SELECT space_id || ':' || hold FROM server_space";
    assert_eq!(text(&store, identity).await, format!("{A}:association"));
    assert_eq!(text(&store, "PRAGMA journal_mode").await, "wal");
    let durable: i64 = sqlx::query_scalar("PRAGMA synchronous")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(durable, 2);
    execute(
        &store,
        "INSERT INTO architect_projects (id, name) VALUES ('synthetic', 'Synthetic')",
    )
    .await;
    // Neither the database nor its journals may be readable by other accounts.
    for file in fs::read_dir(a.join("data")).unwrap() {
        let mode = file.unwrap().metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o7777, 0o600);
    }
    let applied = "SELECT group_concat(version || applied_at) FROM schema_migrations";
    let before = text(&store, applied).await;
    store.close().await;

    let store = open(A, &a).await.unwrap();
    assert_eq!(text(&store, identity).await, format!("{A}:association"));
    assert_eq!(text(&store, applied).await, before);
    let name = "SELECT name FROM architect_projects WHERE id = 'synthetic'";
    assert_eq!(text(&store, name).await, "Synthetic");
}

#[tokio::test]
async fn an_open_database_holds_the_lock() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    let context =
        SpaceContext::open(ServerSpaceId::parse(A).unwrap(), a.clone(), effective_uid()).unwrap();
    assert_eq!(context.lock().unwrap_err().code(), "SPACE_LOCKED");
    store.close().await;
    open(A, &a).await.unwrap().close().await;
}

fn lock_code(id: &str, root: &Path) -> &'static str {
    let id = ServerSpaceId::parse(id).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    context.lock().map_or_else(|error| error.code(), |_| "free")
}

/// SQLite closes a dropped connection in its own thread.
async fn wait_until_free(id: &str, root: &Path) {
    for _ in 0..500 {
        if lock_code(id, root) == "free" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the lock was never released");
}

#[tokio::test]
async fn every_user_of_the_database_holds_the_lock() {
    let spaces = Spaces::new();
    let a = spaces.create(A);

    let store = open(A, &a).await.unwrap();
    let pool = store.pool().clone();
    drop(store);
    assert_eq!(lock_code(A, &a), "SPACE_LOCKED");
    sqlx::query("SELECT 1").execute(&pool).await.unwrap();
    // A connection keeps its pool, and the lock, after the last clone.
    let mut connection = pool.acquire().await.unwrap();
    drop(pool);
    sqlx::query("SELECT 1")
        .execute(&mut *connection)
        .await
        .unwrap();
    assert_eq!(lock_code(A, &a), "SPACE_LOCKED");
    drop(connection);
    wait_until_free(A, &a).await;

    // A detached connection no longer belongs to any pool.
    let store = open(A, &a).await.unwrap();
    let mut connection = store.pool().acquire().await.unwrap().detach();
    store.close().await;
    sqlx::query("SELECT count(*) FROM server_space")
        .execute(&mut connection)
        .await
        .unwrap();
    assert_eq!(lock_code(A, &a), "SPACE_LOCKED");
    drop(connection);
    wait_until_free(A, &a).await;
    open(A, &a).await.unwrap().close().await;
}

/// Path, mode and content of everything below a root.
fn snapshot(directory: &Path) -> Vec<(PathBuf, u32, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let metadata = path.symlink_metadata().unwrap();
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

#[tokio::test]
async fn a_database_copied_from_another_space_is_refused_without_a_trace() {
    // Copied after a clean stop, or while open with a part of the data only in
    // the journal, without and then with the index of that journal.
    let copies: [&[&str]; 3] = [
        &["macro.db"],
        &["macro.db", "macro.db-wal"],
        &["macro.db", "macro.db-wal", "macro.db-shm"],
    ];
    for (names, leftovers) in copies.into_iter().flat_map(|c| [(c, false), (c, true)]) {
        let spaces = Spaces::new();
        let (a, b) = (spaces.create(A), spaces.create(B));
        let store = open(B, &b).await.unwrap();
        execute(
            &store,
            "INSERT INTO architect_projects (id, name) VALUES ('private', 'Private')",
        )
        .await;
        let mut running = Some(store);
        if names.len() == 1 {
            running.take().unwrap().close().await;
        }
        for name in names {
            fs::copy(b.join("data").join(name), a.join("data").join(name)).unwrap();
        }
        // The lock is always taken first and its file is allowed.
        assert_eq!(lock_code(A, &a), "free");
        if leftovers {
            // What a normal start would clean up.
            fs::create_dir(a.join("vault")).unwrap();
            set_mode(&a.join("vault"), 0o700);
            fs::write(a.join("vault/.macro-vault-x"), "partial").unwrap();
        }
        let before = snapshot(&a);
        assert_eq!(refusal(A, &a).await, "SPACE_IDENTITY_MISMATCH", "{names:?}");
        assert!(snapshot(&a) == before, "{names:?} {leftovers}");

        // The same files are accepted in their own space.
        let store = match running {
            Some(store) => store,
            None => open(B, &b).await.unwrap(),
        };
        let name = "SELECT name FROM architect_projects WHERE id = 'private'";
        assert_eq!(text(&store, name).await, "Private");
        store.close().await;
    }
}

#[tokio::test]
async fn a_database_left_by_a_killed_process_keeps_its_journal() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    execute(
        &store,
        "INSERT INTO architect_projects (id, name) VALUES ('late', 'Late')",
    )
    .await;
    // SQLite shortens the index before it rebuilds it, and may stop there.
    for index in [None, Some(u64::MAX), Some(0), Some(3)] {
        let copies = Spaces::new();
        let copy = copies.create(A);
        for name in ["macro.db", "macro.db-wal", "macro.db-shm"] {
            fs::copy(a.join("data").join(name), copy.join("data").join(name)).unwrap();
        }
        let shm = copy.join("data/macro.db-shm");
        match index {
            None => fs::remove_file(&shm).unwrap(),
            Some(u64::MAX) => {}
            Some(length) => {
                let file = fs::OpenOptions::new().write(true).open(&shm).unwrap();
                file.set_len(length).unwrap();
            }
        }
        let reopened = open(A, &copy)
            .await
            .unwrap_or_else(|error| panic!("{index:?}: {error:?}"));
        let name = "SELECT name FROM architect_projects WHERE id = 'late'";
        assert_eq!(text(&reopened, name).await, "Late");
        reopened.close().await;
    }
}

#[tokio::test]
async fn a_journal_stopped_in_its_first_change_is_ignored_unless_it_lost_some() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    open(A, &a).await.unwrap().close().await;
    // The index of a reader does not refer to any change.
    let options = SqliteConnectOptions::new().filename(a.join("data/macro.db"));
    let mut connection = options.connect().await.unwrap();
    let count = sqlx::query("SELECT count(*) FROM server_space");
    count.execute(&mut connection).await.unwrap();
    let index = fs::read(a.join("data/macro.db-shm")).unwrap();
    let database = fs::read(a.join("data/macro.db")).unwrap();
    sqlx::raw_sql("INSERT INTO architect_projects (id, name) VALUES ('late', 'Late')")
        .execute(&mut connection)
        .await
        .unwrap();
    let journal = fs::read(a.join("data/macro.db-wal")).unwrap();
    let later_index = fs::read(a.join("data/macro.db-shm")).unwrap();
    connection.close().await.unwrap();

    let write = |root: &Path, index: &[u8], length: usize| {
        for (name, content) in [
            ("macro.db", &database[..]),
            ("macro.db-shm", index),
            ("macro.db-wal", &journal[..length]),
        ] {
            let path = root.join("data").join(name);
            fs::write(&path, content).unwrap();
            set_mode(&path, 0o600);
        }
    };
    for length in [0, 1, 31, 32, 33, 56, 57, 4151, 4152] {
        write(&b, &index, length);
        assert_eq!(lock_code(B, &b), "free");
        let before = snapshot(&b);
        assert_eq!(refusal(B, &b).await, "SPACE_IDENTITY_MISMATCH", "{length}");
        assert!(snapshot(&b) == before, "{length}");

        write(&a, &index, length);
        let store = open(A, &a)
            .await
            .unwrap_or_else(|error| panic!("{length}: {error:?}"));
        assert_eq!(text(&store, "SELECT space_id FROM server_space").await, A);
        store.close().await;
    }
    // Here the index proves that committed changes were cut off.
    write(&a, &later_index, 32);
    let before = snapshot(&a);
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    assert!(snapshot(&a) == before);
}

/// Replace the database of a space by the files of an interrupted change, as
/// after a restoration, which leaves a database that is not in WAL mode.
async fn interrupt_a_change(root: &Path) {
    let data = root.join("data");
    let path = data.join("macro.db");
    let options = SqliteConnectOptions::new().filename(&path);
    let mut connection = options.connect().await.unwrap();
    // A tiny cache sends uncommitted pages to the file.
    sqlx::raw_sql(
        "PRAGMA journal_mode = DELETE;
         INSERT INTO architect_projects (id, name) VALUES ('kept', 'Kept');
         PRAGMA cache_size = 1;
         BEGIN;
         UPDATE architect_projects SET name = 'Lost';
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
         INSERT INTO architect_projects (id, name) SELECT 'lost-' || i, 'Lost' FROM n;",
    )
    .execute(&mut connection)
    .await
    .unwrap();
    let files = ["macro.db", "macro.db-journal"].map(|name| {
        let path = data.join(name);
        (fs::read(&path).unwrap(), path)
    });
    drop(connection);
    for _ in 0..500 {
        if !files[1].1.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for (content, path) in files {
        fs::write(&path, content).unwrap();
        set_mode(&path, 0o600);
    }
}

#[tokio::test]
async fn an_interrupted_change_is_rolled_back_only_in_a_sound_database_of_the_space() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    open(A, &a).await.unwrap().close().await;
    interrupt_a_change(&a).await;
    let database = a.join("data/macro.db");
    let journal = a.join("data/macro.db-journal");
    let (pages, records) = (fs::read(&database).unwrap(), fs::read(&journal).unwrap());
    assert_eq!(records[..4], [0xd9, 0xd5, 0x05, 0xf9]);
    assert!(records[8..12] != [0; 4], "no page was saved");

    // Another space refuses the same files.
    let b = spaces.create(B);
    for path in [&database, &journal] {
        fs::copy(path, b.join("data").join(path.file_name().unwrap())).unwrap();
    }
    assert_eq!(lock_code(B, &b), "free");
    let before = snapshot(&b);
    assert_eq!(refusal(B, &b).await, "SPACE_IDENTITY_MISMATCH");
    assert!(snapshot(&b) == before);

    // Neither a damaged journal nor a lost database is repaired by guessing.
    let mut wrong_magic = records.clone();
    wrong_magic[1] ^= 1;
    let mut wrong_record = records.clone();
    // Last byte of the first record, in its checksum.
    wrong_record[512 + 4 + 4096 + 3] ^= 1;
    let mut empty_original = records.clone();
    empty_original[16..20].fill(0);
    let mut shared = records.clone();
    shared.extend(&records[..8]);
    let cut = records[..512 + 100].to_vec();
    for (case, pages, records) in [
        ("magic", &pages[..], &wrong_magic),
        ("record", &pages, &wrong_record),
        ("cut", &pages, &cut),
        ("claims an empty original", &pages, &empty_original),
        ("shared", &pages, &shared),
        ("garbage", &pages, &b"synthetic".to_vec()),
        ("lost database", &[], &records),
    ] {
        fs::write(&database, pages).unwrap();
        fs::write(&journal, records).unwrap();
        let before = snapshot(&a);
        assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID", "{case}");
        assert!(snapshot(&a) == before, "{case}");
    }

    fs::write(&database, &pages).unwrap();
    fs::write(&journal, &records).unwrap();
    // The path of the binary, which also reads the database by itself.
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, a.clone(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(spaces.path()).unwrap();
    let store = resume_and_open(context.lock().unwrap(), key).await.unwrap();
    let names = "SELECT group_concat(id || name) FROM architect_projects";
    assert_eq!(text(&store, names).await, "keptKept");
    assert_eq!(text(&store, "PRAGMA integrity_check").await, "ok");
    assert_eq!(text(&store, "PRAGMA journal_mode").await, "wal");
    store.close().await;
}

#[tokio::test]
async fn the_journal_of_a_creation_never_empties_a_database_with_tables() {
    let mut journal = vec![0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
    for field in [0_u32, 7, 0, 512, 4096] {
        journal.extend(field.to_be_bytes());
    }
    journal.resize(512, 0);
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let options = SqliteConnectOptions::new()
        .filename(a.join("data/macro.db"))
        .create_if_missing(true);
    let mut connection = options.connect().await.unwrap();
    // The schema of this foreign database fits in its only page.
    sqlx::raw_sql("CREATE VIEW foreign_view AS SELECT 1")
        .execute(&mut connection)
        .await
        .unwrap();
    connection.close().await.unwrap();
    fs::write(a.join("data/macro.db-journal"), journal).unwrap();
    for name in ["macro.db", "macro.db-journal"] {
        set_mode(&a.join("data").join(name), 0o600);
    }
    assert_eq!(fs::metadata(a.join("data/macro.db")).unwrap().len(), 4096);
    assert_eq!(lock_code(A, &a), "free");
    let before = snapshot(&a);
    assert_eq!(refusal(A, &a).await, "SPACE_IDENTITY_MISMATCH");
    assert!(snapshot(&a) == before);
}

#[tokio::test]
async fn a_database_without_an_owner_is_not_adopted() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    execute(&store, "DELETE FROM server_space").await;
    store.close().await;
    // This is also the state of a Desktop profile.
    assert_eq!(refusal(A, &a).await, "SPACE_IDENTITY_MISMATCH");
}

#[tokio::test]
async fn an_unknown_history_is_refused_without_a_write() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    execute(
        &store,
        "INSERT INTO schema_migrations VALUES (99, '099_future', 'synthetic')",
    )
    .await;
    store.close().await;
    let before = fs::read(a.join("data/macro.db")).unwrap();
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    assert!(fs::read(a.join("data/macro.db")).unwrap() == before);

    let b = spaces.create(B);
    let store = open(B, &b).await.unwrap();
    execute(
        &store,
        "UPDATE schema_migrations SET name = 'renamed' WHERE version = 53",
    )
    .await;
    store.close().await;
    assert_eq!(refusal(B, &b).await, "SPACE_STORAGE_INVALID");
}

#[tokio::test]
async fn an_interrupted_creation_starts_again() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let path = a.join("data/macro.db");
    fs::write(&path, "").unwrap();
    set_mode(&path, 0o600);
    let store = open(A, &a).await.unwrap();
    assert_eq!(text(&store, "SELECT space_id FROM server_space").await, A);
}

#[tokio::test]
async fn damaged_shared_or_orphaned_files_are_refused() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let path = a.join("data/macro.db");
    let journal = a.join("data/macro.db-wal");
    let target = spaces.path().join("target");

    symlink(&target, &path).unwrap();
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    assert!(!target.exists());
    fs::remove_file(&path).unwrap();

    fs::write(&path, vec![b'x'; 8192]).unwrap();
    set_mode(&path, 0o600);
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    set_mode(&path, 0o644);
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    fs::remove_file(&path).unwrap();

    // The database was lost, but its journal may hold committed changes.
    fs::write(&journal, "synthetic").unwrap();
    set_mode(&journal, 0o600);
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    assert_eq!(fs::read(&journal).unwrap(), b"synthetic");
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

fn connection(class: ConnectionClass, generation: i64) -> ConnectionRef {
    ConnectionRef {
        id: format!("conn_{class:?}"),
        class,
        binding_sha256: "b".repeat(64),
        generation,
    }
}

#[tokio::test]
async fn each_space_keeps_its_own_secrets_when_reopened() {
    let spaces = Spaces::new();
    let roots = [(A, spaces.create(A)), (B, spaces.create(B))];
    let classes = [ConnectionClass::Model, ConnectionClass::Mcp];
    for (id, root) in &roots {
        let store = open(id, root).await.unwrap();
        for class in classes {
            // The same identifiers in both spaces, with different values.
            store
                .write_secret(
                    &operation(&format!("write_{class:?}")),
                    &connection(class, 0),
                    WriteReason::Reconnection,
                    format!("{id}{class:?}").as_bytes(),
                )
                .await
                .unwrap();
        }
        store
            .set_connect_secret(ConnectSecret::InstanceKey, Some(id.as_bytes()))
            .await
            .unwrap();
        store.close().await;
    }
    for (id, root) in &roots {
        let store = open(id, root).await.unwrap();
        for class in classes {
            let value = store.read_secret(&connection(class, 1)).await.unwrap();
            assert_eq!(value.expose(), format!("{id}{class:?}").as_bytes());
        }
        let key = store.connect_secret(ConnectSecret::InstanceKey).await;
        assert_eq!(key.unwrap().unwrap().expose(), id.as_bytes());
        store.close().await;
    }

    // Revoking in one space changes nothing in the other.
    let (a, b) = (
        open(A, &roots[0].1).await.unwrap(),
        open(B, &roots[1].1).await.unwrap(),
    );
    let mcp = connection(ConnectionClass::Mcp, 1);
    a.revoke_connection(&operation("revoke"), &mcp.id)
        .await
        .unwrap();
    let refused = a.read_secret(&mcp).await.map(|_| ()).unwrap_err();
    assert_eq!(refused.code(), "CONNECTION_REAUTH_REQUIRED");
    assert!(b.read_secret(&mcp).await.is_ok());
    let model = connection(ConnectionClass::Model, 1);
    assert!(a.read_secret(&model).await.is_ok());

    // The vault of another space is refused as a whole and stays as it was.
    a.close().await;
    b.close().await;
    let path = roots[0].1.join("vault/mcp.json");
    fs::copy(roots[1].1.join("vault/mcp.json"), &path).unwrap();
    let before = fs::read(&path).unwrap();
    assert_eq!(refusal(A, &roots[0].1).await, "VAULT_UNAVAILABLE");
    assert_eq!(fs::read(&path).unwrap(), before);
}

#[tokio::test]
async fn connect_secrets_are_replaced_and_removed_separately() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    let (key, session) = (ConnectSecret::InstanceKey, ConnectSecret::ServiceSession);
    assert!(store.connect_secret(key).await.unwrap().is_none());
    for (secret, value) in [(key, "one"), (session, "s"), (key, "two")] {
        store
            .set_connect_secret(secret, Some(value.as_bytes()))
            .await
            .unwrap();
    }
    store.set_connect_secret(session, None).await.unwrap();
    store.close().await;
    let store = open(A, &a).await.unwrap();
    let value = store.connect_secret(key).await.unwrap().unwrap();
    assert_eq!(value.expose(), b"two");
    assert!(store.connect_secret(session).await.unwrap().is_none());
}

#[tokio::test]
async fn a_lost_database_is_not_replaced_while_the_vault_is_in_use() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await.unwrap();
    store
        .set_connect_secret(ConnectSecret::InstanceKey, Some(b"synthetic"))
        .await
        .unwrap();
    store.close().await;
    let identity = fs::read(a.join("connect/identity.json")).unwrap();
    fs::remove_file(a.join("data/macro.db")).unwrap();
    assert_eq!(refusal(A, &a).await, "SPACE_STORAGE_INVALID");
    assert!(!a.join("data/macro.db").exists());
    assert_eq!(fs::read(a.join("connect/identity.json")).unwrap(), identity);
}
