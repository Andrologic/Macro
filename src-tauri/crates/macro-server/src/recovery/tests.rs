//! Synthetic spaces in temporary directories. No service, no real data.
use super::{files, *};
use crate::{
    connect::MANDATE_MS,
    connections::{ConnectionClass, ConnectionRef, Operation, WriteReason},
    identity::{effective_uid, ContextError, ServerSpaceId, SpaceContext},
    store::{ConnectSecret, SpaceStore},
    support::{self, create_key, set_mode, A, B},
    vault::SpaceKey,
};
use std::{
    cell::Cell,
    ffi::{CString, OsStr},
    fs,
    ops::Deref,
    os::unix::{
        ffi::{OsStrExt, OsStringExt},
        fs::{symlink, PermissionsExt},
    },
    path::PathBuf,
    process::Command,
    time::{Duration, Instant},
};

pub(crate) mod relay;

/// Synthetic spaces whose read-only directories are removed too.
struct Spaces(support::Spaces);

impl Spaces {
    fn new() -> Self {
        Self(support::Spaces::new())
    }
}

impl Deref for Spaces {
    type Target = support::Spaces;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Drop for Spaces {
    fn drop(&mut self) {
        let _ = files::remove(self.0.path());
    }
}

const RELAY: &str = "https://relay.example";
/// Every step of a restoration, in order.
const STEPS: [&str; 6] = [
    "prepared",
    "exchanged",
    "secrets",
    "config",
    "installed",
    "recorded",
];

thread_local! {
    static ABORT_AT: Cell<Option<&'static str>> = const { Cell::new(None) };
}

/// Kill the process at the step chosen by `killed_child`.
pub(super) fn reach(step: &str) -> Result<()> {
    if ABORT_AT.get() == Some(step) {
        std::process::abort();
    }
    Ok(())
}

fn lock(id: &str, root: &Path) -> LockedSpace {
    let id = ServerSpaceId::parse(id).unwrap();
    // Independent restorations spawn children concurrently. Between fork and
    // exec a sibling can still hold a copy of the just-closed descriptor.
    // These fixtures have no live owner. The lock tests require immediate refusal.
    let started = Instant::now();
    loop {
        let context = SpaceContext::open(id.clone(), root.to_owned(), effective_uid()).unwrap();
        match context.lock() {
            Err(ContextError::Locked) if started.elapsed() < Duration::from_secs(1) => {
                std::thread::sleep(Duration::from_millis(5));
            }
            result => return result.unwrap(),
        }
    }
}

async fn open(id: &str, root: &Path) -> SpaceStore {
    let credentials = root.parent().unwrap();
    create_key(credentials);
    let key = SpaceKey::from_credentials(credentials).unwrap();
    SpaceStore::open(lock(id, root), key).await.unwrap()
}

async fn execute(store: &SpaceStore, sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_owned()))
        .execute(store.pool())
        .await
        .unwrap_or_else(|error| panic!("{error}: {sql}"));
}

async fn text(store: &SpaceStore, sql: &'static str) -> String {
    sqlx::query_scalar::<_, Option<String>>(sql)
        .fetch_one(store.pool())
        .await
        .unwrap()
        .unwrap_or_else(|| "null".into())
}

