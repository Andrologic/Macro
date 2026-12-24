//! Personal providers on a real database and a real vault, with fictitious keys.
//! Qualification and key resolution do not contact any provider.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "shared by every test target")]
#[path = "support/installation.rs"]
mod installation;
#[path = "providers/restart.rs"]
mod restart;
#[allow(dead_code, reason = "shared by every test target")]
mod support;

use installation::{with_owners, Installation};
use macro_server::{
    connect::producer::Clock,
    connections::{
        access::{PersonalModels, PersonalProvider, PersonalSettings, Protocol},
        providers::{ModelDeclaration, ProviderDeclaration},
        ConnectionClass, ConnectionRef, Operation, WriteReason,
    },
    deployment::{ApprovedModel, LaunchRequest, Launches, ModelAccess, ModelUse, Provider},
    host::Kind,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::SpaceStore,
    vault::SpaceKey,
};
use serde_json::json;
use std::{fs, path::Path, process::Command, sync::Arc};
use support::*;

const FIRST_KEY: &[u8] = b"synthetic-key-first-0001";
const SECOND_KEY: &[u8] = b"synthetic-key-second-0002";
const RENEWED_KEY: &[u8] = b"synthetic-key-renewed-0003";
const REAUTH: &str = "CONNECTION_REAUTH_REQUIRED";
const CHILD: &str = "MACRO_SERVER_TEST_PROVIDERS";

fn provider(name: &str) -> PersonalProvider {
    PersonalProvider {
        declaration: ProviderDeclaration {
            connection_id: format!("conn_{name}"),
            provider_id: format!("provider-{name}"),
            destination: format!("https://{name}.example.test/v1"),
            local_network: false,
            models: vec![ModelDeclaration {
                name: format!("{name}/gpt-5.4"),
                model_id: "gpt-5.4".into(),
                efforts: vec!["low".into()],
            }],
        },
        protocol: Protocol::OpenAiResponses,
    }
}

fn declared() -> Vec<PersonalProvider> {
    vec![provider("first"), provider("second")]
}

/// Model of a plan approved with these declarations.
fn approved(provider: &PersonalProvider) -> ApprovedModel {
    let declaration = &provider.declaration;
    ApprovedModel {
        name: declaration.models[0].name.clone(),
        effort: Some("low".into()),
        host_default: false,
        local_network: false,
        approved: ModelUse {
            component: "agents/main".into(),
            provider: Provider::OwnerProvider,
            provider_id: declaration.provider_id.clone(),
            model_id: declaration.models[0].model_id.clone(),
            destination: declaration.destination.clone(),
        },
    }
}

async fn open(root: &Path) -> Arc<SpaceStore> {
    let directory = root.parent().unwrap();
    create_key(directory);
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(directory).unwrap();
    let store = SpaceStore::open(context.lock().unwrap(), key).await;
    Arc::new(store.unwrap())
}

