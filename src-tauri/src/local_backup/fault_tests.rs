use super::*;
use crate::{
    architect_library::{migration, storage::Storage},
    db::{
        self,
        architect_library::{storage_index as index, VersionKey},
    },
};
use tokio::process::Command;

const BLUEPRINT: &str = "11111111-1111-4111-8111-111111111111";
const FAULT_ACTIONS: &[&str] = &[
    "crash",
    "EACCES",
    "ENOSPC",
    "EIO",
    "ENAMETOOLONG",
    "EEXIST",
    "persistent-EIO",
];
const CHILD_TEST: &str = "local_backup::fault_tests::fault_child";

fn extended() -> bool {
    std::env::var_os("MACRO_TEST_PROFILE_EXHAUSTIVE").is_some()
}

fn envelope(annexes: BTreeMap<String, String>) -> Vec<u8> {
    let source = serde_json::json!({
        "contract": "agsdl-0.4.0",
        "id": "qualification",
        "title": "Profile qualification",
        "agents": {
            "reviewer": {"harness": "codex", "permissions": "read-only", "instructions": "Review."}
        }
    });
    format!(
        " \r\n {} \r\n ",
        serde_json::json!({"source": source.to_string(), "annexes": annexes})
    )
    .into_bytes()
}

async fn seed(data: &Path, rows: &[(&str, &[u8])]) {
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    sqlx::query(
        "INSERT INTO architect_projects(id,name) VALUES ('project','Profile qualification')",
    )
    .execute(&pool)
    .await
    .unwrap();
    for (id, bytes) in rows {
        sqlx::query(
            "INSERT INTO architect_blueprints(id,project_id,name,last_number,document)
             VALUES (?,'project','Qualification',1,CAST(? AS TEXT))",
        )
        .bind(id)
        .bind(bytes)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO architect_versions(blueprint_id,number,revision,document)
             VALUES (?,1,1,CAST(? AS TEXT))",
        )
        .bind(id)
        .bind(bytes)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query("INSERT INTO architect_legacy_import VALUES (1,?,0)")
        .bind(rows.len() as i64)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
}

fn generated_envelopes() -> Vec<(Vec<u8>, bool)> {
    let mut cases = vec![
        (envelope(BTreeMap::new()), false),
        (
            envelope(BTreeMap::from([
                ("CON.md".into(), "reserved".into()),
                ("a-long~1.md".into(), "8.3 alias".into()),
                ("com¹.txt".into(), "reserved".into()),
                ("trailing.".into(), "invalid component".into()),
                ("Notes/A.md".into(), "directory spelling 1".into()),
                ("notes/B.md".into(), "directory spelling 2".into()),
                ("file.md".into(), "case 1".into()),
                ("File.md".into(), "case 2".into()),
                ("café.md".into(), "NFC".into()),
                ("cafe\u{301}.md".into(), "NFD".into()),
                ("x".repeat(256), "long component".into()),
                (vec!["x"; 65].join("/"), "deep".into()),
            ])),
            false,
        ),
        (
            envelope(BTreeMap::from([(
                "large.md".into(),
                "a".repeat(if extended() { 64 << 20 } else { 9 << 20 }),
            )])),
            false,
        ),
        // This member fits the relative-path grammar, but exceeds the
        // absolute staging budget even at a short profile root.
        (
            envelope(BTreeMap::from([(
                format!("{}/end.md", vec!["x".repeat(252); 16].join("/")),
                "overlong".into(),
            )])),
            cfg!(unix),
        ),
        (
            br#" {"source":1,"annexes":{},"future":[null,true]} "#.to_vec(),
            true,
        ),
    ];
    let base = envelope(BTreeMap::from([(
        "key-position".into(),
        "value-position".into(),
    )]));
    for field in [b"key-position".as_slice(), b"value-position"] {
        let start = base
            .windows(field.len())
            .position(|window| window == field)
            .unwrap();
        for offset in 0..field.len() {
            if extended() || [0, field.len() / 2, field.len() - 1].contains(&offset) {
                let mut invalid = base.clone();
                invalid[start + offset] = 0xff;
                cases.push((invalid, true));
            }
        }
    }
    let mut extra = envelope(BTreeMap::new());
    let end = extra.iter().rposition(|byte| *byte == b'}').unwrap();
    extra.splice(end..end, br#","future":{"number":123456789012345678901234567890,"exponent":1e999,"negativeZero":-0},"future":[true,null]"#.iter().copied());
    cases.push((extra, false));
    let mut missing: serde_json::Value =
        serde_json::from_slice(&envelope(BTreeMap::new())).unwrap();
    let mut source: serde_json::Value =
        serde_json::from_str(missing["source"].as_str().unwrap()).unwrap();
    source["agents"]["reviewer"]["instructions"] =
        serde_json::json!([{"uri": format!("{}/end.md", vec!["x".repeat(252); 16].join("/"))}]);
    missing["source"] = serde_json::Value::String(source.to_string());
    cases.push((serde_json::to_vec(&missing).unwrap(), true));
    cases
}

async fn assert_originals(data: &Path, rows: &[(&str, &[u8])]) {
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    let storage = Storage::new(data);
    for (id, expected) in rows {
        for number in [None, Some(1)] {
            let output = data
                .parent()
                .unwrap()
                .join(format!("original-{id}-{number:?}"));
            storage
                .export_original(&pool, (*id).into(), 1, number, &output)
                .await
                .unwrap();
            assert!(
                fs::read(&output).unwrap() == *expected,
                "original bytes changed for {id}/{number:?}"
            );
            fs::remove_file(output).unwrap();
        }
    }
    pool.close().await;
}

fn artifact_hashes(archive: &Archive) -> BTreeMap<String, (String, bool)> {
    archive
        .files
        .iter()
        .filter(|(name, _)| name.starts_with(ARCHITECT_FILES))
        .map(|(name, entry)| (name.clone(), (entry.sha256.clone(), entry.executable)))
        .collect()
}

fn assert_staging_empty(data: &Path) {
    assert!(!data.join("local-backup").join(EXPORT_STAGE).exists());
    for sibling in fs::read_dir(data.parent().unwrap()).unwrap() {
        assert!(!sibling
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".backup-"));
    }
    for path in [
        data.join("local-backup/staging"),
        data.join("architect-library/staging"),
    ] {
        if path.exists() {
            assert_eq!(
                fs::read_dir(&path).unwrap().count(),
                0,
                "{}",
                path.display()
            );
        }
    }
}

#[cfg(unix)]
fn assert_private_tree(root: &Path) {
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        fs::metadata(root).unwrap().permissions().mode() & 0o777,
        0o700,
        "{}",
        root.display()
    );
    for entry in fs::read_dir(root).unwrap() {
        let path = entry.unwrap().path();
        let meta = fs::symlink_metadata(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o077, 0, "{}", path.display());
        if meta.is_dir() {
            assert_private_tree(&path);
        }
    }
}

