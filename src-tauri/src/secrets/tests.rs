use super::chatgpt::parse_serialized_chatgpt_secret;
use super::store::{
    install_migration_failure_after_replace, test_store, with_test_store_file_lock,
};
use super::{
    delete_api_key, delete_provider_secret, get_api_key, get_chatgpt_secret, init,
    metadata_for_api_key, set_api_key, set_chatgpt_secret, ChatGptSecret,
};
use std::collections::BTreeMap;

fn secret() -> ChatGptSecret {
    ChatGptSecret {
        access_token: "access-token".to_string(),
        refresh_token: "refresh-token".to_string(),
        access_token_expires_at: Some("2026-05-09T12:00:00Z".to_string()),
        account_id: Some("acct-123".to_string()),
        auth_source: "oauth".to_string(),
    }
}

#[test]
fn public_secret_helpers_roundtrip_api_keys_and_chatgpt_sessions() {
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    init(temp.path()).expect("initialize local secret store");
    let api_provider_id = format!("api-{}", uuid::Uuid::new_v4());
    let chatgpt_provider_id = format!("chatgpt-{}", uuid::Uuid::new_v4());
    let chatgpt_secret = secret();

    set_api_key(&api_provider_id, "test-api-key").expect("set api key");
    assert_eq!(
        get_api_key(&api_provider_id)
            .expect("get api key")
            .as_deref(),
        Some("test-api-key")
    );
    delete_api_key(&api_provider_id).expect("delete api key");
    assert!(get_api_key(&api_provider_id)
        .expect("get deleted api key")
        .is_none());

    set_chatgpt_secret(&chatgpt_provider_id, &chatgpt_secret).expect("set ChatGPT secret");
    assert_eq!(
        get_chatgpt_secret(&chatgpt_provider_id).expect("get ChatGPT secret"),
        Some(chatgpt_secret)
    );
    delete_provider_secret(&chatgpt_provider_id).expect("delete ChatGPT secret");
    assert!(get_chatgpt_secret(&chatgpt_provider_id)
        .expect("get deleted ChatGPT secret")
        .is_none());
}

#[test]
fn speech_secret_metadata_accepts_current_and_legacy_prefixes() {
    for id in ["speech-provider:dictation", "speech:dictation"] {
        let metadata = metadata_for_api_key(id.to_string());
        assert_eq!(metadata.namespace, "speech");
        assert_eq!(metadata.secret_ref, "macro-secret://speech/dictation");
    }
}

#[test]
fn init_clears_public_secret_caches_when_store_path_changes() {
    let _guard = super::lock_test_store();
    let first = tempfile::tempdir().expect("first tempdir");
    let second = tempfile::tempdir().expect("second tempdir");
    let provider_id = format!("provider-{}", uuid::Uuid::new_v4());

    init(first.path()).expect("initialize first store");
    set_api_key(&provider_id, "test-api-key").expect("set first key");
    assert_eq!(
        get_api_key(&provider_id).expect("get first key").as_deref(),
        Some("test-api-key")
    );

    init(second.path()).expect("initialize second store");

    assert!(get_api_key(&provider_id)
        .expect("get key from second store")
        .is_none());
}

#[test]
fn local_store_roundtrips_api_keys_and_chatgpt_sessions() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let store = test_store(path);
    let chatgpt_secret = secret();

    store
        .update_file(|data| {
            data.api_keys
                .insert("openai".to_string(), "test-api-key".to_string());
            data.chatgpt_sessions
                .insert("chatgpt".to_string(), chatgpt_secret.clone());
        })
        .expect("write secrets");

    let data = store.read_file().expect("read secrets");
    assert_eq!(
        data.api_keys.get("openai").map(String::as_str),
        Some("test-api-key")
    );
    assert_eq!(data.chatgpt_sessions.get("chatgpt"), Some(&chatgpt_secret));

    let persisted: serde_json::Value = serde_json::from_slice(
        &std::fs::read(temp.path().join("provider-secrets.json")).expect("persisted secrets"),
    )
    .expect("valid JSON");
    assert_eq!(persisted["version"], serde_json::json!(2));
    assert_eq!(
        persisted.pointer("/namespaces/providers/openai"),
        Some(&serde_json::json!("test-api-key"))
    );
    assert!(persisted.get("api_keys").is_none());
}

