//! Runs the real `diagnose` command on synthetic spaces. Every run compares the
//! whole installation before and after.
#![cfg(target_os = "linux")]
#[path = "support/installation.rs"]
mod installation;
use installation::*;
mod support;

use macro_server::{
    connections::{
        access::{PersonalProvider, PersonalSettings, Protocol},
        providers::{ModelDeclaration, ProviderDeclaration},
        ConnectionClass, ConnectionRef, Operation, WriteReason,
    },
    host::Kind,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::{ConnectSecret, SpaceStore},
    vault::SpaceKey,
};
use std::{
    fs,
    io::{Read, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
    process::Command,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use support::*;

const SECRET: &[u8] = b"synthetic-provider-secret";
const ACCOUNT: &str = "account-synthetic";
const CONNECTION: &str = "connection-synthetic";

/// Name, inode, mode, size, change date and content of everything below.
type Tree = Vec<(String, u64, u32, i64, i64, Vec<u8>)>;

fn tree(directory: &Path) -> Tree {
    let mut found = Vec::new();
    let mut directories = vec![directory.to_owned()];
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            let metadata = path.symlink_metadata().unwrap();
            let contents = if metadata.is_dir() {
                directories.push(path.clone());
                Vec::new()
            } else {
                fs::read(&path).unwrap()
            };
            found.push((
                path.to_str().unwrap().to_owned(),
                metadata.ino(),
                metadata.mode(),
                metadata.ctime(),
                metadata.ctime_nsec(),
                contents,
            ));
        }
    }
    found.sort();
    found
}

struct Report {
    code: Option<i32>,
    text: String,
}

impl Report {
    /// Status of one check.
    #[track_caller]
    fn status(&self, check: &str) -> &str {
        self.text
            .lines()
            .find_map(|line| {
                let mut words = line.split_whitespace();
                let status = words.next()?;
                (words.next()? == check).then_some(status)
            })
            .unwrap_or_else(|| panic!("no check {check}\n{}", self.text))
    }

    #[track_caller]
    fn expect(&self, expected: &[(&str, &str)]) {
        for (check, status) in expected {
            assert_eq!(self.status(check), *status, "{check}\n{}", self.text);
        }
    }
}

/// Run the command, which must change nothing and reveal nothing.
#[track_caller]
fn diagnose(spaces: &Installation, root: &Path, key: bool) -> Report {
    let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
    command
        .env_clear()
        .current_dir("/")
        .args(["diagnose", "--space-id", A, "--root"])
        .arg(root);
    let mut command = with_owners(command, root);
    if key {
        command.env("CREDENTIALS_DIRECTORY", spaces.spaces());
    }
    let state = spaces.path("");
    let before = tree(&state);
    let output = command.output().unwrap();
    assert!(before == tree(&state), "the diagnostic changed a file");
    assert!(output.stderr.is_empty());
    let text = String::from_utf8(output.stdout).unwrap();
    for private in [
        A,
        B,
        state.to_str().unwrap(),
        "/spaces",
        ACCOUNT,
        "relay.example",
        "instance-synthetic",
        CONNECTION,
        "synthetic-provider-secret",
        "model.example.test",
        "demo/report",
        &effective_uid().to_string(),
    ] {
        assert!(!text.contains(private), "{private}\n{text}");
    }
    Report {
        code: output.status.code(),
        text,
    }
}

async fn open(spaces: &Installation, id: &str, root: &Path) -> SpaceStore {
    create_key(spaces.spaces());
    let key = SpaceKey::from_credentials(spaces.spaces()).unwrap();
    let id = ServerSpaceId::parse(id).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap()
}