#[tokio::test]
async fn generated_legacy_profiles_preserve_exact_originals() {
    let (_temp, data, config) = tests::profile().await;
    let cases = generated_envelopes();
    let ids: Vec<_> = (0..cases.len())
        .map(|n| format!("11111111-1111-4111-8111-{n:012}"))
        .collect();
    let rows: Vec<_> = ids
        .iter()
        .zip(&cases)
        .map(|(id, (bytes, _))| (id.as_str(), bytes.as_slice()))
        .collect();
    seed(&data, &rows).await;
    let raw_copy = data
        .parent()
        .unwrap()
        .join("local-backup")
        .join("large-step1.zip");
    fs::create_dir(raw_copy.parent().unwrap()).unwrap();
    // A cutover leaves free SQLite pages behind. Raw preservation must
    // round-trip those pages exactly, including the invalid UTF-8 rows.
    let raw = capture_raw(&data, &config, BTreeMap::new()).unwrap();
    assert!(raw.files["data/macro.db"].native.is_some());
    publish_new(&raw_copy, |file| bundle::write(&raw, file)).unwrap();
    drop(raw);
    let original_database = fs::read(data.join("macro.db")).unwrap();
    let preserved = load_archive(&raw_copy, &data).unwrap();
    apply_files(&preserved, &data, &config, true).unwrap();
    drop(preserved);
    assert_eq!(fs::read(data.join("macro.db")).unwrap(), original_database);
    let pool = open_and_migrate(&data).await.unwrap();
    let storage = Storage::new(&data);
    let after_first = index::artifact_references(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    migration::migrate(&pool, &storage).await.unwrap();
    let after_retry = index::artifact_references(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert_eq!(format!("{after_first:?}"), format!("{after_retry:?}"));
    for (id, (_, recovery)) in ids.iter().zip(&cases) {
        let row = index::draft_row(&pool, id).await.unwrap();
        let artifact = index::Artifact::from_row(&row, "id").unwrap();
        assert_eq!(
            artifact.state == index::StorageState::Recovery,
            *recovery,
            "{id}"
        );
        let key = VersionKey {
            blueprint_id: id.clone(),
            number: 1,
        };
        let row = index::version_row(&pool, &key).await.unwrap();
        let artifact = index::Artifact::from_row(&row, "blueprint_id").unwrap();
        assert_eq!(
            artifact.state == index::StorageState::Recovery,
            *recovery,
            "{id}"
        );
        if id == &ids[3] && *recovery {
            let repaired = storage
                .adapt_version(&pool, key, "project".into(), "Repair".into())
                .await
                .unwrap();
            let repaired = serde_json::to_value(repaired).unwrap();
            let repair_id = repaired
                .as_object()
                .unwrap()
                .get("id")
                .unwrap()
                .as_str()
                .unwrap();
            let output = data.parent().unwrap().join("repair-original.json");
            storage
                .export_original(&pool, repair_id.into(), 1, None, &output)
                .await
                .unwrap();
            assert_eq!(fs::read(output).unwrap(), cases[3].0);
        }
    }
    pool.close().await;
    assert_originals(&data, &rows).await;
    let archive = capture(&data, &config, BTreeMap::new(), true)
        .await
        .unwrap();
    let before = artifact_hashes(&archive);
    let (restored_temp, restored_data, restored_config) = tests::profile().await;
    let path = restored_temp.path().join("portable.zip");
    publish_new(&path, |file| bundle::write(&archive, file)).unwrap();
    drop(archive);
    let incoming = load_restore_archive(&path, &restored_data).await.unwrap();
    tests::queue_restore(&restored_data, &incoming);
    drop(incoming);
    process_startup(&restored_data, &restored_config)
        .await
        .unwrap();
    assert_originals(&restored_data, &rows).await;
    let after = capture_raw(&restored_data, &restored_config, BTreeMap::new()).unwrap();
    assert_eq!(before, artifact_hashes(&after));
    drop(after);
    assert_staging_empty(&restored_data);
    #[cfg(unix)]
    {
        assert_private_tree(&restored_data.join("architect-library"));
        assert_private_tree(&restored_data.join("local-backup"));
    }
    eprintln!(
        "{} adversarial draft/version pairs round-tripped",
        cases.len()
    );
}

#[tokio::test]
async fn desktop_opens_the_legacy_index_when_an_artifact_directory_is_unusable() {
    let (_temp, data, config) = tests::profile().await;
    let bytes = envelope(BTreeMap::new());
    let rows = [(BLUEPRINT, bytes.as_slice())];
    seed(&data, &rows).await;
    let storage = Storage::new(&data);
    let state = data
        .join("architect-library/blueprints")
        .join(BLUEPRINT)
        .join("drafts");
    fs::create_dir_all(state.parent().unwrap()).unwrap();
    fs::write(&state, b"not a directory").unwrap();
    let pool = open_and_migrate(&data).await.unwrap();
    assert!(!index::is_current(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap());
    assert!(migration::startup(&pool, &data).await.is_err());
    let legacy = capture(&data, &config, BTreeMap::new(), true)
        .await
        .unwrap();
    assert!(artifact_hashes(&legacy).is_empty());
    drop(legacy);
    fs::remove_file(state).unwrap();
    migration::migrate(&pool, &storage).await.unwrap();
    pool.close().await;
    assert_originals(&data, &rows).await;
}

#[cfg(unix)]
#[tokio::test]
async fn old_native_limit_path_can_be_restored_and_rolled_back() {
    use std::os::unix::ffi::OsStrExt;

    let (_temp, data, config) = tests::profile().await;
    // Account for symlinks such as macOS /var -> /private/var when
    // constructing a path at the native limit.
    let data = fs::canonicalize(data).unwrap();
    let config = fs::canonicalize(config).unwrap();
    let bytes = envelope(BTreeMap::new());
    seed(&data, &[(BLUEPRINT, &bytes)]).await;
    let pool = open_and_migrate(&data).await.unwrap();
    let storage = Storage::new(&data);
    let row = index::draft_row(&pool, BLUEPRINT).await.unwrap();
    let artifact = index::Artifact::from_row(&row, "id").unwrap();
    let root = storage.artifact_path(&artifact).join("project");
    pool.close().await;
    let length = libc::PATH_MAX as usize - root.as_os_str().as_bytes().len() - 2;
    let member: String = (1..=length)
        .map(|n| {
            if (n % 127 == 0 && n < length - 2) || n == length - 1 {
                '/'
            } else {
                'x'
            }
        })
        .collect();
    let old_path = root.join(&member);
    assert_eq!(
        old_path.as_os_str().as_bytes().len(),
        libc::PATH_MAX as usize - 1
    );
    assert!(!crate::fs::profile::fits_export_destination(&old_path));
    fs::create_dir_all(old_path.parent().unwrap()).unwrap();
    create_private_file(&old_path, false)
        .unwrap()
        .write_all(b"incoming")
        .unwrap();
    let incoming = capture(&data, &config, BTreeMap::new(), true)
        .await
        .unwrap();
    let path = data.parent().unwrap().join("portable.zip");
    publish_new(&path, |file| bundle::write(&incoming, file)).unwrap();
    drop(incoming);
    fs::write(&old_path, b"before restore").unwrap();
    let incoming = load_restore_archive(&path, &data).await.unwrap();
    tests::queue_restore(&data, &incoming);
    drop(incoming);
    run_fault(
        &data,
        &config,
        "restore",
        "write:library/project/",
        "crash",
        1,
    )
    .await;
    process_startup(&data, &config).await.unwrap();
    assert_eq!(fs::read(&old_path).unwrap(), b"before restore");
    let incoming = load_restore_archive(&path, &data).await.unwrap();
    tests::queue_restore(&data, &incoming);
    drop(incoming);
    process_startup(&data, &config).await.unwrap();
    assert_eq!(fs::read(&old_path).unwrap(), b"incoming");
    assert_staging_empty(&data);
}

#[test]
fn win32_path_budget_counts_utf16_and_directory_margin() {
    use crate::fs::profile::fits_win32;
    let units = |path: &str| path.encode_utf16().count();
    let allowed = "é".repeat(55) + &"🐈".repeat(80);
    assert_eq!(units(&allowed), 215);
    assert!(fits_win32(260, units(&allowed), 0));
    assert!(fits_win32(30_000, 29_999, 0));
    assert!(fits_win32(32_750, 32_748, 0));
    assert!(!fits_win32(32_750, 32_748, 44));
    assert!(!fits_win32(32_767, 32_748, 0));
}

async fn open_and_migrate(data: &Path) -> crate::db::DbResult<sqlx::SqlitePool> {
    let pool = db::open_desktop_profile(data).await?;
    if let Err(error) = crate::architect_library::migration::startup(&pool, data).await {
        tracing::warn!(%error, "Architect library cutover will retry");
    }
    Ok(pool)
}

#[derive(Debug, PartialEq, Eq)]
struct MigrationOutcome {
    blueprint: String,
    number: i64,
    state: index::StorageState,
    diagnostics: Vec<String>,
}

async fn migration_outcomes(pool: &sqlx::SqlitePool, data: &Path) -> Vec<MigrationOutcome> {
    // Each row retains its conversion diagnostics alongside the original bytes.
    // The messages in these fixtures are stable, so compare the whole diagnostic.
    let storage = Storage::new(data);
    let rows: Vec<(String, i64, String, String)> = sqlx::query_as(
        "SELECT rows.blueprint_id, rows.number, rows.storage_state, originals.artifact_id
         FROM (SELECT id AS blueprint_id, 0 AS number, revision, storage_state FROM architect_blueprints
               UNION ALL SELECT blueprint_id, number, revision, storage_state FROM architect_versions) AS rows
         JOIN architect_library_originals AS originals
         ON (rows.blueprint_id, rows.number, rows.revision) =
            (originals.blueprint_id, originals.version_number, originals.revision)
         ORDER BY 1, 2",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(blueprint, number, state, original)| {
            let artifact = index::Artifact {
                blueprint_id: blueprint.clone(),
                id: uuid::Uuid::parse_str(&original).unwrap(),
                state: index::StorageState::Recovery,
                sha256: None,
            };
            let diagnostics =
                fs::read(storage.artifact_path(&artifact).join("diagnostics.json")).unwrap();
            MigrationOutcome {
                blueprint,
                number,
                state: index::StorageState::parse(&state).unwrap(),
                diagnostics: serde_json::from_slice(&diagnostics).unwrap(),
            }
        })
        .collect()
}

async fn assert_migration_recovery(
    legacy_data: &Path,
    expected: &[MigrationOutcome],
    data: &Path,
    config: &Path,
    point: &str,
    action: &str,
    nth: usize,
) {
    copy_fixture(legacy_data, data);
    run_fault(data, config, "migration", point, action, nth).await;
    let pool = db::open_desktop_profile(data).await.unwrap();
    migration::migrate(&pool, &Storage::new(data))
        .await
        .unwrap();
    assert_eq!(
        migration_outcomes(&pool, data).await,
        expected,
        "{point}/{nth}/{action}"
    );
    pool.close().await;
}

#[tokio::test]
async fn disk_full_during_migration_keeps_rows_retryable() {
    let (_temp, legacy_data, _) = tests::profile().await;
    let bytes = envelope(BTreeMap::from([("notes.md".into(), "original".into())]));
    let rows = [(BLUEPRINT, bytes.as_slice())];
    seed(&legacy_data, &rows).await;

    let temp = tempfile::tempdir().unwrap();
    let baseline = temp.path().join("baseline");
    copy_fixture(&legacy_data, &baseline);
    let pool = open_and_migrate(&baseline).await.unwrap();
    let expected = migration_outcomes(&pool, &baseline).await;
    assert_eq!(
        expected.iter().map(|row| row.state).collect::<Vec<_>>(),
        [index::StorageState::Draft, index::StorageState::Archive]
    );
    pool.close().await;

    let data = temp.path().join("data");
    let config = temp.path().join("config");
    assert_migration_recovery(
        &legacy_data,
        &expected,
        &data,
        &config,
        "write:/staging/.draft-",
        "ENOSPC",
        1,
    )
    .await;
    assert_originals(&data, &rows).await;
}

fn child_command(test: &str) -> Command {
    let mut child =
        crate::core::process::background_tokio_command(std::env::current_exe().unwrap());
    child
        .kill_on_drop(true)
        .args(["--exact", test, "--nocapture"]);
    child
}

async fn run_fault(data: &Path, config: &Path, mode: &str, point: &str, action: &str, nth: usize) {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        child_command(CHILD_TEST)
            .env("MACRO_TEST_PROFILE_DATA", data)
            .env("MACRO_TEST_PROFILE_CONFIG", config)
            .env("MACRO_TEST_PROFILE_MODE", mode)
            .env("MACRO_TEST_PROFILE_FAULT", point)
            .env("MACRO_TEST_PROFILE_FAULT_ACTION", action)
            .env("MACRO_TEST_PROFILE_FAULT_NTH", nth.to_string())
            .output(),
    )
    .await
    .unwrap_or_else(|_| panic!("Timed out at {mode}/{point}/{action}"))
    .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    let operation = point.split_once(':').unwrap().0;
    let errno = action.trim_start_matches("persistent-");
    assert!(
        stderr.contains(&format!("profile-fault: {operation} {errno} ")),
        "{mode}/{point}/{nth}/{action}: {stderr}\n{}",
        String::from_utf8_lossy(&output.stdout)
    );
    if action == "crash" {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            assert_eq!(output.status.signal(), Some(libc::SIGKILL));
        }
        #[cfg(not(unix))]
        assert_eq!(output.status.code(), Some(79));
    } else {
        assert!(
            output.status.success(),
            "{mode}/{point}/{nth}/{action}: {stderr}\n{}",
            String::from_utf8_lossy(&output.stdout)
        );
    }
}