#[test]
fn init_backs_up_a_legacy_secret_file_before_upgrading_it() {
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let legacy = r#"{"version":1,"api_keys":{"openai":"kept"},"chatgpt_sessions":{}}"#;
    std::fs::write(&path, legacy).expect("legacy secrets");

    init(temp.path()).expect("upgrade secret store");

    assert_eq!(
        std::fs::read_to_string(temp.path().join("provider-secrets.json.v1.bak"))
            .expect("version backup"),
        legacy
    );
    assert_eq!(
        get_api_key("openai").expect("migrated secret").as_deref(),
        Some("kept")
    );
}

#[test]
fn init_finishes_a_migration_that_failed_after_replacing_the_canonical_file() {
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let legacy = r#"{"version":1,"api_keys":{"openai":"kept"},"chatgpt_sessions":{}}"#;
    std::fs::write(&path, legacy).expect("legacy secrets");
    install_migration_failure_after_replace(path.clone());

    let error = init(temp.path()).expect_err("injected migration failure");
    assert!(error
        .to_string()
        .contains("injected secret migration failure after canonical replacement"));
    assert!(temp
        .path()
        .join("provider-secrets.migration-pending.json")
        .exists());
    let replaced: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).expect("replaced canonical secrets"))
            .expect("version 2 canonical JSON");
    assert_eq!(replaced["version"], serde_json::json!(2));

    init(temp.path()).expect("recover pending secret migration");

    assert!(!temp
        .path()
        .join("provider-secrets.migration-pending.json")
        .exists());
    assert_eq!(
        get_api_key("openai").expect("recovered secret").as_deref(),
        Some("kept")
    );
    assert_eq!(
        std::fs::read_to_string(temp.path().join("provider-secrets.json.v1.bak"))
            .expect("migration backup"),
        legacy
    );
}

#[test]
fn pending_migration_preserves_a_divergent_canonical_store_and_quarantines_its_journal() {
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let legacy = r#"{"version":1,"api_keys":{"openai":"old"},"chatgpt_sessions":{}}"#;
    std::fs::write(&path, legacy).expect("legacy secrets");
    install_migration_failure_after_replace(path.clone());
    init(temp.path()).expect_err("inject migration response loss");

    let divergent =
        r#"{"version":2,"namespaces":{"providers":{"openai":"new"}},"chatgpt_sessions":{}}"#;
    std::fs::write(&path, divergent).expect("write divergent canonical store");

    init(temp.path()).expect("preserve divergent store");

    assert_eq!(
        get_api_key("openai")
            .expect("read divergent key")
            .as_deref(),
        Some("new")
    );
    let canonical: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).expect("canonical store")).unwrap();
    assert_eq!(canonical["namespaces"]["providers"]["openai"], "new");
    assert!(uuid::Uuid::parse_str(canonical["policyEpoch"].as_str().unwrap()).is_ok());
    assert_eq!(
        std::fs::read_to_string(temp.path().join("provider-secrets.json.v1.bak")).unwrap(),
        legacy
    );
    assert!(!temp
        .path()
        .join("provider-secrets.migration-pending.json")
        .exists());
    let quarantined = std::fs::read_dir(temp.path())
        .expect("read quarantine")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with("provider-secrets.migration-pending.json.conflict-"))
        .collect::<Vec<_>>();
    assert_eq!(quarantined.len(), 1);
}