fn operation(id: String) -> Operation {
    Operation {
        id,
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

async fn write(store: &SpaceStore, provider: &PersonalProvider, generation: i64, key: &[u8]) {
    let connection = ConnectionRef {
        id: provider.declaration.connection_id.clone(),
        class: ConnectionClass::Model,
        binding_sha256: provider.declaration.binding_sha256(),
        generation,
    };
    let operation = operation(format!("write-{}-{generation}", connection.id));
    let receipt = store
        .write_secret(&operation, &connection, WriteReason::Reconnection, key)
        .await
        .unwrap();
    assert!(receipt.succeeded);
}

/// A space where the owner connected both providers.
async fn connected(root: &Path) -> Arc<SpaceStore> {
    let store = open(root).await;
    for (provider, key) in declared().iter().zip([FIRST_KEY, SECOND_KEY]) {
        write(&store, provider, 0, key).await;
    }
    store
}

fn models(store: &Arc<SpaceStore>) -> PersonalModels {
    PersonalModels::new(store.clone(), Kind::Owner, declared()).unwrap()
}

async fn key(models: &PersonalModels, approved: &ApprovedModel) -> Result<Vec<u8>, &'static str> {
    match models.key(approved).await {
        Ok(value) => Ok(value.expose().to_vec()),
        Err(error) => Err(error.code()),
    }
}

/// Code and pointer of the refusal, which never shows a key.
fn adapter_refusal(models: &PersonalModels, approved: &[ApprovedModel]) -> (String, String) {
    let error = models.adapter(approved).err().expect("refused");
    assert!(!format!("{error:?}").contains("synthetic-key"));
    (error.code, error.pointer)
}

fn contains(bytes: &[u8], key: &[u8]) -> bool {
    bytes.windows(key.len()).any(|part| part == key)
}

/// No file below `directory` holds one of the keys.
fn assert_sealed(directory: &Path) -> usize {
    let mut files = 0;
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files += assert_sealed(&path);
        } else {
            let bytes = fs::read(&path).unwrap();
            for key in [FIRST_KEY, SECOND_KEY, RENEWED_KEY] {
                assert!(!contains(&bytes, key), "{}", path.display());
            }
            files += 1;
        }
    }
    files
}

#[tokio::test]
async fn each_approved_model_gets_only_the_key_of_its_provider() {
    use std::os::unix::ffi::OsStrExt;
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let saved = PersonalSettings::save(
        &store,
        Kind::Owner,
        0,
        declared(),
        Some("second/gpt-5.4".into()),
    )
    .await
    .unwrap();
    let (access, _) = PersonalModels::restore(store.clone(), Kind::Owner)
        .await
        .unwrap();

    let plan = [approved(&provider("first")), approved(&provider("second"))];
    assert_eq!(key(&access, &plan[0]).await.unwrap(), FIRST_KEY);
    assert_eq!(key(&access, &plan[1]).await.unwrap(), SECOND_KEY);

    // The approval of a provider never gives the key of the other one.
    let mut mixed = plan[0].clone();
    mixed.approved = plan[1].approved.clone();
    assert_eq!(key(&access, &mixed).await, Err("plan_changed"));

    access.adapter(&plan).unwrap();
    for (_, value) in std::env::vars_os() {
        assert!(!contains(value.as_bytes(), b"synthetic-key"));
    }

    // The plan and the keys are still valid after a restart.
    drop(access);
    Arc::into_inner(store).unwrap().close().await;
    assert!(assert_sealed(&root) > 1);
    let store = open(&root).await;
    let (access, settings) = PersonalModels::restore(store.clone(), Kind::Owner)
        .await
        .unwrap();
    assert_eq!(settings, saved);
    assert_eq!(settings.default_model(), Some("second/gpt-5.4"));
    let default = || access.default_model().unwrap();
    assert_eq!(default().as_deref(), Some("second/gpt-5.4"));
    // New declarations keep the choice. Only saved settings replace it.
    access.declare(declared()).unwrap();
    assert_eq!(default().as_deref(), Some("second/gpt-5.4"));
    let name = Some("first/gpt-5.4".into());
    let changed = PersonalSettings::save(&store, Kind::Owner, 1, declared(), name).await;
    access.apply(&changed.unwrap());
    assert_eq!(default().as_deref(), Some("first/gpt-5.4"));
    assert_eq!(key(&access, &plan[1]).await.unwrap(), SECOND_KEY);

    assert_eq!(key(&access, &plan[0]).await.unwrap(), FIRST_KEY);
    write(&store, &provider("first"), 1, RENEWED_KEY).await;
    assert_eq!(key(&access, &plan[0]).await.unwrap(), RENEWED_KEY);
    assert!(assert_sealed(&root) > 1);
}