/// Associate the space and connect a model provider, as the service would.
async fn associate(spaces: &Installation, store: &SpaceStore) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    store
        .set_connect_secret(ConnectSecret::InstanceKey, Some(SECRET))
        .await
        .unwrap();
    sqlx::query(
        "UPDATE server_space SET hold = 'none', relay_origin = 'https://relay.example',
         account_id = ?, instance_id = 'instance-synthetic', rights_validated_at_ms = ?",
    )
    .bind(ACCOUNT)
    .bind(now)
    .execute(store.pool())
    .await
    .unwrap();
    let operation = Operation {
        id: "operation".into(),
        actor: "actor".into(),
        params_sha256: "0".repeat(64),
    };
    let declaration = ProviderDeclaration {
        connection_id: CONNECTION.into(),
        provider_id: "provider-demo".into(),
        destination: "https://model.example.test/v1".into(),
        local_network: false,
        models: vec![ModelDeclaration {
            name: "demo/report".into(),
            model_id: "report".into(),
            efforts: vec![],
        }],
    };
    let connection = ConnectionRef {
        id: CONNECTION.into(),
        class: ConnectionClass::Model,
        binding_sha256: declaration.binding_sha256(),
        generation: 0,
    };
    let receipt = store
        .write_secret(&operation, &connection, WriteReason::Reconnection, SECRET)
        .await
        .unwrap();
    assert!(receipt.succeeded);
    PersonalSettings::save(
        store,
        Kind::Owner,
        0,
        vec![PersonalProvider {
            declaration,
            protocol: Protocol::ChatCompletions,
        }],
        Some("demo/report".into()),
    )
    .await
    .unwrap();
    spaces.write_policy(A, &open_policy("owner"));
}

fn open_policy(kind: &str) -> String {
    format!(
        r#"{{"v":1,"spaceId":"{A}","revision":2,"kind":"{kind}","account":{{"relayOrigin":"https://relay.example","accountId":"{ACCOUNT}"}},"admission":"open","reason":null}}"#
    )
}

const HEALTHY: [(&str, &str); 14] = [
    ("identity", "ok"),
    ("policy", "ok"),
    ("sqlite.identity", "ok"),
    ("sqlite.history", "ok"),
    ("sqlite.integrity", "ok"),
    ("vault.files", "ok"),
    ("vault.key", "ok"),
    ("association", "ok"),
    ("association.key", "ok"),
    ("association.relay", "unverified"),
    ("models", "ok"),
    ("models.provider", "unverified"),
    ("confinement.service", "unverified"),
    ("confinement.tools", "unverified"),
];

#[test]
fn a_space_that_never_started_is_left_without_a_trace() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    let report = diagnose(&spaces, &root, false);
    report.expect(&[
        ("sqlite", "unverified"),
        ("vault.files", "ok"),
        ("vault.key", "unverified"),
        ("association", "unverified"),
        ("models", "unverified"),
        ("service", "unverified"),
    ]);
    assert_ne!(report.code, Some(1), "{}", report.text);
    assert!(!root.join("space.lock").exists());
    // The host knows an account: this space had a database.
    spaces.write_policy(A, &open_policy("owner"));
    let report = diagnose(&spaces, &root, false);
    report.expect(&[("sqlite", "defect")]);
    assert_eq!(report.code, Some(1));
}

#[tokio::test]
async fn a_space_in_use_is_read_beside_its_writer_then_at_rest() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    let store = open(&spaces, A, &root).await;
    associate(&spaces, &store).await;
    assert!(root.join("data/macro.db-wal").metadata().unwrap().len() > 32);
    // A write in progress is neither read nor delayed.
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("UPDATE server_space SET hold = 'restore'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let report = diagnose(&spaces, &root, true);
    report.expect(&HEALTHY);
    report.expect(&[
        ("storage.free", "ok"),
        ("runs.completed", "ok"),
        ("operations", "ok"),
    ]);
    assert_ne!(report.code, Some(1), "{}", report.text);
    tx.commit().await.unwrap();
    diagnose(&spaces, &root, true).expect(&[("association", "defect")]);
    sqlx::query("UPDATE server_space SET hold = 'none'")
        .execute(store.pool())
        .await
        .unwrap();
    store.close().await;
    assert!(!root.join("data/macro.db-wal").exists());
    diagnose(&spaces, &root, true).expect(&HEALTHY);
    // Without the key, the same space is not declared healthy.
    diagnose(&spaces, &root, false).expect(&[("vault.key", "unverified"), ("models", "ok")]);
}

#[tokio::test]
async fn files_left_by_a_kill_are_never_repaired() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    let store = open(&spaces, A, &root).await;
    associate(&spaces, &store).await;
    let names =
        ["macro.db", "macro.db-wal", "macro.db-shm"].map(|name| root.join("data").join(name));
    let left = names.clone().map(|path| fs::read(path).unwrap());
    store.close().await;
    for (path, contents) in names.iter().zip(&left) {
        fs::write(path, contents).unwrap();
        set_mode(path, 0o600);
    }
    diagnose(&spaces, &root, true).expect(&HEALTHY);
    // Only a recovery could read this journal.
    fs::remove_file(&names[2]).unwrap();
    let report = diagnose(&spaces, &root, true);
    report.expect(&[("sqlite", "unverified"), ("association", "unverified")]);
    // An empty journal cannot hold what its index announces.
    fs::write(&names[2], &left[2]).unwrap();
    set_mode(&names[2], 0o600);
    fs::write(&names[1], "").unwrap();
    diagnose(&spaces, &root, true).expect(&[("sqlite", "defect")]);
    for path in &names[1..] {
        fs::remove_file(path).unwrap();
    }
    let journal = root.join("data/macro.db-journal");
    fs::write(&journal, [1; 600]).unwrap();
    set_mode(&journal, 0o600);
    diagnose(&spaces, &root, true).expect(&[("sqlite", "unverified")]);
}