#[tokio::test]
async fn fault_child() {
    let Some(data) = std::env::var_os("MACRO_TEST_PROFILE_DATA").map(PathBuf::from) else {
        return;
    };
    let config = PathBuf::from(std::env::var_os("MACRO_TEST_PROFILE_CONFIG").unwrap());
    crate::fs::private_profile::install(&data, &[&config]).unwrap();
    let mode = std::env::var("MACRO_TEST_PROFILE_MODE").unwrap();
    if mode == "migration" {
        let pool = open_and_migrate(&data).await.unwrap();
        let current = index::is_current(&mut *pool.acquire().await.unwrap())
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM conversations")
                .fetch_one(&pool)
                .await
                .unwrap(),
            1
        );
        if !current {
            let bytes: Vec<u8> = sqlx::query_scalar(
                "SELECT CAST(document AS BLOB) FROM architect_blueprints WHERE id=?",
            )
            .bind(BLUEPRINT)
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(
                bytes,
                envelope(BTreeMap::from([("notes.md".into(), "original".into())]))
            );
        }
        pool.close().await;
        return;
    }
    let dir = data.join("local-backup");
    if mode == "stage" {
        let archive = bundle::load(&data.parent().unwrap().join("fixture.zip")).unwrap();
        stage_incoming(&dir, &archive).unwrap_err();
        assert!(!dir.join("request.json").exists());
        process_startup(&data, &config).await.unwrap();
        return;
    }

    let action = std::env::var("MACRO_TEST_PROFILE_FAULT_ACTION").unwrap();
    let attempts = if action.starts_with("persistent-") {
        2
    } else {
        1
    };
    for _ in 0..attempts {
        let startup = process_startup(&data, &config).await;
        let journal = dir.join("restoring.json");
        assert_eq!(
            startup.is_err(),
            journal.exists(),
            "startup/journal mismatch: {startup:?}"
        );
        if let Err(recovery) = startup {
            assert!(matches!(mode.as_str(), "restore" | "rollback"));
            assert!(!recovery.diagnostics.is_empty());
            assert!(recovery.preserved_archive.unwrap().is_file());
        } else {
            let pool = db::open_desktop_profile(&data).await.unwrap();
            assert_database(&pool).await;
            pool.close().await;
        }
    }
}

async fn assert_database(pool: &sqlx::SqlitePool) -> String {
    let title: String =
        sqlx::query_scalar("SELECT title FROM conversations WHERE id='conversation'")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT content FROM messages WHERE id='message'")
            .fetch_one(pool)
            .await
            .unwrap(),
        "Representative transcript"
    );
    assert_eq!(
        sqlx::query_scalar::<_, String>(
            "SELECT value_json FROM app_settings WHERE key='agentCodeCheckpoints:conversation'"
        )
        .fetch_one(pool)
        .await
        .unwrap(),
        "{broken but preserved"
    );
    title
}

fn queue_export(data: &Path, path: &Path) {
    atomic(
        &data.join("local-backup/request.json"),
        &serde_json::to_vec(&Request {
            operation: "export".into(),
            path: path.to_str().unwrap().into(),
            browser: BTreeMap::new(),
        })
        .unwrap(),
    )
    .unwrap();
}

// Each entry names an actual filesystem operation and the affected path.
const FAULT_POINTS: &[(&str, &str, usize, &str)] = &[
    (
        "migration",
        "lock:data/architect-library/.lock",
        1,
        "EACCES",
    ),
    ("migration", "mkdir:/staging/.draft-", 1, "ENOSPC"),
    ("migration", "create:/staging/.draft-", 1, "EEXIST"),
    ("migration", "write:/staging/.draft-", 1, "ENOSPC"),
    ("migration", "sync-file:/staging/.recovery-", 1, "EIO"),
    ("migration", "rename:/versions/", 1, "crash"),
    ("migration", "sync-dir:/drafts", 1, "crash"),
    (
        "migration",
        "rename:/architect-library/migration/",
        2,
        "crash",
    ),
    (
        "migration",
        "remove-tree:/architect-library/migration",
        1,
        "persistent-EIO",
    ),
    (
        "export",
        "lock:data/local-backup/.lock",
        1,
        "persistent-EIO",
    ),
    (
        "export",
        "remove-tree:/staging/abandoned-export",
        1,
        "persistent-EIO",
    ),
    ("export", "mkdir:/local-backup/staging/b-", 1, "EACCES"),
    ("export", "write:/.backup-", 1, "crash"),
    ("export", "rename:/backup.zip", 1, "EIO"),
    (
        "export",
        "unlink:data/local-backup/export-staging.json",
        1,
        "crash",
    ),
    (
        "export",
        "write:data/local-backup/status.json",
        1,
        "persistent-EIO",
    ),
    ("invalid", "rename:/invalid-request-", 1, "persistent-EIO"),
    (
        "stage",
        "write:data/local-backup/incoming.json",
        1,
        "ENOSPC",
    ),
    (
        "stage",
        "sync-file:data/local-backup/incoming.json",
        1,
        "EIO",
    ),
    ("restore", "space:data/", 1, "ENOSPC"),
    ("restore", "write:/preserved-", 1, "ENOSPC"),
    ("restore", "rename:/preserved-", 1, "crash"),
    (
        "restore",
        "rename:data/local-backup/restoring.json",
        1,
        "EIO",
    ),
    (
        "restore",
        "rename:data/local-backup/restoring.json",
        2,
        "EIO",
    ),
    ("restore", "unlink:config/skills.json", 1, "EACCES"),
    (
        "restore",
        "unlink:data/direct-checkpoints/old.bin",
        1,
        "crash",
    ),
    ("restore", "write:library/project/notes.md", 1, "crash"),
    ("restore", "write:data/macro.db", 1, "persistent-EIO"),
    ("restore", "sync-file:data/macro.db", 1, "EIO"),
    ("restore", "sync-dir:library/project", 1, "EIO"),
    (
        "restore",
        "write:data/local-backup/status.json",
        1,
        "persistent-EIO",
    ),
    (
        "restore",
        "unlink:data/local-backup/restoring.json",
        1,
        "crash",
    ),
    (
        "rollback",
        "lock:data/local-backup/.lock",
        1,
        "persistent-EIO",
    ),
    ("rollback", "unlink:/project/new.md", 1, "persistent-EIO"),
    ("rollback", "write:data/state.json", 1, "ENOSPC"),
    (
        "rollback",
        "write:data/provider-secrets.json.v0.bak",
        1,
        "EIO",
    ),
    ("rollback", "write:config/skills.json", 1, "crash"),
    (
        "rollback",
        "rename:data/local-backup/status.json",
        1,
        "persistent-EIO",
    ),
    (
        "rollback",
        "unlink:data/local-backup/restoring.json",
        1,
        "EIO",
    ),
];

fn copy_fixture(source: &Path, target: &Path) {
    if source.is_dir() {
        storage::ensure_dir(target, target).unwrap();
        for entry in fs::read_dir(source).unwrap() {
            let entry = entry.unwrap();
            copy_fixture(&entry.path(), &target.join(entry.file_name()));
        }
    } else {
        fs::copy(source, target).unwrap();
    }
}