#[tokio::test]
async fn a_revoked_or_unreadable_connection_gives_no_key() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let access = models(&store);
    let plan = [approved(&provider("first")), approved(&provider("second"))];
    let revoke = operation("revoke-first".into());
    let receipt = store.revoke_connection(&revoke, "conn_first").await;
    assert!(receipt.unwrap().succeeded);
    assert_eq!(key(&access, &plan[0]).await, Err(REAUTH));
    assert_eq!(key(&access, &plan[1]).await.unwrap(), SECOND_KEY);

    // A provider that was never connected.
    access.declare(vec![provider("third")]).unwrap();
    let third = approved(&provider("third"));
    assert_eq!(key(&access, &third).await, Err(REAUTH));

    access.declare(declared()).unwrap();
    fs::write(root.join("vault/model.json"), b"{}").unwrap();
    assert_eq!(key(&access, &plan[1]).await, Err("VAULT_UNAVAILABLE"));
}

#[tokio::test]
async fn a_changed_declaration_gives_neither_the_key_nor_an_adapter() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let access = models(&store);
    let plan = approved(&provider("first"));
    let changes: [fn(&mut ProviderDeclaration); 6] = [
        |first| first.destination = "https://other.example.test/v1".into(),
        |first| first.provider_id = "provider-other".into(),
        |first| first.local_network = true,
        |first| first.models[0].name = "other/gpt-5.4".into(),
        |first| {
            first.models[0].name = "first/gpt-5.5".into();
            first.models[0].model_id = "gpt-5.5".into();
        },
        |first| first.models[0].efforts.clear(),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut now = declared();
        change(&mut now[0].declaration);
        access.declare(now).unwrap();
        assert_eq!(
            key(&access, &plan).await,
            Err("plan_changed"),
            "change {index}"
        );
        let refusal = adapter_refusal(&access, std::slice::from_ref(&plan));
        assert_eq!(refusal.0, "plan_changed", "change {index}");
    }
    // A new approval does not send the former key to the new destination.
    let mut moved = provider("first");
    moved.declaration.destination = "https://other.example.test/v1".into();
    access.declare(vec![moved.clone()]).unwrap();
    assert_eq!(key(&access, &approved(&moved)).await, Err(REAUTH));
}

#[tokio::test]
async fn a_guest_and_an_inexact_declaration_are_refused() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let refusal = |kind, providers| {
        let access = PersonalModels::new(store.clone(), kind, providers);
        access.err().map(|error| error.code())
    };
    assert_eq!(refusal(Kind::Guest, declared()), Some("provider_forbidden"));
    assert_eq!(refusal(Kind::Owner, Vec::new()), None);
    let access = models(&store);
    let changes: [fn(&mut ProviderDeclaration); 6] = [
        // Argentic would call another model than the approved one.
        |second| second.models[0].model_id = "gpt-5.5".into(),
        |second| second.models[0].name = "gpt-5.4".into(),
        // Argentic would use one destination for both providers.
        |second| second.models[0].name = "first/gpt-5.4#second".into(),
        |second| second.models[0].efforts = vec!["unknown".into()],
        |second| second.destination = "http://second.example.test/v1".into(),
        |second| second.connection_id = "conn_first".into(),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut now = declared();
        change(&mut now[1].declaration);
        let found = refusal(Kind::Owner, now.clone());
        assert_eq!(found, Some("validation_failed"), "change {index}");
        assert!(access.declare(now).is_err());
    }
    // The refused declarations did not replace the previous ones.
    let second = approved(&provider("second"));
    assert_eq!(key(&access, &second).await.unwrap(), SECOND_KEY);
}

struct Now;

impl Clock for Now {
    fn now(&self) -> i64 {
        1_768_028_400_000
    }
}