fn write(path: &Path, content: &str, mode: u32) {
    fs::write(path, content).unwrap();
    set_mode(path, mode);
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

fn connection(generation: i64) -> ConnectionRef {
    ConnectionRef {
        id: "conn_demo".into(),
        class: ConnectionClass::Mcp,
        binding_sha256: "b".repeat(64),
        generation,
    }
}

/// Add a run of the engine and its deployment. `verdict` is JSON.
async fn add_run(store: &SpaceStore, root: &Path, id: &str, verdict: &str, operation: &str) {
    let folder = root.join(format!("data/agsdl-working-folders/run-{id}"));
    let (folder, hash) = (folder.display(), "c".repeat(64));
    execute(
        store,
        &format!(
            r#"BEGIN;
            INSERT INTO engine_flow030_runs VALUES
                ('{id}', 'flow', 'snap', '0', '{{}}', '{{}}',
                 '{{"verdict":{verdict},"stopping":false,"activations":[]}}');
            INSERT INTO engine_start030_requests VALUES
                ('request-{id}', '{{}}', '{id}', 'flow', 'snap', '0', '{{}}', '{{}}');
            INSERT INTO engine_flow030_owners VALUES
                ('{id}', 'flow', 'snap', '0', '0', 'generation', 'live', '{hash}');
            INSERT INTO architect_launch_runs VALUES
                ('{id}', 'blueprint', 1, '{hash}', NULL, '{folder}', 1, '{{}}');
            INSERT INTO server_deployments VALUES
                ('deploy-{id}', 'system-{id}', 'enabled', 'active', 1);
            INSERT INTO server_deployment_revisions VALUES
                ('deploy-{id}', 1, 'blueprint', 1, '{hash}', '{{}}');
            INSERT INTO server_runs VALUES ('{id}', 'deploy-{id}', 1, {operation}, 5, NULL);
            COMMIT;"#
        ),
    )
    .await;
}

async fn add_operation(store: &SpaceStore, id: &str) {
    let hash = "d".repeat(64);
    execute(
        store,
        &format!(
            "INSERT INTO server_operations VALUES
             ('{id}', 'actor', 'run.start', 'target', '{hash}', 'accepted', NULL, 1)"
        ),
    )
    .await;
}

async fn associate(store: &SpaceStore, instance: &str) {
    execute(
        store,
        &format!(
            "UPDATE server_space SET hold = 'none', relay_origin = '{RELAY}',
             account_id = 'account_demo', instance_id = '{instance}', rights_generation = 3,
             rights_validated_at_ms = 1"
        ),
    )
    .await;
}

/// An associated space with a live run, a reserved deadline, an operation
/// without a receipt, a secret and files of every kind.
async fn populate(id: &str, root: &Path) {
    let store = open(id, root).await;
    associate(&store, "instance_old").await;
    let hash = "e".repeat(64);
    execute(
        &store,
        &format!(
            "INSERT INTO architect_projects (id, name) VALUES ('project', 'Synthetic');
             INSERT INTO architect_blueprints
                 (id, project_id, name, artifact_id, storage_state)
                 VALUES ('blueprint', 'project', 'Synthetic', '{artifact}', 'draft');
             INSERT INTO architect_versions
                 (blueprint_id, number, revision, artifact_id, storage_state, archive_sha256)
                 VALUES ('blueprint', 1, 1, '{artifact}', 'archive', '{hash}');
             INSERT INTO architect_launch_schedules
                 (id, blueprint_id, number, settings_json, timing_json, next_at_ms, inflight_at_ms)
                 VALUES ('schedule', 'blueprint', 1, '{{}}', '{{}}', 20, 10);",
            artifact = "f".repeat(36),
        ),
    )
    .await;
    add_run(&store, root, "live", "null", "NULL").await;
    add_operation(&store, "op_lost").await;
    store
        .write_secret(
            &operation("op_secret"),
            &connection(0),
            WriteReason::Reconnection,
            b"synthetic secret",
        )
        .await
        .unwrap();
    store
        .set_connect_secret(ConnectSecret::InstanceKey, Some(b"synthetic key"))
        .await
        .unwrap();
    store.close().await;

    let folder = root.join("data/agsdl-working-folders/run-live");
    fs::create_dir_all(folder.join("sealed")).unwrap();
    write(&folder.join("script"), "run", 0o755);
    fs::write(folder.join(OsStr::from_bytes(b"\xff\n")), "bytes").unwrap();
    symlink("/outside/target", folder.join("outside")).unwrap();
    symlink(folder.join("script"), folder.join("inside")).unwrap();
    write(&folder.join("sealed/report"), "report", 0o400);
    set_mode(&folder.join("sealed"), 0o500);
    write(&root.join("config/settings.json"), "saved", 0o600);
    write(&root.join("config/.agsdl-machine-id"), "old machine", 0o600);
}

/// Path, mode and content of everything below a directory.
fn snapshot(directory: &Path) -> Vec<(PathBuf, u32, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let metadata = path.symlink_metadata().unwrap();
        let content = if metadata.is_dir() {
            found.extend(snapshot(&path));
            Vec::new()
        } else if metadata.is_symlink() {
            fs::read_link(&path)
                .unwrap()
                .into_os_string()
                .into_encoded_bytes()
        } else {
            fs::read(&path).unwrap()
        };
        found.push((path, metadata.permissions().mode(), content));
    }
    found.sort();
    found
}

fn association(instance: &str) -> Reassociation {
    Reassociation {
        relay_origin: RELAY.into(),
        account_id: "account_demo".into(),
        instance_id: instance.into(),
        rights_generation: 1,
        rights_validated_at_ms: now_ms(),
    }
}

fn stopped(instance: &str, elapsed: i64) -> FormerStop {
    FormerStop {
        relay_origin: RELAY.into(),
        instance_id: instance.into(),
        proof: StopProof::Revoked {
            revoked_at_ms: 1_000,
            observed_at_ms: 1_000 + elapsed,
        },
    }
}

async fn admission(store: &SpaceStore) -> &'static str {
    let mut connection = store.pool().acquire().await.unwrap();
    check_hold(&mut connection)
        .await
        .map_or_else(|error| error.code(), |()| "open")
}

fn code<T: fmt::Debug>(result: Result<T>) -> &'static str {
    result.unwrap_err().code()
}