fn private_write(path: &Path, bytes: &[u8], executable: bool) {
    if path.exists() {
        fs::remove_file(path).unwrap();
    }
    create_private_file(path, executable)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

fn status_code(dir: &Path) -> Option<BackupStatusCode> {
    let bytes = fs::read(dir.join("status.json")).ok()?;
    serde_json::from_slice::<BackupStatus>(&bytes).unwrap().code
}

fn non_database_hashes(archive: &Archive) -> BTreeMap<&str, &str> {
    archive
        .files
        .iter()
        .filter(|(name, _)| {
            !DATABASE_ENTRIES.contains(&name.as_str())
                && name.as_str() != "data/provider-secrets.json"
        })
        .map(|(name, entry)| (name.as_str(), entry.sha256.as_str()))
        .collect()
}

#[tokio::test]
async fn generated_profile_recovers_from_io_faults_and_process_death() {
    let started = std::time::Instant::now();
    let bytes = envelope(BTreeMap::from([("notes.md".into(), "original".into())]));
    let alias = envelope(BTreeMap::from([
        ("a-long-name.md".into(), "named".into()),
        ("a-long~1.md".into(), "preserve alias".into()),
        ("ı.md".into(), "dotless".into()),
        ("I.md".into(), "dotted".into()),
    ]));
    let mut invalid = envelope(BTreeMap::from([("broken-key.md".into(), "opaque".into())]));
    let offset = invalid
        .windows(b"broken-key".len())
        .position(|part| part == b"broken-key")
        .unwrap();
    invalid[offset + 3] = 0xff;
    let rows = [
        (BLUEPRINT, bytes.as_slice()),
        ("11111111-1111-4111-8111-222222222222", invalid.as_slice()),
        ("11111111-1111-4111-8111-333333333333", alias.as_slice()),
    ];
    let (_legacy_temp, legacy_data, _) = tests::profile().await;
    seed(&legacy_data, &rows).await;
    let source = tempfile::tempdir().unwrap();
    let source_data = source.path().join("data");
    let source_config = source.path().join("config");
    create_private_root(&source_config).unwrap();
    copy_fixture(&legacy_data, &source_data);
    let pool = open_and_migrate(&source_data).await.unwrap();
    let expected_migration = migration_outcomes(&pool, &source_data).await;
    assert_eq!(expected_migration.len(), rows.len() * 2);
    let row = index::draft_row(&pool, BLUEPRINT).await.unwrap();
    let artifact = index::Artifact::from_row(&row, "id").unwrap();
    let project = Storage::new(&source_data)
        .artifact_path(&artifact)
        .join("project");
    let relative_project = project.strip_prefix(&source_data).unwrap();
    sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;

    let checkpoints = source_data.join("direct-checkpoints");
    create_private_root(&checkpoints).unwrap();
    private_write(&checkpoints.join("old.bin"), b"old checkpoint", false);
    private_write(
        &source_config.join("skills.json"),
        br#"{"$schema":"./schemas/v1/skills.schema.json","schemaVersion":1}"#,
        false,
    );
    private_write(
        &source_data.join("state.json"),
        br#"{"schemaVersion":1,"values":{"fixture":"original"}}"#,
        false,
    );
    private_write(
        &source_data.join("provider-secrets.json.v0.bak"),
        b"provider recovery bytes",
        false,
    );
    private_write(&project.join("run.sh"), b"#!/bin/sh\nexit 0\n", true);
    let original_tree = source.path().join("original");
    copy_fixture(&source_data, &original_tree);
    let original = capture_raw(&source_data, &source_config, BTreeMap::new()).unwrap();
    let original_hashes = non_database_hashes(&original);

    let incoming_config = source.path().join("incoming-config");
    create_private_root(&incoming_config).unwrap();
    private_write(
        &incoming_config.join("settings.json"),
        br#"{"$schema":"./schemas/v1/settings.schema.json","schemaVersion":1}"#,
        false,
    );
    private_write(
        &source_data.join("state.json"),
        br#"{"schemaVersion":1,"values":{"fixture":"incoming"}}"#,
        false,
    );
    fs::remove_file(checkpoints.join("old.bin")).unwrap();
    private_write(&checkpoints.join("new.bin"), b"incoming checkpoint", false);
    private_write(&project.join("notes.md"), b"incoming", false);
    private_write(&project.join("new.md"), b"incoming-only member", false);
    let pool = db::open_desktop_profile(&source_data).await.unwrap();
    sqlx::query("UPDATE conversations SET title='Incoming' WHERE id='conversation'")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    let incoming = capture(&source_data, &incoming_config, BTreeMap::new(), true)
        .await
        .unwrap();
    let incoming_hashes = non_database_hashes(&incoming);
    let fixture = source.path().join("fixture.zip");
    publish_new(&fixture, |file| bundle::write(&incoming, file)).unwrap();

    let marker = RestoreJournal {
        preserved: format!("preserved-{}.zip", uuid::Uuid::new_v4()),
        phase: RestorePhase::Rollback,
        launch: launch::SnapshotRollback::default(),
    };
    let mut total = 0;
    for &(mode, point, nth, default_action) in FAULT_POINTS {
        let actions = if extended() {
            FAULT_ACTIONS
        } else {
            std::slice::from_ref(&default_action)
        };
        for &action in actions {
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path().join("data");
            let config = temp.path().join("config");
            create_private_root(&config).unwrap();
            if mode == "migration" {
                assert_migration_recovery(
                    &legacy_data,
                    &expected_migration,
                    &data,
                    &config,
                    point,
                    action,
                    nth,
                )
                .await;
                assert_originals(&data, &rows).await;
            } else {
                copy_fixture(&original_tree, &data);
                copy_fixture(&source_config, &config);
                let dir = data.join("local-backup");
                create_private_root(&dir).unwrap();
                let output = temp.path().join("backup.zip");
                match mode {
                    "export" => {
                        create_private_root(&dir.join("staging/abandoned-export")).unwrap();
                        queue_export(&data, &output);
                    }
                    "invalid" => {
                        private_write(&dir.join("request.json"), b"{broken request", false)
                    }
                    "stage" => {
                        fs::copy(&fixture, temp.path().join("fixture.zip")).unwrap();
                    }
                    "restore" => tests::queue_restore(&data, &incoming),
                    "rollback" => {
                        preserve_raw(&original, &preserved_path(&dir, &marker).unwrap()).unwrap();
                        atomic(
                            &dir.join("restoring.json"),
                            &serde_json::to_vec(&marker).unwrap(),
                        )
                        .unwrap();
                        private_write(
                            &data.join(relative_project).join("notes.md"),
                            b"interrupted restore",
                            false,
                        );
                        private_write(
                            &data.join(relative_project).join("new.md"),
                            b"incoming-only member",
                            false,
                        );
                        private_write(
                            &data.join("direct-checkpoints/new.bin"),
                            b"incoming checkpoint",
                            false,
                        );
                        private_write(&config.join("settings.json"), b"{}", false);
                    }
                    _ => unreachable!(),
                }
                run_fault(&data, &config, mode, point, action, nth).await;
                process_startup(&data, &config).await.unwrap();
                assert!(!dir.join("restoring.json").exists(), "{point}/{action}");
                let final_status = status_code(&dir);
                if mode == "export" {
                    assert!(matches!(
                        final_status,
                        None | Some(BackupStatusCode::Exported | BackupStatusCode::Failed)
                    ));
                    if !output.exists() {
                        queue_export(&data, &output);
                        process_startup(&data, &config).await.unwrap();
                        assert_eq!(
                            status_code(&dir),
                            Some(BackupStatusCode::Exported),
                            "{point}/{action}: {}",
                            fs::read_to_string(dir.join("status.json")).unwrap_or_default()
                        );
                    }
                    let archive = load_restore_archive(&output, &data).await.unwrap();
                    assert_eq!(artifact_hashes(&archive), artifact_hashes(&original));
                }
                let recovered = capture_raw(&data, &config, BTreeMap::new()).unwrap();
                let actual = non_database_hashes(&recovered);
                match mode {
                    "restore" if final_status == Some(BackupStatusCode::Restored) => {
                        assert_eq!(actual, incoming_hashes, "{point}/{action}")
                    }
                    "restore" => {
                        assert!(matches!(
                            final_status,
                            Some(BackupStatusCode::Failed | BackupStatusCode::RolledBack)
                        ));
                        assert_eq!(actual, original_hashes, "{point}/{action}");
                    }
                    "rollback" => {
                        assert_eq!(final_status, Some(BackupStatusCode::RolledBack));
                        assert_eq!(actual, original_hashes, "{point}/{action}");
                    }
                    "invalid" => {
                        assert_eq!(final_status, Some(BackupStatusCode::InvalidRequest));
                        assert_eq!(actual, original_hashes);
                    }
                    _ => assert_eq!(actual, original_hashes, "{point}/{action}"),
                }
                drop(recovered);
                let pool = db::open_desktop_profile(&data).await.unwrap();
                let expected_title = if final_status == Some(BackupStatusCode::Restored) {
                    "Incoming"
                } else {
                    "Original"
                };
                assert_eq!(
                    assert_database(&pool).await,
                    expected_title,
                    "{point}/{action}"
                );
                pool.close().await;
                assert_originals(&data, &rows).await;
            }
            assert_staging_empty(&data);
            #[cfg(unix)]
            assert_private_tree(&data);
            total += 1;
        }
    }
    eprintln!("{total} filesystem fault cases in {:?}", started.elapsed());
}

#[test]
fn restore_space_check_counts_preservation_and_both_volumes() {
    let temp = tempfile::tempdir().unwrap();
    let data = temp.path().join("data");
    let config = temp.path().join("config");
    fs::create_dir(&data).unwrap();
    let archive = |data_size, config_size| {
        let mut files = BTreeMap::new();
        add_file(&mut files, "data/state.json".into(), vec![0; data_size]).unwrap();
        add_file(
            &mut files,
            "config/settings.json".into(),
            vec![0; config_size],
        )
        .unwrap();
        Archive {
            format: String::new(),
            version: 0,
            app_version: String::new(),
            files,
            launch: None,
            browser: BTreeMap::new(),
            browser_sha256: String::new(),
        }
    };
    let incoming = archive(4097, 1);
    let original = archive(1, 4097);
    let check = |data_bytes, config_bytes| {
        check_restore_space(&incoming, &original, &data, &config, |path| {
            if path == data {
                Ok(data_bytes)
            } else {
                assert_eq!(path, temp.path());
                Ok(config_bytes)
            }
        })
    };

    const DATA_REQUIRED: u64 = 7 * 4096;
    const CONFIG_REQUIRED: u64 = 2 * 4096;
    let error = "Insufficient free disk space to restore and recover the profile";
    assert_eq!(
        check(DATA_REQUIRED - 1, CONFIG_REQUIRED + 1).unwrap_err(),
        error
    );
    assert_eq!(
        check(DATA_REQUIRED + 1, CONFIG_REQUIRED - 1).unwrap_err(),
        error
    );
    assert!(check(DATA_REQUIRED, CONFIG_REQUIRED).is_ok());
    assert!(check(DATA_REQUIRED + 1, CONFIG_REQUIRED + 1).is_ok());
}

#[tokio::test]
async fn profile_fault_assertions_detect_deliberate_mutations() {
    let mutations = [
        ("skip-rollback-pruning", "local_backup::tests::architect_library_rollback_removes_unpublished_files_before_next_restore"),
        ("ignore-recovery-error", "local_backup::qualification::unreadable_journal_blocks_profile_even_when_backup_lock_fails"),
        ("skip-member-checksum", "local_backup::qualification::damaged_preservation_blocks_recovery_and_retains_journal_for_retry"),
        ("classify-disk-full-as-permanent", "local_backup::fault_tests::disk_full_during_migration_keeps_rows_retryable"),
        ("skip-restore-space-check", "local_backup::fault_tests::restore_space_check_counts_preservation_and_both_volumes"),
        ("treat-eexist-as-alias", "local_backup::launch::already_exists_requires_an_existing_entry_to_be_an_alias"),
        #[cfg(unix)]
        ("reject-symlinked-profile-root", "local_backup::fault_tests::relocated_profile_opens_and_exports_through_symlinks"),
        #[cfg(unix)]
        ("skip-config-root-resolution", "local_backup::fault_tests::relocated_profile_round_trips_linked_config"),
    ];
    for (mutation, test) in mutations {
        let control = child_command(test)
            .env_remove("MACRO_TEST_PROFILE_MUTATION")
            .output()
            .await
            .unwrap();
        assert!(
            control.status.success(),
            "{test} control: {}\n{}",
            String::from_utf8_lossy(&control.stdout),
            String::from_utf8_lossy(&control.stderr)
        );
        let output = child_command(test)
            .env("MACRO_TEST_PROFILE_MUTATION", mutation)
            .output()
            .await
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(101),
            "{mutation}: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains(&format!("{test} ... FAILED")));
        eprintln!("Detected mutation {mutation}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn relocated_profile_opens_and_exports_through_symlinks() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let (temp, data, config) = tests::profile().await;
    let linked_root = temp.path().join("linked-data");
    symlink(&data, &linked_root).unwrap();
    let linked_parent = temp.path().join("linked-parent");
    symlink(temp.path(), &linked_parent).unwrap();
    let linked_ancestor = linked_parent.join(data.file_name().unwrap());

    for (index, relocated) in [&linked_root, &linked_ancestor].into_iter().enumerate() {
        fs::set_permissions(&data, fs::Permissions::from_mode(0o775)).unwrap();
        let out = temp.path().join(format!("relocated-{index}.zip"));
        create_private_root(&data.join("local-backup")).unwrap();
        queue_export(relocated, &out);
        process_startup(relocated, &config).await.unwrap();
        assert_eq!(
            status_code(&data.join("local-backup")),
            Some(BackupStatusCode::Exported),
            "{}",
            fs::read_to_string(data.join("local-backup/status.json")).unwrap_or_default()
        );
        assert!(out.is_file());
        let pool = db::open_desktop_profile(relocated).await.unwrap();
        pool.close().await;
        assert_eq!(
            fs::metadata(&data).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    let database = data.join("macro.db");
    let outside = temp.path().join("external.db");
    fs::rename(&database, &outside).unwrap();
    let external_mode = fs::metadata(&outside).unwrap().permissions().mode();
    symlink(&outside, &database).unwrap();
    assert!(db::open_desktop_profile(&linked_root).await.is_err());
    assert_eq!(
        fs::metadata(&outside).unwrap().permissions().mode(),
        external_mode
    );
}

#[cfg(unix)]
#[tokio::test]
async fn relocated_profile_round_trips_linked_config() {
    use std::os::unix::fs::symlink;

    const EXPORTED: &[u8] =
        br#"{"$schema":"settings.schema.json","schemaVersion":1,"language":"fr"}"#;
    const CURRENT: &[u8] =
        br#"{"$schema":"settings.schema.json","schemaVersion":1,"language":"en"}"#;

    for shared_root in [true, false] {
        let (temp, data, config) = tests::profile().await;
        let (profile_data, config, profile_config) = if shared_root {
            let linked = temp.path().join("linked-profile");
            symlink(&data, &linked).unwrap();
            (linked.clone(), data.clone(), linked)
        } else {
            let linked_config = temp.path().join("linked-config");
            symlink(&config, &linked_config).unwrap();
            (data.clone(), config, linked_config)
        };

        let settings = config.join("settings.json");
        let dir = data.join("local-backup");
        let out = temp.path().join("relocated.zip");
        let request = |operation: &str| Request {
            operation: operation.into(),
            path: out.to_str().unwrap().into(),
            browser: BTreeMap::new(),
        };
        let assert_status = |expected| {
            assert_eq!(
                status_code(&dir),
                Some(expected),
                "shared root: {shared_root}: {}",
                fs::read_to_string(dir.join("status.json")).unwrap()
            );
        };

        fs::write(&settings, EXPORTED).unwrap();
        schedule_backup(&profile_data, &profile_config, request("export"))
            .await
            .unwrap();
        process_startup(&profile_data, &profile_config)
            .await
            .unwrap();
        assert_status(BackupStatusCode::Exported);

        fs::write(&settings, CURRENT).unwrap();
        schedule_backup(&profile_data, &profile_config, request("restore"))
            .await
            .unwrap();
        process_startup(&profile_data, &profile_config)
            .await
            .unwrap();
        assert_status(BackupStatusCode::Restored);
        let settings_value: serde_json::Value =
            serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(settings_value["language"], "fr");

        fs::write(&settings, CURRENT).unwrap();
        schedule_backup(&profile_data, &profile_config, request("restore"))
            .await
            .unwrap();
        run_fault(
            &profile_data,
            &profile_config,
            "restore",
            "write:/settings.json",
            "crash",
            1,
        )
        .await;
        assert!(dir.join("restoring.json").is_file());
        process_startup(&profile_data, &profile_config)
            .await
            .unwrap();
        assert_status(BackupStatusCode::RolledBack);
        assert_eq!(fs::read(settings).unwrap(), CURRENT);
        assert!(!dir.join("restoring.json").exists());
        assert!(!dir.join("request.json").exists());
        let pool = db::open_desktop_profile(&profile_data).await.unwrap();
        assert_eq!(assert_database(&pool).await, "Original");
        pool.close().await;
        assert_staging_empty(&data);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn opening_legacy_profile_restricts_root_database_and_sqlite_sidecars() {
    use std::os::unix::fs::PermissionsExt;

    let (_temp, data, _) = tests::profile().await;
    fs::set_permissions(&data, fs::Permissions::from_mode(0o775)).unwrap();
    let writer = db::open_desktop_profile(&data).await.unwrap();
    sqlx::query("UPDATE conversations SET title='Active WAL'")
        .execute(&writer)
        .await
        .unwrap();
    for name in ["macro.db", "macro.db-wal", "macro.db-shm"] {
        fs::set_permissions(data.join(name), fs::Permissions::from_mode(0o644)).unwrap();
    }
    fs::set_permissions(&data, fs::Permissions::from_mode(0o775)).unwrap();
    let reopened = db::open_desktop_profile(&data).await.unwrap();
    assert_eq!(assert_database(&reopened).await, "Active WAL");
    assert_private_tree(&data);
    for name in ["macro.db", "macro.db-wal", "macro.db-shm"] {
        assert_eq!(
            fs::metadata(data.join(name)).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    reopened.close().await;
    writer.close().await;
}

#[tokio::test]
#[ignore = "500 blueprints and 10 versions each; run in release for timing"]
async fn profile_scale() {
    use std::time::Instant;

    let (temp, data, config) = tests::profile().await;
    let pool = db::open_desktop_profile(&data).await.unwrap();
    let document = envelope(BTreeMap::from([
        ("notes.md".into(), "qualification".repeat(100)),
        ("docs/reference.txt".into(), "reference".repeat(100)),
    ]));
    sqlx::query("INSERT INTO architect_projects (id,name) VALUES ('project','Benchmark')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500)
         INSERT INTO architect_blueprints(id,project_id,name,last_number,document)
         SELECT printf('11111111-1111-4111-8111-%012d',i),'project','Blueprint',10,CAST(? AS TEXT) FROM n"
    ).bind(&document).execute(&pool).await.unwrap();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10)
         INSERT INTO architect_versions(blueprint_id,number,revision,document)
         SELECT id,i,1,document FROM architect_blueprints CROSS JOIN n",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO architect_legacy_import VALUES (1,500,0)")
        .execute(&pool)
        .await
        .unwrap();
    let start = Instant::now();
    migration::migrate(&pool, &Storage::new(&data))
        .await
        .unwrap();
    let migration = start.elapsed();
    eprintln!("500×10 migration {migration:?}");
    pool.close().await;

    let start = Instant::now();
    let archive = capture(&data, &config, BTreeMap::new(), true)
        .await
        .unwrap();
    let capture_time = start.elapsed();
    let start = Instant::now();
    validate(&archive, &data).await.unwrap();
    let validate_time = start.elapsed();
    eprintln!("500×10 export capture {capture_time:?}, validation {validate_time:?}");
    let path = temp.path().join("benchmark.zip");
    publish_new(&path, |file| bundle::write(&archive, file)).unwrap();
    drop(archive);

    let start = Instant::now();
    let incoming = load_restore_archive(&path, &data).await.unwrap();
    let load = start.elapsed();
    eprintln!("500×10 restore input validation {load:?}");
    tests::queue_restore(&data, &incoming);
    drop(incoming);
    let start = Instant::now();
    process_startup(&data, &config).await.unwrap();
    let restore = start.elapsed();
    assert_eq!(
        status_code(&data.join("local-backup")),
        Some(BackupStatusCode::Restored)
    );
    let restored = db::open_desktop_profile(&data).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM architect_versions")
            .fetch_one(&restored)
            .await
            .unwrap(),
        5000
    );
    restored.close().await;
    eprintln!(
        "500×10, {} byte envelopes, {} byte ZIP: migration {migration:?}, export capture {capture_time:?}, export validation {validate_time:?}, restore input validation {load:?}, restore startup {restore:?}",
        document.len(), fs::metadata(path).unwrap().len()
    );
}

struct LaunchFixture {
    folder: PathBuf,
    snapshot: PathBuf,
    scope: argentic_runtime::api::RuntimeProjectionScope030,
}

impl Drop for LaunchFixture {
    fn drop(&mut self) {
        let _ = crate::architect_launch::resources::remove_snapshot(&self.snapshot);
    }
}

fn generated_working_names() -> Vec<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStringExt;
        let names = [
            b"report-12:30.txt".as_slice(),
            b"back\\slash.txt",
            b"control\x01.txt",
            b"non-utf8-\xff.txt",
            b"CON.txt",
            b"trailing.",
            b"trailing ",
            b"Case.txt",
            b"case.txt",
        ];
        let mut paths: Vec<_> = names
            .into_iter()
            .map(|bytes| {
                Path::new("native-names").join(std::ffi::OsString::from_vec(bytes.to_vec()))
            })
            .collect();
        // The native path fits Linux PATH_MAX. Its manifest key exceeds the
        // old portable 4 KiB budget after encoding.
        let mut deep = PathBuf::from("native-names");
        for _ in 0..16 {
            deep.push("x".repeat(210));
        }
        paths.push(PathBuf::from("native-names/dir:with\\separators/child.txt"));
        paths.push(deep.join("end.txt"));
        paths
    }
    #[cfg(not(target_os = "linux"))]
    Vec::new()
}

fn working_fixture_bytes(name: &Path, label: &str) -> Vec<u8> {
    [label.as_bytes(), b"/", name.as_os_str().as_encoded_bytes()].concat()
}

fn assert_working_names(folder: &Path, label: &str) {
    for name in generated_working_names() {
        assert_eq!(
            fs::read(folder.join(&name)).unwrap(),
            working_fixture_bytes(&name, label),
            "{name:?}"
        );
    }
}

async fn seed_launch_resources(data: &Path, config: &Path, label: &str) -> LaunchFixture {
    use crate::architect_launch::resources;
    let source = tempfile::tempdir().unwrap();
    let document = serde_json::json!({
        "projectFormat": "agsdl-project-1", "contract": "agsdl-0.4.0", "id": label,
        "agents": {"worker": {"harness": "codex", "permissions": "read-only"}}
    })
    .to_string();
    fs::write(source.path().join("agsdl.json"), &document).unwrap();
    let deep_member = source.path().join("a/".repeat(33)).join("notes.txt");
    fs::create_dir_all(deep_member.parent().unwrap()).unwrap();
    fs::write(&deep_member, "retained notes").unwrap();
    let _lease = resources::launch_lease(config).await.unwrap();
    let owner = resources::reserve_backup_owner(data, config).unwrap();
    let folder = data
        .canonicalize()
        .unwrap()
        .join(resources::WORKING_FOLDERS)
        .join(&owner)
        .join("run-fixture");
    create_private_root(&folder.join("empty")).unwrap();
    private_write(&folder.join("result.sh"), label.as_bytes(), true);
    for name in generated_working_names() {
        let path = folder.join(&name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        private_write(&path, &working_fixture_bytes(&name, label), false);
    }
    #[cfg(unix)]
    {
        let member = generated_working_names()
            .into_iter()
            .nth(3)
            .unwrap_or_else(|| PathBuf::from("result.sh"));
        std::os::unix::fs::symlink(folder.join(member), folder.join("internal-link")).unwrap();
    }
    let source = argentic_runtime::source::OpenedSource::open_path(source.path()).unwrap();
    let retained = source.retain(config).unwrap();
    let mut bound = serde_json::json!({});
    retained.bind_scope(&mut bound).unwrap();
    let snapshot_id = bound["projectSnapshot"].as_str().unwrap();
    let snapshot = config.join(resources::SNAPSHOTS).join(snapshot_id);
    resources::register_backup_snapshot(snapshot.parent().unwrap(), snapshot_id, &owner).unwrap();
    resources::seal_snapshot_tree(&snapshot).unwrap();

    let scope = argentic_runtime::api::RuntimeProjectionScope030 {
        system_start_id: format!("backup-{label}"),
        snapshot_id: format!("capture-{label}"),
        source: crate::db::agsdl_execution::dto::EngineSourceRevision {
            owner: crate::db::agsdl_execution::dto::EngineSourceOwner {
                project_id: "project".into(),
                plan_id: BLUEPRINT.into(),
                branch: "main".into(),
            },
            revision: "1".into(),
            source_sha256: hash(document.as_bytes()),
        },
    };
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    sqlx::query("INSERT INTO engine_flow030_runs VALUES (?, 'invocation', ?, 'epoch', ?, '{}', '{\"verdict\":\"succeeded\"}')")
        .bind(&scope.system_start_id).bind(&scope.snapshot_id).bind(serde_json::to_string(&scope.source).unwrap())
        .execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO engine_start030_requests VALUES (?, '{}', ?, 'invocation', ?, 'epoch', '{}', '{}')")
        .bind(&scope.system_start_id).bind(&scope.system_start_id).bind(&scope.snapshot_id)
        .execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO architect_launch_runs VALUES (?, ?, 1, ?, ?, ?, 1, '{}')")
        .bind(&scope.system_start_id)
        .bind(BLUEPRINT)
        .bind(snapshot_id)
        .bind(label)
        .bind(folder.to_str().unwrap())
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    LaunchFixture {
        folder,
        snapshot,
        scope,
    }
}

async fn launch_profile(label: &str) -> (tempfile::TempDir, PathBuf, PathBuf, LaunchFixture) {
    let (temp, data, config) = tests::profile().await;
    let bytes = envelope(BTreeMap::new());
    seed(&data, &[(BLUEPRINT, &bytes)]).await;
    open_and_migrate(&data).await.unwrap().close().await;
    let fixture = seed_launch_resources(&data, &config, label).await;
    (temp, data, config, fixture)
}

fn seed_read_only_cache(folder: &Path, content: &str) {
    let directory = folder.join("read-only/cache");
    fs::create_dir_all(&directory).unwrap();
    let file = directory.join("module");
    fs::write(&file, content).unwrap();
    for path in [
        file.as_path(),
        &directory,
        directory.parent().unwrap(),
        folder,
    ] {
        let mut permissions = fs::metadata(path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(path, permissions).unwrap();
    }
}

#[tokio::test]
async fn backup_restores_a_deleted_runs_owned_resources() {
    use crate::architect_launch::resources;

    let (temp, data, config, fixture) = launch_profile("original").await;
    let external = temp.path().join("chosen");
    create_private_root(&external).unwrap();
    private_write(&external.join("outside.txt"), b"user data", false);
    seed_read_only_cache(&external, "user module");
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    sqlx::query("INSERT INTO engine_flow030_runs VALUES ('external', 'external', 'external', 'epoch', '{}', '{}', '{\"verdict\":\"succeeded\"}')")
        .execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO engine_start030_requests VALUES ('external', '{}', 'external', 'external', 'external', 'epoch', '{}', '{}')")
        .execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO architect_launch_runs
        SELECT 'external',blueprint_id,number,retained_snapshot_id,NULL,?,0,'{}'
        FROM architect_launch_runs WHERE system_id=?",
    )
    .bind(external.to_str().unwrap())
    .bind(&fixture.scope.system_start_id)
    .execute(&pool)
    .await
    .unwrap();
    let consent = r#"{"capabilities":["workspace"],"mcp":{"worker:example":"synthetic-binding"}}"#;
    let read_consent = "SELECT permissions_json FROM architect_launch_consents";
    sqlx::query("INSERT INTO architect_launch_consents VALUES (?,1,'synthetic-machine',?)")
        .bind(BLUEPRINT)
        .bind(consent)
        .execute(&pool)
        .await
        .unwrap();
    let vault = serde_json::json!({
        "version": 2,
        "namespaces": {"archiveMcp": {
            (format!("archive-mcp:{}", "5a".repeat(32))): "synthetic-archive-key"
        }}
    });
    let vault_path = data.join(PROVIDER_SECRETS_FILE);
    fs::write(&vault_path, serde_json::to_vec(&vault).unwrap()).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&external, fixture.folder.join("outside-link")).unwrap();
    seed_read_only_cache(&fixture.folder, "archived module");

    let orphan = fixture.folder.with_file_name("run-orphan");
    seed_read_only_cache(&orphan, "orphaned module");
    resources::cleanup(&pool, &data, &config).await.unwrap();
    assert!(!orphan.exists());
    assert!(fixture.folder.join("read-only/cache/module").is_file());

    let backup = temp.path().join("export.zip");
    queue_export(&data, &backup);
    process_startup(&data, &config).await.unwrap();
    let archive = bundle::load(&backup).unwrap();
    assert!(!archive.files.contains_key("data/provider-secrets.json"));
    let vault_after_export = fs::read(&vault_path).unwrap();
    let canonical_vault: serde_json::Value = serde_json::from_slice(&vault_after_export).unwrap();
    assert_eq!(
        canonical_vault["namespaces"]["archiveMcp"],
        vault["namespaces"]["archiveMcp"]
    );
    assert!(archive
        .files
        .keys()
        .all(|name| !name.ends_with("outside.txt")));
    assert!(archive
        .files
        .iter()
        .any(|(name, entry)| name.contains("/run-fixture/") && entry.native.is_some()));
    sqlx::query("DELETE FROM architect_launch_runs WHERE system_id='external'")
        .execute(&pool)
        .await
        .unwrap();
    crate::architect_launch::delete_run(&pool, &data, &config, fixture.scope.clone())
        .await
        .unwrap();
    assert!(!fixture.folder.exists() && !fixture.snapshot.exists());
    assert!(fs::metadata(external.join("read-only/cache"))
        .unwrap()
        .permissions()
        .readonly());
    assert_eq!(fs::read(&vault_path).unwrap(), vault_after_export);
    assert_eq!(
        sqlx::query_scalar::<_, String>(read_consent)
            .fetch_one(&pool)
            .await
            .unwrap(),
        consent
    );
    sqlx::query("DELETE FROM architect_launch_consents")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;

    seed_read_only_cache(&fixture.folder, "stale module");
    tests::queue_restore(&data, &archive);
    process_startup(&data, &config).await.unwrap();
    assert_eq!(
        status_code(&data.join("local-backup")),
        Some(BackupStatusCode::Restored)
    );
    assert_eq!(
        fs::read(fixture.folder.join("result.sh")).unwrap(),
        b"original"
    );
    assert_eq!(
        fs::read(fixture.folder.join("read-only/cache/module")).unwrap(),
        b"archived module"
    );
    assert!(fixture.folder.join("empty").is_dir());
    assert_working_names(&fixture.folder, "original");
    assert!(fixture.snapshot.join("files.json").is_file());
    #[cfg(unix)]
    assert_eq!(
        fs::read_link(fixture.folder.join("outside-link")).unwrap(),
        external
    );
    assert_eq!(
        fs::read(external.join("outside.txt")).unwrap(),
        b"user data"
    );
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>(read_consent)
            .fetch_one(&pool)
            .await
            .unwrap(),
        consent
    );
    let chosen = crate::architect_launch::read_folder(&pool, "external")
        .await
        .unwrap();
    assert_eq!(Path::new(&chosen), external);
    sqlx::query("DELETE FROM architect_launch_runs WHERE system_id='external'")
        .execute(&pool)
        .await
        .unwrap();
    crate::architect_launch::delete_run(&pool, &data, &config, fixture.scope.clone())
        .await
        .unwrap();
    assert!(!fixture.snapshot.exists() && !fixture.folder.exists());
    assert!(external.is_dir());

    let (_destination, other_data, other_config) = tests::profile().await;
    tests::queue_restore(&other_data, &archive);
    process_startup(&other_data, &other_config).await.unwrap();
    assert_eq!(
        status_code(&other_data.join("local-backup")),
        Some(BackupStatusCode::Restored)
    );
    let other_pool = db::create_pool(&other_data.join("macro.db")).await.unwrap();
    let relocated = PathBuf::from(
        crate::architect_launch::read_folder(&other_pool, &fixture.scope.system_start_id)
            .await
            .unwrap(),
    );
    assert!(relocated.starts_with(other_data.canonicalize().unwrap()));
    assert_eq!(fs::read(relocated.join("result.sh")).unwrap(), b"original");
    assert_working_names(&relocated, "original");
    #[cfg(unix)]
    {
        let member = generated_working_names()
            .into_iter()
            .nth(3)
            .unwrap_or_else(|| PathBuf::from("result.sh"));
        assert_eq!(
            fs::read_link(relocated.join("internal-link")).unwrap(),
            relocated.join(&member)
        );
        assert_eq!(
            fs::read(relocated.join("internal-link")).unwrap(),
            fs::read(relocated.join(member)).unwrap()
        );
        assert_eq!(
            fs::read_link(relocated.join("outside-link")).unwrap(),
            external
        );
    }
    let other_snapshot = other_config
        .join(crate::architect_launch::resources::SNAPSHOTS)
        .join(fixture.snapshot.file_name().unwrap());
    assert!(other_snapshot.join("files.json").is_file());
    sqlx::query("DELETE FROM architect_launch_runs WHERE system_id='external'")
        .execute(&other_pool)
        .await
        .unwrap();
    crate::architect_launch::delete_run(
        &other_pool,
        &other_data,
        &other_config,
        fixture.scope.clone(),
    )
    .await
    .unwrap();
    assert!(!relocated.exists() && !other_snapshot.exists());
    assert_eq!(
        fs::read(external.join("read-only/cache/module")).unwrap(),
        b"user module"
    );
    resources::remove_working_tree(&external).unwrap();
}

#[tokio::test]
async fn launch_resources_roll_back_with_the_profile_after_io_failure_or_process_death() {
    let (_incoming_temp, incoming_data, incoming_config, incoming) =
        launch_profile("incoming").await;
    let names = generated_working_names();
    let selector = |name: &Path| name.to_string_lossy().replace('\\', "/");
    let mut creation_points =
        BTreeSet::from(["create:/result.sh".to_owned(), "mkdir:/empty".to_owned()]);
    #[cfg(unix)]
    {
        creation_points.insert("symlink:/internal-link".to_owned());
        for name in &names {
            let link = Path::new("native-links").join(name.file_name().unwrap());
            let path = incoming.folder.join(&link);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink("../result.sh", path).unwrap();
            creation_points.insert(format!("symlink:/{}", selector(&link)));
        }
    }
    let archive = capture(&incoming_data, &incoming_config, BTreeMap::new(), true)
        .await
        .unwrap();
    let mut faults = vec![
        ("rename:/agsdl-snapshots/".to_owned(), "crash"),
        ("write:/agsdl-working-folders/".to_owned(), "crash"),
        ("write:/agsdl-working-folders/".to_owned(), "EIO"),
    ];
    let actions = if extended() {
        FAULT_ACTIONS
    } else {
        &["crash", "EIO"]
    };
    for name in &names {
        creation_points.insert(format!("create:/{}", selector(name)));
        creation_points.insert(format!("mkdir:/{}", selector(name.parent().unwrap())));
        for &action in actions {
            faults.push((format!("write:/{}", selector(name)), action));
        }
    }
    for point in creation_points {
        for action in ["EEXIST", "ENAMETOOLONG", "EINVAL", "EIO", "crash"] {
            faults.push((point.clone(), action));
        }
    }
    use futures::StreamExt;
    futures::stream::iter(faults)
        .for_each_concurrent(6, |(point, action)| {
            assert_launch_rollback(&archive, &incoming, point, action)
        })
        .await;
}

#[tokio::test]
async fn false_working_name_collision_rolls_back() {
    let (_temp, data, config, incoming) = launch_profile("incoming").await;
    let archive = capture(&data, &config, BTreeMap::new(), true)
        .await
        .unwrap();
    assert_launch_rollback(&archive, &incoming, "create:/result.sh".into(), "EEXIST").await;
}

async fn assert_launch_rollback(
    archive: &Archive,
    incoming: &LaunchFixture,
    point: String,
    action: &str,
) {
    let (_temp, data, config, original) = launch_profile("original").await;
    seed_read_only_cache(&original.folder, "original module");
    let incoming_snapshot = config
        .join(crate::architect_launch::resources::SNAPSHOTS)
        .join(incoming.snapshot.file_name().unwrap());
    tests::queue_restore(&data, archive);
    run_fault(&data, &config, "restore", &point, action, 1).await;
    // A failed restore can finish rollback inline or leave its durable journal
    // for the next startup. In both cases the original profile must survive.
    let pending_rollback = match fs::read(data.join("local-backup/restoring.json")) {
        Ok(bytes) => {
            serde_json::from_slice::<RestoreJournal>(&bytes)
                .unwrap()
                .phase
                == RestorePhase::Rollback
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => panic!("{point}/{action}: cannot read rollback journal: {error}"),
    };
    if matches!(action, "crash" | "persistent-EIO") {
        assert!(
            pending_rollback,
            "{point}/{action}: missing rollback journal"
        );
    }
    process_startup(&data, &config).await.unwrap();
    assert_eq!(
        status_code(&data.join("local-backup")),
        Some(if pending_rollback {
            BackupStatusCode::RolledBack
        } else {
            BackupStatusCode::Failed
        }),
        "{point}/{action}"
    );
    assert!(
        !data.join("local-backup/restoring.json").exists(),
        "{point}/{action}"
    );
    assert!(!incoming_snapshot.exists(), "{point}/{action}");
    assert!(
        original.snapshot.join("files.json").is_file(),
        "{point}/{action}"
    );
    assert_eq!(
        fs::read(original.folder.join("result.sh")).unwrap(),
        b"original",
        "{point}/{action}"
    );
    assert!(original.folder.join("empty").is_dir(), "{point}/{action}");
    assert_eq!(
        fs::read(original.folder.join("read-only/cache/module")).unwrap(),
        b"original module",
        "{point}/{action}"
    );
    assert_working_names(&original.folder, "original");
    #[cfg(unix)]
    {
        let member = generated_working_names()
            .into_iter()
            .nth(3)
            .unwrap_or_else(|| PathBuf::from("result.sh"));
        assert_eq!(
            fs::read_link(original.folder.join("internal-link")).unwrap(),
            original.folder.join(member)
        );
    }
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    assert_eq!(
        crate::architect_launch::read_folder(&pool, &original.scope.system_start_id)
            .await
            .unwrap(),
        original.folder.to_str().unwrap(),
        "{point}/{action}"
    );
    assert!(
        crate::architect_launch::read_folder(&pool, &incoming.scope.system_start_id)
            .await
            .is_err(),
        "{point}/{action}"
    );
    pool.close().await;
    assert_staging_empty(&data);
}

#[cfg(unix)]
#[tokio::test]
async fn restore_rebases_absolute_links_without_normalizing_the_suffix() {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use std::os::unix::fs::symlink;

    let (source, source_data, source_config, fixture) = launch_profile("relocate").await;
    let alias = source.path().join("alias");
    symlink(&source_data, &alias).unwrap();
    let alias_folder = alias.join(
        fixture
            .folder
            .strip_prefix(source_data.canonicalize().unwrap())
            .unwrap(),
    );
    let sub = fixture.folder.join("sub");
    fs::create_dir(&sub).unwrap();
    fs::write(sub.join("NUL"), "raw suffix").unwrap();
    let links = [
        ("traversal", &fixture.folder, "/sub/../sub//NUL"),
        ("alias", &alias_folder, "/sub/./../sub///"),
        ("root", &fixture.folder, "///./"),
    ];
    let append = |root: &Path, suffix: &str| {
        let mut path = root.as_os_str().to_owned();
        path.push(suffix);
        PathBuf::from(path)
    };
    for (name, root, suffix) in links {
        symlink(append(root, suffix), fixture.folder.join(name)).unwrap();
    }
    symlink("sub", fixture.folder.join("relative-directory")).unwrap();
    symlink("missing", fixture.folder.join("dangling")).unwrap();

    let backup = source.path().join("export.zip");
    queue_export(&source_data, &backup);
    process_startup(&alias, &source_config).await.unwrap();
    let archive = bundle::load(&backup).unwrap();
    let manifest = serde_json::to_value(archive.launch.as_ref().unwrap()).unwrap();
    let recorded_links = manifest["links"].as_object().unwrap();
    for (name, directory) in [
        ("traversal", false),
        ("alias", true),
        ("root", true),
        ("relative-directory", true),
        ("dangling", false),
    ] {
        let key = URL_SAFE_NO_PAD.encode(name);
        let (_, link) = recorded_links
            .iter()
            .find(|(name, _)| name.rsplit('/').next() == Some(key.as_str()))
            .unwrap();
        assert_eq!(link["directory"], directory, "{name}");
    }
    let (_target, data, config) = tests::profile().await;
    tests::queue_restore(&data, &archive);
    process_startup(&data, &config).await.unwrap();
    assert_eq!(
        status_code(&data.join("local-backup")),
        Some(BackupStatusCode::Restored)
    );
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    let relocated = PathBuf::from(
        crate::architect_launch::read_folder(&pool, &fixture.scope.system_start_id)
            .await
            .unwrap(),
    );
    for (name, _, suffix) in links {
        let actual = fs::read_link(relocated.join(name)).unwrap();
        assert_eq!(actual.as_os_str(), append(&relocated, suffix).as_os_str());
    }
    assert_eq!(
        fs::read(relocated.join("traversal")).unwrap(),
        b"raw suffix"
    );
    pool.close().await;
}

// Exercise a foreign archive on Linux using an unpaired Windows surrogate.
// The source filesystem can store that name but it has no UTF-8 equivalent.
#[cfg(unix)]
#[tokio::test]
async fn restore_reports_unrepresentable_working_members_and_keeps_the_rest() {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let (_source, source_data, source_config, source) = launch_profile("foreign").await;
    let mut archive = capture(&source_data, &source_config, BTreeMap::new(), true)
        .await
        .unwrap();
    let root = format!(
        "data/{}",
        source
            .folder
            .strip_prefix(&source_data.canonicalize().unwrap())
            .unwrap()
            .display()
    );
    let temp = Arc::new(private_staging(&source_data).unwrap());
    let database = temp.path().join("source.db");
    copy_entry_to_file(&archive.files["data/macro.db"], "data/macro.db", &database).unwrap();
    let mut db = connection(&database).await.unwrap();
    let windows_folder = format!(
        r"\\?\C:\Macro\{}",
        root.strip_prefix("data/").unwrap().replace('/', "\\")
    );
    sqlx::query("UPDATE architect_launch_runs SET working_folder=?")
        .bind(windows_folder)
        .execute(&mut db)
        .await
        .unwrap();
    db.close().await.unwrap();
    add_database_file(&mut archive.files, &temp, "data/macro.db", &database).unwrap();
    let encode = |units: &[u16]| {
        URL_SAFE_NO_PAD.encode(
            units
                .iter()
                .copied()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        )
    };
    let good = encode(&"ordinary.txt".encode_utf16().collect::<Vec<_>>());
    let bad = encode(&[0xd800]);
    let omitted_child = format!("{root}/{bad}/{good}");
    archive
        .files
        .retain(|name, _| !name.starts_with(&format!("{root}/")));
    archive.launch = Some(
        serde_json::from_value(serde_json::json!({
            "directories": [root, format!("{root}/{bad}")],
            "links": {}, "missing": [], "workingPaths": "windowsUtf16Le"
        }))
        .unwrap(),
    );
    add_file(
        &mut archive.files,
        format!("{root}/{good}"),
        b"portable content".to_vec(),
    )
    .unwrap();
    add_file(
        &mut archive.files,
        omitted_child,
        b"inside omitted directory".to_vec(),
    )
    .unwrap();

    let (_target, data, config) = tests::profile().await;
    tests::queue_restore(&data, &archive);
    process_startup(&data, &config).await.unwrap();
    let status: BackupStatus =
        serde_json::from_slice(&fs::read(data.join("local-backup/status.json")).unwrap()).unwrap();
    assert_eq!(status.code, Some(BackupStatusCode::Restored));
    assert!(
        status.message.contains("Skipped 1 working-folder"),
        "{}",
        status.message
    );
    assert!(status.message.contains("[00, d8]"), "{}", status.message);
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    let working = crate::architect_launch::read_folder(&pool, &source.scope.system_start_id)
        .await
        .unwrap();
    assert_eq!(
        fs::read(Path::new(&working).join("ordinary.txt")).unwrap(),
        b"portable content"
    );
    assert_eq!(fs::read_dir(working).unwrap().count(), 1);
    pool.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn restore_reads_legacy_working_paths_and_rebases_their_links() {
    let (_source, source_data, source_config, source) = launch_profile("legacy").await;
    let mut archive = capture(&source_data, &source_config, BTreeMap::new(), true)
        .await
        .unwrap();
    let root = format!(
        "data/{}",
        source
            .folder
            .strip_prefix(&source_data.canonicalize().unwrap())
            .unwrap()
            .display()
    );
    let legacy_path = format!("{root}/legacy.txt");
    archive
        .files
        .retain(|name, _| !name.starts_with(&format!("{root}/")));
    // Legacy ZIP members use their plain manifest path as the payload name.
    let staging = Arc::new(private_staging(&source_data).unwrap());
    let entry = bundle::stage(&staging, &legacy_path, &b"legacy content"[..], false).unwrap();
    archive.files.insert(legacy_path, entry);
    archive.launch = Some(serde_json::from_value(serde_json::json!({
        "directories": [root, format!("{root}/sub")],
        "links": {(format!("{root}/old-link")): {"target": source.folder.join("sub/.././legacy.txt"), "directory": false}},
        "missing": []
    })).unwrap());

    let (_target, data, config) = tests::profile().await;
    tests::queue_restore(&data, &archive);
    process_startup(&data, &config).await.unwrap();
    assert_eq!(
        status_code(&data.join("local-backup")),
        Some(BackupStatusCode::Restored)
    );
    let pool = db::create_pool(&data.join("macro.db")).await.unwrap();
    let working = PathBuf::from(
        crate::architect_launch::read_folder(&pool, &source.scope.system_start_id)
            .await
            .unwrap(),
    );
    assert_eq!(
        fs::read_link(working.join("old-link")).unwrap().as_os_str(),
        working.join("sub/.././legacy.txt").as_os_str()
    );
    assert_eq!(
        fs::read(working.join("old-link")).unwrap(),
        b"legacy content"
    );
    pool.close().await;
}