#[tokio::test]
async fn proven_defects_are_named_and_the_other_checks_continue() {
    type Damage = fn(&Installation, &Path);
    let damages: [(&[(&str, &str)], Damage); 9] = [
        (&[("vault.key", "defect"), ("models", "ok")], |spaces, _| {
            fs::write(spaces.spaces().join("space-kek"), [8; 32]).unwrap();
        }),
        (&[("vault.key", "defect")], |spaces, _| {
            fs::remove_file(spaces.spaces().join("space-kek")).unwrap();
        }),
        (
            &[
                ("vault.files", "defect"),
                ("models", "unverified"),
                ("sqlite.integrity", "ok"),
            ],
            |_, root| fs::write(root.join("vault/model.json"), "{}").unwrap(),
        ),
        (&[("vault.files", "ok"), ("models", "defect")], |_, root| {
            fs::remove_file(root.join("vault/model.json")).unwrap();
        }),
        (
            &[("association", "ok"), ("association.key", "defect")],
            |_, root| {
                fs::remove_file(root.join("connect/identity.json")).unwrap();
            },
        ),
        (&[("sqlite", "defect"), ("vault.key", "ok")], |_, root| {
            fs::write(root.join("data/macro.db"), [7; 8192]).unwrap();
        }),
        (
            &[("sqlite.identity", "ok"), ("sqlite.integrity", "defect")],
            |_, root| {
                // The last pages belong to indexes that no other check reads.
                let path = root.join("data/macro.db");
                let mut contents = fs::read(&path).unwrap();
                let end = contents.len();
                contents[end - 4096..].fill(0xff);
                fs::write(path, contents).unwrap();
            },
        ),
        (
            &[("sqlite", "defect"), ("association", "unverified")],
            |_, root| {
                set_mode(&root.join("data/macro.db"), 0o644);
            },
        ),
        (&[("association", "defect")], |spaces, _| {
            let other = open_policy("owner").replace(ACCOUNT, "account-other");
            spaces.write_policy(A, &other);
        }),
    ];
    for (expected, damage) in damages {
        let spaces = Installation::new();
        let root = spaces.create(A);
        let store = open(&spaces, A, &root).await;
        associate(&spaces, &store).await;
        store.close().await;
        damage(&spaces, &root);
        let report = diagnose(&spaces, &root, true);
        report.expect(expected);
        assert_eq!(report.code, Some(1), "{}", report.text);
    }
}

#[tokio::test]
async fn an_older_or_foreign_database_is_not_migrated_nor_read() {
    let spaces = Installation::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    let store = open(&spaces, A, &a).await;
    sqlx::raw_sql(
        "DELETE FROM schema_migrations WHERE version = 59;
         DROP TABLE server_macro_ai_calls; DROP TABLE server_macro_ai_limits;
         DROP TABLE server_macro_ai_withdrawal;",
    )
    .execute(store.pool())
    .await
    .unwrap();
    store.close().await;
    let report = diagnose(&spaces, &a, true);
    report.expect(&[("sqlite.history", "ok"), ("association", "defect")]);
    assert!(report.text.contains("applies 1 migrations"));

    let store = open(&spaces, A, &a).await;
    sqlx::query("INSERT INTO schema_migrations VALUES (999, 'later', '')")
        .execute(store.pool())
        .await
        .unwrap();
    store.close().await;
    diagnose(&spaces, &a, true)
        .expect(&[("sqlite.history", "defect"), ("association", "unverified")]);

    open(&spaces, B, &b).await.close().await;
    fs::copy(b.join("data/macro.db"), a.join("data/macro.db")).unwrap();
    diagnose(&spaces, &a, true).expect(&[("sqlite", "defect"), ("models", "unverified")]);
}