/// What must hold after any successful restoration of `populate`.
async fn assert_detached(id: &str, root: &Path) {
    assert!(!root.join("vault").exists() && !root.join("connect").exists());
    assert!(!root.join("staging/restore").exists());
    assert!(!root.join("config/.agsdl-machine-id").exists());
    assert_eq!(
        fs::read_to_string(root.join("config/settings.json")).unwrap(),
        "saved"
    );
    let folder = root.join("data/agsdl-working-folders/run-live");
    assert_eq!(
        fs::read(folder.join(OsStr::from_bytes(b"\xff\n"))).unwrap(),
        b"bytes"
    );
    assert_eq!(
        fs::read_link(folder.join("outside")).unwrap(),
        Path::new("/outside/target")
    );
    assert_eq!(
        fs::read_link(folder.join("inside")).unwrap(),
        folder.join("script")
    );
    let mode = |name| {
        fs::metadata(folder.join(name))
            .unwrap()
            .permissions()
            .mode()
            & 0o7777
    };
    assert_eq!(
        (mode("script"), mode("sealed"), mode("sealed/report")),
        (0o700, 0o500, 0o400)
    );

    let store = open(id, root).await;
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    for (sql, expected) in [
        ("SELECT space_id FROM server_space", id),
        (
            "SELECT hold || coalesce(instance_id, '-') FROM server_space",
            "restore-",
        ),
        ("SELECT state FROM server_connections", "reauth_required"),
        ("SELECT mandate FROM server_deployments", "revoked"),
        // The choice of the user is kept, and the reservation is not replayed.
        (
            "SELECT state || s.suspended || s.inflight_at_ms
             FROM server_deployments, architect_launch_schedules s",
            "enabled010",
        ),
        (
            "SELECT state || receipt_json FROM server_operations WHERE operation_id = 'op_lost'",
            r#"unknown{"code":"OUTCOME_UNKNOWN"}"#,
        ),
        ("SELECT system_id FROM engine_stop_quarantine", "live"),
        (
            "SELECT count(*) || '' FROM server_runs WHERE ended_at_ms IS NULL",
            "0",
        ),
        (
            "SELECT group_concat(state) FROM server_operations WHERE kind = 'space.restore'",
            "succeeded",
        ),
    ] {
        assert_eq!(text(&store, sql).await, expected, "{sql}");
    }
    assert_eq!(
        text(&store, "SELECT working_folder FROM architect_launch_runs").await,
        folder.to_str().unwrap()
    );
    let secret = store.read_secret(&connection(1)).await.map(|_| ());
    assert_eq!(secret.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
    let key = store.connect_secret(ConnectSecret::InstanceKey).await;
    assert!(key.unwrap().is_none());
    // The engine and a second start find nothing more to do.
    let report = reconcile(&store).await.unwrap();
    assert!(report.on_hold && report.uncertain_operations.is_empty());
    assert!(report.interrupted_runs.is_empty());
    store.close().await;
}

#[tokio::test]
async fn a_backup_keeps_the_source_intact_and_excludes_what_identifies_it() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    drop(lock(A, &a));
    let before = snapshot(&a);
    let backup = spaces.path().join("backup");
    let report = back_up(lock(A, &a), &backup).await.unwrap();
    assert!(report.omitted.is_empty());
    assert!(snapshot(&a) == before);

    let (manifest, _) = manifest::Manifest::read(&backup).unwrap();
    assert_eq!(manifest.space_id(), A);
    let paths: Vec<_> = manifest.entries.iter().map(|entry| &entry.path.0).collect();
    assert!(paths.contains(&&PathBuf::from("data/macro.db")));
    assert!(paths
        .iter()
        .all(|path| path.starts_with("data") || path.starts_with("config")));
    assert!(!paths.iter().any(|path| path.ends_with(".agsdl-machine-id")));
    for (path, mode, content) in snapshot(&backup) {
        assert_eq!(mode & 0o077, 0, "{path:?}");
        let contains = |secret: &[u8]| content.windows(secret.len()).any(|part| part == secret);
        assert!(!contains(b"synthetic secret") && !contains(b"synthetic key"));
    }
    // Neither an existing backup nor the space itself is written over.
    for destination in [backup, a.join("data/backup"), PathBuf::from("relative")] {
        let refused = back_up(lock(A, &a), &destination).await;
        assert_eq!(code(refused), "BACKUP_DESTINATION_INVALID");
    }
    assert!(snapshot(&a) == before);
}

#[tokio::test]
async fn a_backup_includes_the_journal_of_a_killed_server() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let store = open(A, &a).await;
    execute(&store, "UPDATE architect_projects SET name = 'Late'").await;
    // The files as a kill would leave them.
    let copies = Spaces::new();
    let copy = copies.create(A);
    for name in ["macro.db", "macro.db-wal"] {
        fs::copy(a.join("data").join(name), copy.join("data").join(name)).unwrap();
    }
    store.close().await;
    let before = snapshot(&copy.join("data"));
    let backup = copies.path().join("backup");
    back_up(lock(A, &copy), &backup).await.unwrap();
    assert!(snapshot(&copy.join("data")) == before);

    restore(lock(A, &a), &backup).await.unwrap();
    let store = open(A, &a).await;
    assert_eq!(
        text(&store, "SELECT name FROM architect_projects").await,
        "Late"
    );
}

#[tokio::test]
async fn tools_cannot_prevent_a_backup() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let folder = a.join("data/agsdl-working-folders/run-live");
    let pipe = CString::new(folder.join("pipe").into_os_string().into_vec()).unwrap();
    // SAFETY: the pointer is a valid C string for the duration of the call.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
    write(&folder.join("closed"), "x", 0o000);
    fs::create_dir(folder.join("hidden")).unwrap();
    set_mode(&folder.join("hidden"), 0o000);
    // Fits here, but not in the deeper staging directory of a restoration.
    let mut long = folder.clone();
    while long.as_os_str().len() < 4085 {
        let left = 4085 - long.as_os_str().len();
        long.push("n".repeat(if left > 210 { 200 } else { left.max(2) - 1 }));
    }
    fs::create_dir_all(&long).unwrap();
    let backup = spaces.path().join("backup");
    let report = back_up(lock(A, &a), &backup).await.unwrap();
    let mut expected = ["closed", "hidden", "pipe"]
        .map(|name| Path::new("data/agsdl-working-folders/run-live").join(name))
        .to_vec();
    expected.push(long.strip_prefix(&a).unwrap().to_owned());
    expected.sort();
    assert_eq!(report.omitted, expected);
    restore(lock(A, &a), &backup).await.unwrap();
    assert_detached(A, &a).await;

    // Outside these folders, an incomplete backup is refused.
    write(&a.join("config/closed"), "x", 0o000);
    let second = spaces.path().join("second");
    assert_eq!(
        code(back_up(lock(A, &a), &second).await),
        "RECOVERY_IO_FAILED"
    );
    let left: Vec<_> = fs::read_dir(spaces.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .filter(|name| name != A && name != "backup" && name != "space-kek")
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

#[tokio::test]
async fn a_restored_space_loses_its_accesses_and_repeats_nothing() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    let saved = back_up(lock(A, &a), &backup).await.unwrap();

    // The space goes on, then returns to the backup.
    let store = open(A, &a).await;
    let floor = now_ms() + 5_000_000;
    execute(
        &store,
        &format!(
            "UPDATE server_space SET instance_id = 'instance_current', clock_floor_ms = {floor}"
        ),
    )
    .await;
    store.close().await;
    write(&a.join("config/settings.json"), "changed", 0o600);
    write(&a.join("config/later"), "later", 0o600);

    let report = restore(lock(A, &a), &backup).await.unwrap();
    assert!(report.previous_state_read && report.previous_data_removed);
    assert_eq!(report.backup_created_at_ms, saved.created_at_ms);
    assert_eq!(report.interrupted_runs, ["live"]);
    assert_eq!(report.uncertain_operations, ["op_lost"]);
    // The instance in use, not the older one of the backup.
    assert_eq!(report.former_instances.len(), 1);
    assert_eq!(report.former_instances[0].instance_id, "instance_current");
    assert!(!report.former_instances[0].may_still_run);
    assert!(!a.join("config/later").exists());
    assert_detached(A, &a).await;
    let store = open(A, &a).await;
    let restored: i64 = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(restored, floor);
}