#[test]
fn independent_secret_store_clients_serialize_read_modify_write_cycles() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let first = test_store(path.clone());
    let second = test_store(path.clone());
    let (first_holds_lock_tx, first_holds_lock_rx) = std::sync::mpsc::channel();
    let (release_first_tx, release_first_rx) = std::sync::mpsc::channel();
    let (second_acquired_tx, second_acquired_rx) = std::sync::mpsc::channel();

    let first_writer = std::thread::spawn(move || {
        with_test_store_file_lock(&first, |store| {
            store.update_file(|data| {
                data.api_keys
                    .insert("first".to_string(), "secret-a".to_string());
            })?;
            first_holds_lock_tx.send(()).expect("signal first lock");
            release_first_rx.recv().expect("release first lock");
            Ok(())
        })
        .expect("first writer");
    });
    first_holds_lock_rx.recv().expect("wait for first lock");

    let second_writer = std::thread::spawn(move || {
        with_test_store_file_lock(&second, |store| {
            second_acquired_tx.send(()).expect("signal second lock");
            store.update_file(|data| {
                data.api_keys
                    .insert("second".to_string(), "secret-b".to_string());
            })
        })
        .expect("second writer");
    });
    assert!(second_acquired_rx
        .recv_timeout(std::time::Duration::from_millis(150))
        .is_err());
    release_first_tx.send(()).expect("release first writer");
    first_writer.join().expect("join first writer");
    second_acquired_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("second writer acquired file lock");
    second_writer.join().expect("join second writer");

    let stored = test_store(path).read_file().expect("read merged store");
    assert_eq!(
        stored.api_keys.get("first").map(String::as_str),
        Some("secret-a")
    );
    assert_eq!(
        stored.api_keys.get("second").map(String::as_str),
        Some("secret-b")
    );
}

#[test]
fn local_store_deletes_entries_without_removing_other_secrets() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let store = test_store(path);

    store
        .update_file(|data| {
            data.api_keys
                .insert("openai".to_string(), "test-api-key".to_string());
            data.api_keys
                .insert("anthropic".to_string(), "test-api-key".to_string());
            data.chatgpt_sessions
                .insert("chatgpt".to_string(), secret());
        })
        .expect("write initial secrets");

    store
        .update_file(|data| {
            data.api_keys.remove("openai");
            data.chatgpt_sessions.remove("chatgpt");
        })
        .expect("delete selected secrets");

    let data = store.read_file().expect("read secrets");
    assert!(!data.api_keys.contains_key("openai"));
    assert!(!data.chatgpt_sessions.contains_key("chatgpt"));
    assert_eq!(
        data.api_keys.get("anthropic").map(String::as_str),
        Some("test-api-key")
    );
}

#[test]
fn missing_store_file_reads_as_empty_store() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let store = test_store(path);

    let data = store.read_file().expect("read missing file");

    assert_eq!(data.api_keys, BTreeMap::new());
    assert_eq!(data.chatgpt_sessions, BTreeMap::new());
}

#[test]
fn corrupt_store_file_is_quarantined_and_replaced_with_empty_store() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    std::fs::write(&path, "{not json").expect("write corrupt file");
    let store = test_store(path.clone());

    let data = store.read_file().expect("corrupt file should quarantine");

    assert_eq!(data.api_keys, BTreeMap::new());
    assert_eq!(data.chatgpt_sessions, BTreeMap::new());
    assert!(path.exists());
    let quarantined = std::fs::read_dir(temp.path())
        .expect("read tempdir")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.starts_with("provider-secrets.json.corrupt-"))
        .collect::<Vec<_>>();
    assert_eq!(quarantined.len(), 1);
}