#[tokio::test]
async fn a_guest_depends_on_macro_ai_only() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    let store = open(&spaces, A, &root).await;
    associate(&spaces, &store).await;
    spaces.write_policy(A, &open_policy("guest"));
    diagnose(&spaces, &root, true).expect(&[("models", "defect")]);
    sqlx::query("INSERT INTO server_macro_ai_limits VALUES (1, 'unit', 1, '{}')")
        .execute(store.pool())
        .await
        .unwrap();
    diagnose(&spaces, &root, true).expect(&[("models", "ok")]);
    store.close().await;
}

#[tokio::test]
async fn a_refused_policy_keeps_the_storage_closed() {
    type Damage = fn(&Installation);
    let damages: [Damage; 5] = [
        |spaces| fs::remove_file(spaces.policy(A)).unwrap(),
        |spaces| spaces.write_policy(A, &closed_policy(A, "retired")),
        |spaces| spaces.write_policy(A, &closed_policy(B, "suspended")),
        |spaces| spaces.set_owner(&spaces.policy(A), effective_uid(), effective_uid()),
        |spaces| fs::write(spaces.path(&format!("policy/.closed-{A}")), "").unwrap(),
    ];
    for damage in damages {
        let spaces = Installation::new();
        let root = spaces.create(A);
        open(&spaces, A, &root).await.close().await;
        damage(&spaces);
        let report = diagnose(&spaces, &root, true);
        report.expect(&[
            ("policy", "defect"),
            ("sqlite", "unverified"),
            ("vault", "unverified"),
            ("association", "unverified"),
            ("models", "unverified"),
        ]);
        assert_eq!(report.code, Some(1));
    }
}

#[test]
fn another_identity_gets_no_report() {
    let spaces = Installation::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    set_mode(&a, 0o750);
    for (id, root) in [(A, &b), ("instance-demo", &a), (A, &a)] {
        let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
            .args(["diagnose", "--space-id", id, "--root"])
            .arg(root)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(78));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(error.contains("SPACE_"), "{error}");
        assert!(!error.contains(spaces.spaces().to_str().unwrap()));
    }
}

/// The real service, stopped on its last message while it holds the lock.
#[test]
fn a_running_service_is_recognized_and_keeps_its_lock() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    create_key(spaces.spaces());
    let (mut reader, mut writer) = std::io::pipe().unwrap();
    // SAFETY: resizes a pipe owned by this test.
    let size = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) };
    assert!(size > 0);
    writer.write_all(&vec![b'.'; size as usize]).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
    command
        .env_clear()
        .args(["space", "--space-id", A, "--root"])
        .arg(&root);
    let mut child = with_owners(command, &root)
        .env("CREDENTIALS_DIRECTORY", spaces.spaces())
        .stderr(writer)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let closed = || root.join("vault").exists() && !root.join("data/macro.db-wal").exists();
    while !closed() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(200));
    let report = diagnose(&spaces, &root, true);
    // The service inherits the privileges of this test, unlike in its unit.
    let own = fs::read_to_string("/proc/self/status").unwrap();
    let confined = ["NoNewPrivs:\t1\n", "CapBnd:\t0000000000000000\n"]
        .iter()
        .all(|line| own.contains(line));
    let expected = if confined { "ok" } else { "defect" };
    report.expect(&[("service", "ok"), ("confinement.service", expected)]);
    assert!(child.try_wait().unwrap().is_none());
    let mut output = String::new();
    reader.read_to_string(&mut output).unwrap();
    assert_unassociated(child.wait().unwrap().code(), &output);
    let report = diagnose(&spaces, &root, true);
    report.expect(&[("service", "unverified")]);
}

#[tokio::test]
async fn an_active_secret_cannot_hide_a_changed_destination_or_an_invalid_default() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    let store = open(&spaces, A, &root).await;
    associate(&spaces, &store).await;
    let saved: String = sqlx::query_scalar(
        "SELECT value_json FROM app_settings WHERE key = 'macro-server:personal-models:v1'",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    for (path, value) in [
        (
            "$.providers[0].declaration.destination",
            "https://other.example.test/v1",
        ),
        ("$.default_model", "demo/missing"),
    ] {
        sqlx::query("UPDATE app_settings SET value_json = json_set(?, ?, ?) WHERE key = 'macro-server:personal-models:v1'")
            .bind(&saved).bind(path).bind(value).execute(store.pool()).await.unwrap();
        diagnose(&spaces, &root, true).expect(&[("models", "defect"), ("vault.key", "ok")]);
    }
    store.close().await;
}