#[tokio::test]
async fn another_server_needs_a_new_space_and_the_end_of_the_former_one() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    let source = snapshot(&a);

    write(&b.join("config/own"), "own", 0o600);
    let refused = restore(lock(B, &b), &backup).await;
    assert_eq!(code(refused), "RESTORE_TARGET_NOT_EMPTY");
    assert_eq!(fs::read_to_string(b.join("config/own")).unwrap(), "own");
    fs::remove_file(b.join("config/own")).unwrap();

    let report = restore(lock(B, &b), &backup).await.unwrap();
    assert_eq!(report.source_space_id, A);
    assert!(report.former_instances[0].may_still_run);
    assert!(snapshot(&a) == source);
    assert_detached(B, &b).await;

    let store = open(B, &b).await;
    let new = association("instance_new");
    let day = MANDATE_MS;
    let refusals = [
        (new.clone(), vec![], "FORMER_SERVER_ACTIVE"),
        (
            new.clone(),
            vec![stopped("instance_old", day - 1)],
            "FORMER_SERVER_ACTIVE",
        ),
        (
            new.clone(),
            vec![stopped("instance_other", day)],
            "FORMER_SERVER_ACTIVE",
        ),
        (
            association("instance_old"),
            vec![stopped("instance_old", day)],
            "FORMER_SERVER_ACTIVE",
        ),
        (
            Reassociation {
                account_id: "account_other".into(),
                ..new.clone()
            },
            vec![stopped("instance_old", day)],
            "SPACE_IDENTITY_MISMATCH",
        ),
        (
            Reassociation {
                rights_validated_at_ms: now_ms() + 60_000,
                ..new.clone()
            },
            vec![stopped("instance_old", day)],
            "INVALID_REQUEST",
        ),
    ];
    for (association, stops, expected) in refusals {
        let refused = release_hold(&store, &association, &stops).await;
        assert_eq!(code(refused), expected);
        assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    }
    let stops = [stopped("instance_old", day)];
    release_hold(&store, &new, &stops).await.unwrap();
    assert_eq!(admission(&store).await, "open");
    // Repeated after a lost answer, then with another instance.
    release_hold(&store, &new, &stops).await.unwrap();
    let other = release_hold(&store, &association("instance_third"), &stops).await;
    assert_eq!(code(other), "RESTORE_HOLD_ABSENT");
    // The accesses still wait for the user.
    let accesses = "SELECT (SELECT state FROM server_connections) || mandate
                    FROM server_deployments";
    assert_eq!(text(&store, accesses).await, "reauth_requiredrevoked");
    store.close().await;
    // It now has its own work, which the backup of another space cannot replace.
    let refused = restore(lock(B, &b), &backup).await;
    assert_eq!(code(refused), "RESTORE_TARGET_NOT_EMPTY");
}

#[tokio::test]
async fn an_acknowledged_revocation_needs_no_delay_and_a_hold_is_inherited() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let first = spaces.path().join("first");
    back_up(lock(A, &a), &first).await.unwrap();
    restore(lock(B, &b), &first).await.unwrap();

    // Restoring the held space again must not forget the server of A.
    let second = spaces.path().join("second");
    back_up(lock(B, &b), &second).await.unwrap();
    let report = restore(lock(B, &b), &second).await.unwrap();
    assert_eq!(report.former_instances.len(), 1);
    assert!(report.former_instances[0].may_still_run);

    let store = open(B, &b).await;
    let new = association("instance_new");
    let early = release_hold(&store, &new, &[stopped("instance_old", 0)]).await;
    assert_eq!(code(early), "FORMER_SERVER_ACTIVE");
    let acknowledged = FormerStop {
        proof: StopProof::Acknowledged,
        ..stopped("instance_old", 0)
    };
    release_hold(&store, &new, &[acknowledged]).await.unwrap();
}

#[tokio::test]
async fn a_withdrawn_space_stays_closed_and_a_later_restoration_still_names_it() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let hash = "c".repeat(64);
    let store = open(A, &a).await;
    execute(
        &store,
        &format!(
            "INSERT INTO server_mandates VALUES
                 ('instance_old', 'mandate-old', 1, 'deploy-live', 1, '{hash}',
                  '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', NULL, 0)"
        ),
    )
    .await;
    // A new secret was reserved, and its value may already be in the vault.
    execute(
        &store,
        &format!(
            "INSERT INTO server_operations
                 (operation_id, actor_id, kind, target_id, params_sha256, state, created_at_ms)
             VALUES ('write-late', 'actor', 'connection.write', 'conn_late', '{hash}', 'accepted', 1);
             INSERT INTO server_connections VALUES
                 ('conn_late', 'model', '{hash}', 'active', 3, 4, 'write-late')"
        ),
    )
    .await;
    withdraw(&store).await.unwrap();
    let closed = "SELECT hold || instance_id || mandate || (SELECT revoked_at FROM server_mandates)
                      || (SELECT group_concat(connection_id || generation) FROM server_connections)
                  FROM server_space, server_deployments";
    let state = text(&store, closed).await;
    assert!(state.starts_with("associationinstance_oldrevoked20"));
    let connections = "SELECT group_concat(DISTINCT state) || (SELECT state FROM server_operations
                           WHERE operation_id = 'write-late')
                       || (SELECT generation FROM server_connections
                           WHERE connection_id = 'conn_late' AND pending_generation IS NULL)
                       FROM server_connections";
    assert_eq!(text(&store, connections).await, "revokedfailed5");
    store.close().await;

    // Neither a restart nor a repetition opens it, nor changes the first date.
    let store = open(A, &a).await;
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    withdraw(&store).await.unwrap();
    assert_eq!(text(&store, closed).await, state);
    let released = release_hold(&store, &association("instance_new"), &[]).await;
    assert_eq!(code(released), "RESTORE_HOLD_ABSENT");
    store.close().await;

    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    let report = restore(lock(B, &b), &backup).await.unwrap();
    assert_eq!(report.former_instances[0].instance_id, "instance_old");
    // A restored space keeps its own hold, which asks for more proofs.
    let store = open(B, &b).await;
    assert_eq!(code(withdraw(&store).await), "INVALID_REQUEST");
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
}