#[cfg(unix)]
#[test]
fn local_store_file_uses_private_unix_permissions() {
    use std::os::unix::fs::PermissionsExt;

    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let store = test_store(path.clone());

    store
        .update_file(|data| {
            data.api_keys
                .insert("openai".to_string(), "test-api-key".to_string());
        })
        .expect("write secrets");

    let mode = std::fs::metadata(path)
        .expect("metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);
}

#[test]
fn legacy_chatgpt_secret_can_still_be_deserialized_for_explicit_imports() {
    let encoded = r#"{"version":1,"kind":"chatgpt","payload":{"access_token":"access","refresh_token":"refresh","id_token":"id","account_id":"acct-123","client_id":"client","last_refresh":null,"source":"oauth"}}"#;

    let decoded = parse_serialized_chatgpt_secret(encoded)
        .expect("parse")
        .expect("secret");

    assert_eq!(decoded.access_token, "access");
    assert_eq!(decoded.refresh_token, "refresh");
    assert_eq!(decoded.account_id.as_deref(), Some("acct-123"));
    assert_eq!(decoded.auth_source, "oauth");
}

#[test]
fn local_store_reads_legacy_chatgpt_session_shapes_without_external_secret_access() {
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    std::fs::write(
        &path,
        r#"{"version":1,"api_keys":{},"chatgpt_sessions":{"chatgpt":{"version":1,"kind":"chatgpt","payload":{"access_token":"access","refresh_token":"refresh","id_token":"id","account_id":"acct-123","client_id":"client","last_refresh":null,"source":"oauth"}}}}"#,
    )
    .expect("write legacy local store");
    let store = test_store(path);

    let data = store.read_file().expect("read legacy local store");

    let decoded = data
        .chatgpt_sessions
        .get("chatgpt")
        .expect("legacy session converted");
    assert_eq!(decoded.access_token, "access");
    assert_eq!(decoded.refresh_token, "refresh");
    assert_eq!(decoded.account_id.as_deref(), Some("acct-123"));
    assert_eq!(decoded.auth_source, "oauth");
}

#[test]
fn a_batch_of_keys_is_saved_whole_or_not_at_all() {
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    init(temp.path()).expect("initialize local secret store");
    set_api_key("mcp-env:clients:DB_USER", "previous").unwrap();
    let batch = |user: &str, password: &str| {
        vec![
            ("mcp-env:clients:DB_USER".to_string(), user.to_string()),
            (
                "mcp-env:clients:DB_PASSWORD".to_string(),
                password.to_string(),
            ),
        ]
    };
    let current = || {
        (
            get_api_key("mcp-env:clients:DB_USER").unwrap(),
            get_api_key("mcp-env:clients:DB_PASSWORD").unwrap(),
        )
    };

    // A value saved elsewhere since the card opened stops the whole batch.
    assert!(!super::api_keys::set_api_keys(
        &batch("synthetic-user", "synthetic password"),
        &["mcp-env:clients:DB_USER".to_string()],
    )
    .unwrap());
    assert_eq!(current(), (Some("previous".into()), None));

    // A reserved identifier anywhere in the batch refuses it before writing.
    let mut reserved = batch("synthetic-user", "synthetic password");
    reserved.push((format!("architect-launch:{}", "a".repeat(64)), "x".into()));
    assert!(matches!(
        super::api_keys::set_api_keys(&reserved, &[]),
        Err(super::SecretError::ReservedIdentifier)
    ));
    assert_eq!(current(), (Some("previous".into()), None));

    assert!(
        super::api_keys::set_api_keys(&batch("synthetic-user", "mot de passe été"), &[]).unwrap()
    );
    assert_eq!(
        current(),
        (
            Some("synthetic-user".into()),
            Some("mot de passe été".into())
        )
    );
}

#[test]
fn a_batch_write_failure_leaves_the_file_whole_and_the_cache_unused() {
    use super::store::{install_write_failure, WriteFailure};
    let _guard = super::lock_test_store();
    let temp = tempfile::tempdir().expect("tempdir");
    let path = temp.path().join("provider-secrets.json");
    let batch = [
        (
            "mcp-env:clients:DB_USER".to_string(),
            "synthetic-user".to_string(),
        ),
        (
            "mcp-env:clients:DB_PASSWORD".to_string(),
            "synthetic".to_string(),
        ),
    ];
    for (failure, saved) in [
        (WriteFailure::BeforeReplace, false),
        (WriteFailure::AfterReplace, true),
    ] {
        init(temp.path()).expect("initialize local secret store");
        set_api_key("mcp-env:clients:DB_USER", "previous").unwrap();
        delete_api_key("mcp-env:clients:DB_PASSWORD").unwrap();
        // Warm the cache with the previous value.
        assert_eq!(
            get_api_key("mcp-env:clients:DB_USER").unwrap().as_deref(),
            Some("previous")
        );
        // The first write of the mutation rotates the security epoch.
        install_write_failure(path.clone(), 1, failure);
        assert!(super::api_keys::set_api_keys(&batch, &[]).is_err());
        // The cache no longer answers for these keys while the policy is revoked.
        assert!(get_api_key("mcp-env:clients:DB_USER").is_err());

        init(temp.path()).expect("reopen local secret store");
        let expected = if saved {
            (
                Some("synthetic-user".to_string()),
                Some("synthetic".to_string()),
            )
        } else {
            (Some("previous".to_string()), None)
        };
        assert_eq!(
            (
                get_api_key("mcp-env:clients:DB_USER").unwrap(),
                get_api_key("mcp-env:clients:DB_PASSWORD").unwrap(),
            ),
            expected,
            "{failure:?}"
        );
    }
}