/// `Launches` reads the declarations and the vault through the real access. No
/// version is published here, so the request stops at its deployment.
#[tokio::test]
async fn launches_open_the_catalogue_of_the_personal_models() {
    // The policy must belong to `root`: run again with `support/owners.c`.
    if std::env::var_os(CHILD).is_none() {
        let home = tempfile::tempdir().unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "launches_open_the_catalogue_of_the_personal_models",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env("HOME", home.path());
        let output = with_owners(command, &home.path().join("spaces").join(A))
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&output.stdout);
        let errors = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && text.contains("1 passed"),
            "{text}\n{errors}"
        );
        assert!(!text.contains("synthetic-key") && !errors.contains("synthetic-key"));
        return;
    }
    let installation = Installation::new();
    std::env::set_var("MACRO_SERVER_TEST_OWNERS", installation.path("owners"));
    let root = installation.create(A);
    let policy = |kind: &str| {
        json!({
            "v": 1, "spaceId": A, "revision": 2, "kind": kind,
            "admission": "open", "reason": null,
            "account": { "relayOrigin": "https://relay.example.test", "accountId": "account-alice" },
        })
        .to_string()
    };
    installation.write_policy(A, &policy("owner"));
    let store = connected(&root).await;
    let (launches, _) = Launches::open(store.clone(), models(&store), Now, Default::default())
        .await
        .unwrap();
    let request = LaunchRequest {
        operation_id: "operation-launch".into(),
        actor_id: "alice".into(),
        deployment_id: "deployment-absent".into(),
        revision: 1,
    };
    let refusal = || async { launches.launch(request.clone()).await.unwrap_err().code };
    assert_eq!(refusal().await, "not_found");
    fs::write(root.join("vault/model.json"), b"{}").unwrap();
    assert_eq!(refusal().await, "VAULT_UNAVAILABLE");
    // Refused before the vault is read.
    installation.write_policy(A, &policy("guest"));
    assert_eq!(refusal().await, "provider_forbidden");
}

#[tokio::test]
async fn only_the_owner_can_replace_a_current_and_unambiguous_default() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let save = |kind, generation, name: &'static str| {
        PersonalSettings::save(&store, kind, generation, declared(), Some(name.into()))
    };
    let empty = PersonalSettings::load(&store, Kind::Owner).await.unwrap();
    assert_eq!(empty.generation(), 0);
    assert_eq!(empty.default_model(), None);
    assert_eq!(
        save(Kind::Guest, 0, "first/gpt-5.4")
            .await
            .unwrap_err()
            .code(),
        "provider_forbidden"
    );
    let first = save(Kind::Owner, 0, "first/gpt-5.4").await.unwrap();
    assert_eq!(
        PersonalSettings::load(&store, Kind::Guest)
            .await
            .unwrap_err()
            .code(),
        "provider_forbidden"
    );
    assert_eq!(
        save(Kind::Owner, 0, "second/gpt-5.4")
            .await
            .unwrap_err()
            .code(),
        "GENERATION_CONFLICT"
    );
    assert_eq!(
        save(Kind::Owner, 1, "other/gpt-5.4")
            .await
            .unwrap_err()
            .code(),
        "validation_failed"
    );
    assert_eq!(
        PersonalSettings::load(&store, Kind::Owner).await.unwrap(),
        first
    );
    let (a, b) = tokio::join!(
        save(Kind::Owner, 1, "first/gpt-5.4"),
        save(Kind::Owner, 1, "second/gpt-5.4")
    );
    let (Ok(saved), Err(error)) = (if a.is_ok() { (a, b) } else { (b, a) }) else {
        panic!("expected exactly one writer")
    };
    assert_eq!(error.code(), "GENERATION_CONFLICT");
    assert_eq!(saved.generation(), 2);
    assert_eq!(
        PersonalSettings::load(&store, Kind::Owner).await.unwrap(),
        saved
    );
    sqlx::query(
        "UPDATE app_settings SET value_json = '{}' WHERE key = 'macro-server:personal-models:v1'",
    )
    .execute(store.pool())
    .await
    .unwrap();
    assert_eq!(
        PersonalSettings::load(&store, Kind::Owner)
            .await
            .unwrap_err()
            .code(),
        "validation_failed"
    );
}