#[tokio::test]
async fn a_damaged_backup_changes_nothing() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    let staging = a.join("staging");
    fs::create_dir(&staging).unwrap();
    set_mode(&staging, 0o700);
    let before = snapshot(&a);

    type Damage = (&'static str, fn(&Path));
    let damage: [Damage; 6] = [
        ("content", |path| {
            let file = path.join("files/00000000");
            let mut bytes = fs::read(&file).unwrap();
            bytes[0] ^= 1;
            fs::write(file, bytes).unwrap();
        }),
        ("size", |path| {
            fs::write(path.join("files/00000000"), "short").unwrap();
        }),
        ("missing", |path| {
            fs::remove_file(path.join("files/00000000")).unwrap();
        }),
        ("manifest", |path| {
            let file = path.join("manifest.json");
            let text = fs::read_to_string(&file).unwrap();
            fs::write(file, text.replace(A, B)).unwrap();
        }),
        ("checksum", |path| {
            fs::remove_file(path.join("manifest.sha256")).unwrap();
        }),
        ("escape", |path| {
            rewrite(path, |manifest| {
                let config = &mut manifest["entries"][0]["path"];
                *config = encoded("config/../../escape").into();
            });
        }),
    ];
    for (name, damage) in damage {
        let copy = spaces.path().join(name);
        copy_tree(&backup, &copy);
        damage(&copy);
        assert_eq!(
            code(restore(lock(A, &a), &copy).await),
            "BACKUP_INVALID",
            "{name}"
        );
        assert!(snapshot(&a) == before, "{name}");
    }
    let newer = spaces.path().join("newer");
    copy_tree(&backup, &newer);
    rewrite(&newer, |manifest| {
        manifest["format"] = "macro-space-backup/2".into();
    });
    let refused = restore(lock(A, &a), &newer).await;
    assert_eq!(code(refused), "BACKUP_INCOMPATIBLE");
    assert!(snapshot(&a) == before);
}

fn encoded(path: &str) -> String {
    manifest::Encoded(path.into()).into()
}

/// Change a manifest and its checksum.
fn rewrite(backup: &Path, change: impl FnOnce(&mut Value)) {
    let path = backup.join("manifest.json");
    let mut manifest = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    change(&mut manifest);
    let bytes = serde_json::to_vec(&manifest).unwrap();
    fs::write(backup.join("manifest.sha256"), files::sha256(&bytes)).unwrap();
    fs::write(path, bytes).unwrap();
}

/// Copy a backup, which only has directories and regular files.
fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn a_manifest_cannot_write_through_a_link_or_restore_excluded_files() {
    let spaces = Spaces::new();
    let backup = spaces.path();
    let id = ServerSpaceId::parse(A).unwrap();
    let file = |path: &str| {
        serde_json::json!({
            "path": encoded(path), "kind": "file", "mode": 0o600, "size": 0, "sha256": ""
        })
    };
    let link = serde_json::json!({
        "path": encoded("config/link"), "kind": "link", "target": encoded("/outside")
    });
    let directory = |path: &str, mode: u32| serde_json::json!({ "path": encoded(path), "kind": "directory", "mode": mode });
    manifest::Manifest::new(&id, Path::new("/root"), 1)
        .write(backup)
        .unwrap();
    let check = |entries: Vec<Value>| {
        rewrite(backup, |manifest| manifest["entries"] = entries.into());
        manifest::Manifest::read(backup).is_ok()
    };
    let database = || file("data/macro.db");
    assert!(check(vec![
        directory("config/a", 0o500),
        file("config/a/b"),
        database()
    ]));
    assert!(check(vec![link.clone(), database()]));
    for refused in [
        vec![],
        vec![link, file("config/link/file"), database()],
        vec![file("config/a/b"), database()],
        vec![file("config/a"), file("config/a"), database()],
        vec![database(), file("config/a")],
        vec![file("config/.agsdl-machine-id"), database()],
        vec![database(), file("data/macro.db-wal")],
        vec![file("connect/identity.json"), database()],
        vec![file("/config/a"), database()],
        vec![file("config//a"), database()],
        vec![file("config/a/"), database()],
        vec![directory("config", 0o700), database()],
        vec![directory("config/a", 0o777), database()],
    ] {
        assert!(!check(refused.clone()), "{refused:?}");
    }
}

#[tokio::test]
async fn a_backup_repairs_a_damaged_space_but_never_a_foreign_one() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();

    // A history unknown to this binary stays readable: return after an update.
    let store = open(A, &a).await;
    execute(
        &store,
        "INSERT INTO schema_migrations VALUES (99, '099_future', 'synthetic');
         UPDATE server_space SET instance_id = 'instance_current'",
    )
    .await;
    store.close().await;
    let report = restore(lock(A, &a), &backup).await.unwrap();
    assert!(report.previous_state_read);
    assert_eq!(report.former_instances[0].instance_id, "instance_current");

    write(&a.join("data/macro.db"), &"x".repeat(8192), 0o600);
    let report = restore(lock(A, &a), &backup).await.unwrap();
    assert!(!report.previous_state_read);
    assert_eq!(report.former_instances[0].instance_id, "instance_old");
    assert!(report.former_instances[0].may_still_run);
    assert_detached(A, &a).await;

    open(B, &b).await.close().await;
    fs::copy(b.join("data/macro.db"), a.join("data/macro.db")).unwrap();
    let before = snapshot(&a);
    let refused = restore(lock(A, &a), &backup).await;
    assert_eq!(code(refused), "SPACE_IDENTITY_MISMATCH");
    assert!(snapshot(&a) == before);
}

/// Body of the process killed by the next test. Does nothing on its own.
#[tokio::test]
async fn killed_child() {
    let Some(step) = std::env::var_os("MACRO_RECOVERY_TEST_STEP") else {
        return;
    };
    let path = |name| PathBuf::from(std::env::var_os(name).unwrap());
    let (root, backup) = (
        path("MACRO_RECOVERY_TEST_ROOT"),
        path("MACRO_RECOVERY_TEST_BACKUP"),
    );
    let id = root.file_name().unwrap().to_str().unwrap().to_owned();
    ABORT_AT.set(STEPS.into_iter().find(|known| step == *known));
    restore(lock(&id, &root), &backup).await.unwrap();
}

fn kill_at(step: &str, root: &Path, backup: &Path) {
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "recovery::tests::killed_child"])
        .env("MACRO_RECOVERY_TEST_STEP", step)
        .env("MACRO_RECOVERY_TEST_ROOT", root)
        .env("MACRO_RECOVERY_TEST_BACKUP", backup)
        .output()
        .unwrap()
        .status;
    assert_eq!(
        std::os::unix::process::ExitStatusExt::signal(&status),
        Some(libc::SIGABRT),
        "{step}"
    );
}

#[tokio::test]
async fn a_restoration_killed_at_any_step_is_undone_or_completed() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let backup = &spaces.path().join("backup");
    back_up(lock(A, &a), backup).await.unwrap();
    // The cases are independent and mostly wait for the disk.
    std::thread::scope(|scope| {
        for id in [A, B] {
            for step in STEPS {
                scope.spawn(move || {
                    tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap()
                        .block_on(kill_and_resume(id, step, backup));
                });
            }
        }
    });
}

async fn kill_and_resume(id: &str, step: &str, backup: &Path) {
    let targets = Spaces::new();
    let root = targets.create(id);
    if id == A {
        populate(A, &root).await;
        write(&root.join("config/settings.json"), "changed", 0o600);
    }
    kill_at(step, &root, backup);

    let resumed = resume_restore(lock(id, &root)).await.unwrap();
    match step {
        "prepared" => {
            assert!(resumed.is_none());
            assert!(!root.join("staging/restore").exists());
            if id == A {
                let settings = fs::read_to_string(root.join("config/settings.json"));
                assert_eq!(settings.unwrap(), "changed");
                let store = open(A, &root).await;
                assert_eq!(admission(&store).await, "open");
                assert!(store.read_secret(&connection(1)).await.is_ok());
                store.close().await;
            }
            restore(lock(id, &root), backup).await.unwrap();
        }
        "recorded" => assert!(resumed.is_none()),
        _ => assert_eq!(resumed.unwrap().interrupted_runs, ["live"], "{step}"),
    }
    assert_detached(id, &root).await;
    assert!(resume_restore(lock(id, &root)).await.unwrap().is_none());
}

#[tokio::test]
async fn a_new_restoration_accepts_a_missing_configuration() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    for staging_lost in [false, true] {
        kill_at("config", &b, &backup);
        assert!(!b.join("config").exists());
        if staging_lost {
            files::remove(&b.join("staging/restore")).unwrap();
        }
        // Without `resume_restore`.
        restore(lock(B, &b), &backup).await.unwrap();
        assert_detached(B, &b).await;
        for name in ["data", "config", "vault", "connect"] {
            files::remove(&b.join(name)).unwrap();
        }
        for name in ["data", "config"] {
            files::create_private_directory(&b.join(name)).unwrap();
        }
    }
}

#[tokio::test]
async fn the_same_identifier_does_not_prove_that_the_former_server_stopped() {
    let (first, second) = (Spaces::new(), Spaces::new());
    let a = first.create(A);
    populate(A, &a).await;
    let backup = first.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    // The operator recreated the space elsewhere under the same name.
    let copy = second.create(A);
    let report = restore(lock(A, &copy), &backup).await.unwrap();
    assert!(report.former_instances[0].may_still_run);
}

#[tokio::test]
async fn an_unfinished_restoration_keeps_the_hold_and_can_start_again() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    kill_at("secrets", &b, &backup);

    // Even if the caller forgot to resume it.
    let store = open(B, &b).await;
    assert!(!can_prepare_association(&store).await.unwrap());
    assert!(matches!(
        crate::connect::keys::initialize(&store, &[7; 32]).await,
        Err(SpaceError::GenerationConflict)
    ));
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    let stops = [stopped("instance_old", MANDATE_MS)];
    let refused = release_hold(&store, &association("instance_new"), &stops).await;
    assert_eq!(code(refused), "RESTORE_UNFINISHED");
    store.close().await;
    let mixed = back_up(lock(B, &b), &spaces.path().join("mixed")).await;
    assert_eq!(code(mixed), "RESTORE_UNFINISHED");

    // Something else emptied the staging directory.
    files::remove(&b.join("staging/restore")).unwrap();
    let lost = resume_restore(lock(B, &b)).await;
    assert_eq!(code(lost), "RESTORE_UNFINISHED");
    let report = restore(lock(B, &b), &backup).await.unwrap();
    assert!(report.former_instances[0].may_still_run);
    assert_detached(B, &b).await;
}

#[tokio::test]
async fn a_start_reconciles_receipts_and_runs_without_repeating_them() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let store = open(A, &a).await;
    add_operation(&store, "op_started").await;
    add_run(&store, &a, "stopped", "null", "'op_started'").await;
    add_run(&store, &a, "finished", r#""completed""#, "NULL").await;
    // What the engine does at startup to a run it cannot adopt.
    execute(
        &store,
        "UPDATE engine_flow030_owners SET status = 'revoked' WHERE system_id = 'stopped'",
    )
    .await;

    let report = reconcile(&store).await.unwrap();
    let expected = StartupReport {
        on_hold: false,
        interrupted_runs: vec!["stopped".into()],
        uncertain_operations: vec!["op_lost".into()],
        started_operations: vec![StartedOperation {
            operation_id: "op_started".into(),
            system_id: "stopped".into(),
        }],
    };
    assert_eq!(report, expected);
    // The run that the engine still owns remains the only active one.
    let open_runs = "SELECT group_concat(system_id) FROM server_runs WHERE ended_at_ms IS NULL";
    assert_eq!(text(&store, open_runs).await, "live");
    let again = reconcile(&store).await.unwrap();
    assert!(again.interrupted_runs.is_empty() && again.uncertain_operations.is_empty());
    assert_eq!(again.started_operations, expected.started_operations);
}

#[tokio::test]
async fn a_space_never_associated_is_on_hold_too() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    let store = open(A, &a).await;
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    let refused = release_hold(&store, &association("instance_new"), &[]).await;
    assert_eq!(code(refused), "RESTORE_HOLD_ABSENT");
    store.close().await;
    // Nothing was ever saved here.
    let b = spaces.create(B);
    let empty = back_up(lock(B, &b), &spaces.path().join("backup")).await;
    assert_eq!(code(empty), "SPACE_STORAGE_INVALID");
}

#[tokio::test]
async fn successive_backups_require_both_instances_to_stop() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    for instance in ["instance_old", "instance_next"] {
        let store = open(A, &a).await;
        associate(&store, instance).await;
        store.close().await;
        let backup = spaces.path().join(instance);
        back_up(lock(A, &a), &backup).await.unwrap();
        restore(lock(B, &b), &backup).await.unwrap();
    }
    let store = open(B, &b).await;
    let new = association("instance_new");
    let stops = [
        stopped("instance_old", MANDATE_MS),
        stopped("instance_next", MANDATE_MS),
    ];
    assert_eq!(
        code(release_hold(&store, &new, &stops[..1]).await),
        "FORMER_SERVER_ACTIVE"
    );
    release_hold(&store, &new, &stops).await.unwrap();
}

#[tokio::test]
async fn interrupted_retry_cannot_complete_the_previous_exchange() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    kill_at("secrets", &b, &backup);
    files::remove(&b.join("staging/restore")).unwrap();
    kill_at("prepared", &b, &backup);
    assert_eq!(
        code(resume_restore(lock(B, &b)).await),
        "RESTORE_UNFINISHED"
    );
    assert!(!b.join("config/settings.json").exists());
    restore(lock(B, &b), &backup).await.unwrap();
    assert_detached(B, &b).await;
}

#[tokio::test]
async fn startup_resumes_between_config_renames_under_one_lock() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    populate(A, &a).await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &a), &backup).await.unwrap();
    kill_at("config", &b, &backup);
    assert!(!b.join("config").exists());
    let key = SpaceKey::from_credentials(spaces.path()).unwrap();
    let store = resume_and_open(lock(B, &b), key).await.unwrap();
    assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
    store.close().await;
    for name in ["vault", "connect"] {
        assert!(files::is_vacant(&b.join(name)).unwrap());
    }
    assert!(!b.join("staging/restore").exists());
    assert_eq!(
        fs::read_to_string(b.join("config/settings.json")).unwrap(),
        "saved"
    );
}

#[tokio::test]
async fn startup_never_cleans_through_a_link_to_another_staging_area() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    files::create_private_directory(&b.join("restore")).unwrap();
    symlink(&b, a.join("staging")).unwrap();
    assert!(resume_restore(lock(A, &a)).await.is_err());
    assert!(b.join("restore").is_dir());
}

#[tokio::test]
async fn archive_moves_only_a_finished_private_run_without_overwriting_or_following_links() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let parent = a.join("data/agsdl-working-folders");
    let source = parent.join("run-live");
    let outside = spaces.path().join("archive");
    files::create_private_directory(&outside).unwrap();
    files::create_private_directory(&outside.join("data")).unwrap();
    let account = crate::host::Account {
        relay_origin: RELAY.into(),
        account_id: "account_demo".into(),
    };
    let destination = outside.join("saved");
    for path in [&parent, &source] {
        set_mode(path, 0o700);
    }
    assert!(archive_run(lock(A, &a), &account, "live", &destination)
        .await
        .is_err());
    let store = open(A, &a).await;
    execute(&store, "UPDATE server_runs SET ended_at_ms = 9").await;
    store.close().await;
    assert!(archive_run(lock(A, &a), &account, "live", &destination)
        .await
        .is_err());
    let store = open(A, &a).await;
    execute(
        &store,
        "UPDATE engine_flow030_owners SET status = 'revoked'",
    )
    .await;
    store.close().await;
    assert!(
        archive_run(lock(A, &a), &account, "live", &a.join("inside"))
            .await
            .is_err()
    );
    assert!(
        archive_run(lock(A, &a), &account, "live", &outside.join("data"))
            .await
            .is_err()
    );
    let hidden = parent.join("other");
    fs::rename(&source, &hidden).unwrap();
    symlink(&outside, &source).unwrap();
    assert!(archive_run(lock(A, &a), &account, "live", &destination)
        .await
        .is_err());
    fs::remove_file(&source).unwrap();
    fs::rename(&hidden, &source).unwrap();
    archive_run(lock(A, &a), &account, "live", &destination)
        .await
        .unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read(destination.join("script")).unwrap(), b"run");
    assert_eq!(
        fs::read_link(destination.join("outside")).unwrap(),
        Path::new("/outside/target")
    );
    let store = open(A, &a).await;
    assert_eq!(
        text(&store, "SELECT system_id FROM server_runs").await,
        "live"
    );
    store.close().await;
}

#[tokio::test]
async fn delete_removes_only_a_settled_run_and_keeps_what_others_use() {
    const FINISH: &str = "UPDATE server_runs SET ended_at_ms = 9;
        UPDATE engine_flow030_owners SET status = 'revoked';
        UPDATE engine_flow030_runs SET state_json =
            '{\"verdict\":\"succeeded\",\"stopping\":false,\"activations\":[]}'";
    let spaces = Spaces::new();
    let a = spaces.create(A);
    populate(A, &a).await;
    let store = open(A, &a).await;
    add_run(&store, &a, "other", "null", "NULL").await;
    store.close().await;
    let account = crate::host::Account {
        relay_origin: RELAY.into(),
        account_id: "account_demo".into(),
    };
    let folders = a.join("data/agsdl-working-folders");
    let copies = a.join("config/agsdl-snapshots");
    let copy = copies.join("c".repeat(64));
    let outside = spaces.path().join("outside");
    for path in [&copy, &folders.join("run-other"), &outside] {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("kept"), "content").unwrap();
    }
    symlink(&outside, folders.join("run-live/link")).unwrap();
    let delete = async |run: &str| delete_run(lock(A, &a), &account, run).await;
    let code = |result: Result<()>| result.unwrap_err().code();
    let change = async |sql: &str| {
        let store = open(A, &a).await;
        execute(&store, sql).await;
        store.close().await;
    };

    // Every part of the evidence is required.
    assert_eq!(code(delete("live").await), "RUN_NOT_FINISHED");
    change("UPDATE server_runs SET ended_at_ms = 9").await;
    assert_eq!(code(delete("live").await), "RUN_NOT_FINISHED");
    change(FINISH).await;
    let control = "INSERT INTO server_operations VALUES ('op_stop', 'actor', 'run.stop',
        '{\"run_id\":\"live\"}', hex(zeroblob(32)), 'accepted', NULL, 1)";
    let settled = "UPDATE server_operations SET state = 'succeeded', receipt_json = '{}'
        WHERE operation_id = 'op_stop'";
    let due = "INSERT INTO server_departures VALUES ('schedule', 7, 7, 'deploy-live', 1,
        'account_demo', 'instance_old', 'space', 'reserved', NULL, 'live')";
    for (pending, undo) in [
        (
            "UPDATE engine_flow030_owners SET status = 'live'",
            "UPDATE engine_flow030_owners SET status = 'revoked'",
        ),
        (
            "INSERT INTO engine_stop_quarantine VALUES ('live', 'flow')",
            "DELETE FROM engine_stop_quarantine",
        ),
        (
            "UPDATE engine_flow030_runs SET state_json =
                '{\"verdict\":\"succeeded\",\"activations\":[{\"physical\":true}]}'",
            FINISH,
        ),
        (control, settled),
        (due, "UPDATE server_departures SET state = 'started'"),
    ] {
        change(pending).await;
        assert_eq!(code(delete("live").await), "RUN_NOT_FINISHED", "{pending}");
        change(undo).await;
    }
    change("UPDATE server_space SET hold = 'restore'").await;
    assert_eq!(code(delete("live").await), "SPACE_ADMISSION_CLOSED");
    change("UPDATE server_space SET hold = 'none'").await;
    let stranger = crate::host::Account {
        account_id: "account_other".into(),
        ..account.clone()
    };
    let refused = delete_run(lock(A, &a), &stranger, "live").await;
    assert_eq!(code(refused), "SPACE_ADMISSION_CLOSED");
    assert!(folders.join("run-live/link").exists());

    delete("live").await.unwrap();
    assert!(!folders.join("run-live").exists());
    assert!(outside.join("kept").exists());
    // The other run has the same copy of the version.
    assert!(copy.join("kept").exists() && folders.join("run-other/kept").exists());
    let store = open(A, &a).await;
    for (query, kept) in [
        ("SELECT group_concat(system_id) FROM server_runs", "other"),
        (
            "SELECT group_concat(system_id) FROM engine_flow030_runs",
            "other",
        ),
        ("SELECT system_id FROM server_departures", "live"),
        (
            "SELECT state FROM server_operations WHERE operation_id = 'op_stop'",
            "succeeded",
        ),
        (
            "SELECT deployment_id FROM server_deployment_revisions ORDER BY 1",
            "deploy-live",
        ),
        ("SELECT count(*) || '' FROM architect_versions", "1"),
        ("SELECT count(*) || '' FROM operate_run_deletions", "0"),
    ] {
        assert_eq!(text(&store, query).await, kept, "{query}");
    }
    store.close().await;

    // As if a stop had come after the commit: a repetition removes what is left.
    fs::create_dir(folders.join("run-live")).unwrap();
    assert_eq!(code(delete("live").await), "RUN_NOT_FOUND");
    assert!(!folders.join("run-live").exists());
    delete("other").await.unwrap();
    assert!(!copy.exists() && !folders.join("run-other").exists());
}
