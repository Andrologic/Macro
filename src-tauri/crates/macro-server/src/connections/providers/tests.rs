//! Two synthetic providers on a real database and a real vault. Nothing is
//! contacted: only the choice of the models and of the secrets is tested.
use super::*;
use crate::{
    connect::identity::Usage,
    connections::{Operation, WriteReason},
    deployment::{Inspection, ReceivedVersion, VersionInspector},
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    support::*,
    vault::SpaceKey,
};
use std::{fs, path::Path};

const FIRST_KEY: &[u8] = b"synthetic-key-first";
const SECOND_KEY: &[u8] = b"synthetic-key-second";
const REAUTH: &str = "CONNECTION_REAUTH_REQUIRED";

fn provider(name: &str) -> ProviderDeclaration {
    ProviderDeclaration {
        connection_id: format!("conn_{name}"),
        provider_id: format!("provider-{name}"),
        destination: format!("https://{name}.example.test/v1"),
        local_network: false,
        models: vec![ModelDeclaration {
            name: format!("{name}/model"),
            model_id: format!("model-{name}"),
            efforts: vec!["low".into()],
        }],
    }
}

fn declared() -> Vec<ProviderDeclaration> {
    vec![provider("first"), provider("second")]
}

async fn open(root: &Path) -> SpaceStore {
    let directory = root.parent().unwrap();
    create_key(directory);
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(directory).unwrap();
    SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap()
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

async fn write(store: &SpaceStore, connection: &ConnectionRef, key: &[u8]) {
    let id = format!("write-{}-{}", connection.id, connection.generation);
    let receipt = store
        .write_secret(&operation(&id), connection, WriteReason::Reconnection, key)
        .await
        .unwrap();
    assert!(receipt.succeeded);
}

async fn revoke(store: &SpaceStore, connection: &str) {
    let receipt = store
        .revoke_connection(&operation(&format!("revoke-{connection}")), connection)
        .await
        .unwrap();
    assert!(receipt.succeeded);
}

/// A space where the owner connected both providers.
async fn connected(root: &Path) -> SpaceStore {
    let store = open(root).await;
    for (provider, key) in declared().iter().zip([FIRST_KEY, SECOND_KEY]) {
        write(&store, &provider.connection(0), key).await;
    }
    store
}

async fn catalog(store: &SpaceStore, declared: &[ProviderDeclaration]) -> ProviderCatalog {
    ProviderCatalog::open(store, Kind::Owner, declared)
        .await
        .unwrap()
}

/// Inspect a real archive with one agent for each provider.
async fn inspect(catalog: &ProviderCatalog, usage: Usage) -> Inspection {
    let second = json!({ "name": "second/model", "effort": "low" });
    inspect_with(catalog, usage, second).await
}

/// The same with the `model` of the second agent.
async fn inspect_with(
    catalog: &ProviderCatalog,
    usage: Usage,
    second: serde_json::Value,
) -> Inspection {
    let agent =
        |model| json!({ "harness": "argentic", "permissions": "read-only", "model": model });
    let first = json!({ "name": "first/model", "effort": "low" });
    let project = json!({
        "projectFormat": "agsdl-project-2",
        "contract": "agsdl-0.5.0",
        "id": "daily-summary",
        "agents": { "first": agent(first), "second": agent(second) },
        "flow": { "entry": "count", "steps": {
            "count": { "type": "agent", "agent": "first", "prompt": "Count.", "next": "report" },
            "report": { "type": "agent", "agent": "second", "prompt": "Report." }
        }}
    });
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("project");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("agsdl.json"), project.to_string()).unwrap();
    let mut bytes = Vec::new();
    argentic_runtime::source::OpenedSource::open_path(&folder)
        .unwrap()
        .write_archive(&mut bytes)
        .unwrap();
    let (archive, settings) = (root.path().join("archive"), root.path().join("settings"));
    fs::write(&archive, bytes).unwrap();
    fs::write(
        &settings,
        br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution","startMessageRequired":false}"#,
    )
    .unwrap();
    catalog
        .inspector()
        .inspect(ReceivedVersion {
            archive: &archive,
            settings: &settings,
            configuration: &json!({ "start_message": null, "inputs": [], "connections": [] }),
            source: &json!({}),
            usage,
        })
        .await
        .unwrap()
}

/// Models of the plan, first then second.
async fn approved(catalog: &ProviderCatalog) -> Vec<ModelUse> {
    match inspect(catalog, Usage::Personal).await {
        Inspection::Ready(needs) => needs.models,
        Inspection::Blocked(blockers) => panic!("{blockers:?}"),
    }
}

/// Code and component of each blocker.
async fn blocked(catalog: &ProviderCatalog, usage: Usage) -> Vec<(&'static str, String)> {
    match inspect(catalog, usage).await {
        Inspection::Ready(needs) => panic!("{needs:?}"),
        Inspection::Blocked(blockers) => blockers
            .into_iter()
            .map(|blocker| (blocker.code, blocker.component.unwrap_or_default()))
            .collect(),
    }
}

fn unavailable(agent: &str) -> (&'static str, String) {
    ("model_unavailable", format!("agents/{agent}"))
}

/// Check a model as a departure would, in its own transaction.
async fn depart(
    store: &SpaceStore,
    catalog: &ProviderCatalog,
    declared: &[ProviderDeclaration],
    name: &str,
    approved: &ModelUse,
) -> Result<ConnectionRef, &'static str> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    let planned = PlannedModel {
        name,
        effort: Some("low"),
        local_network: false,
        approved,
    };
    let connection = catalog
        .recheck(&mut tx, declared, planned)
        .await
        .map_err(|error| error.code())?;
    tx.commit().await.unwrap();
    Ok(connection)
}

async fn key(store: &SpaceStore, connection: &ConnectionRef) -> Result<Vec<u8>, &'static str> {
    let secret = store.read_secret(connection).await;
    secret
        .map(|value| value.expose().to_vec())
        .map_err(|error| error.code())
}

#[tokio::test]
async fn two_providers_keep_their_own_key_across_a_restart() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let before = catalog(&store, &declared()).await;
    let plan = approved(&before).await;
    for (model, name) in plan.iter().zip(["first", "second"]) {
        assert_eq!(model.component, format!("agents/{name}"));
        assert_eq!(model.provider_id, format!("provider-{name}"));
        assert_eq!(model.model_id, format!("model-{name}"));
        assert_eq!(model.destination, format!("https://{name}.example.test/v1"));
    }
    let shown = format!("{before:?}");
    assert!(shown.contains("conn_first") && !shown.contains("synthetic-key"));
    drop(before);
    store.close().await;

    // The plan approved before the stop is still valid after it.
    let store = open(&root).await;
    let after = catalog(&store, &declared()).await;
    for ((model, name), expected) in plan
        .iter()
        .zip(["first", "second"])
        .zip([FIRST_KEY, SECOND_KEY])
    {
        let name = format!("{name}/model");
        let connection = depart(&store, &after, &declared(), &name, model)
            .await
            .unwrap();
        assert_eq!(key(&store, &connection).await.unwrap(), expected);
    }
    // The model of a provider never gives the key of the other one.
    assert_eq!(
        depart(&store, &after, &declared(), "first/model", &plan[1]).await,
        Err("plan_changed")
    );
}

#[tokio::test]
async fn a_revocation_refuses_the_departure_and_spares_the_other_provider() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let opened = catalog(&store, &declared()).await;
    let plan = approved(&opened).await;
    let admitted = depart(&store, &opened, &declared(), "first/model", &plan[0])
        .await
        .unwrap();

    revoke(&store, "conn_first").await;
    // Admitted before the revocation, but the key is not read yet.
    assert_eq!(key(&store, &admitted).await, Err(REAUTH));
    let first = depart(&store, &opened, &declared(), "first/model", &plan[0]).await;
    assert_eq!(first, Err(REAUTH));
    let second = depart(&store, &opened, &declared(), "second/model", &plan[1]).await;
    assert_eq!(key(&store, &second.unwrap()).await.unwrap(), SECOND_KEY);
    store.close().await;

    let store = open(&root).await;
    let reopened = catalog(&store, &declared()).await;
    assert_eq!(
        blocked(&reopened, Usage::Personal).await,
        [unavailable("first")]
    );
    let first = depart(&store, &reopened, &declared(), "first/model", &plan[0]).await;
    assert_eq!(first, Err(REAUTH));

    // Connected again: the former catalogue stays refused, a new one works.
    write(
        &store,
        &provider("first").connection(2),
        b"synthetic-key-new",
    )
    .await;
    let stale = depart(&store, &opened, &declared(), "first/model", &plan[0]).await;
    assert_eq!(stale, Err("GENERATION_CONFLICT"));
    let current = catalog(&store, &declared()).await;
    let first = depart(&store, &current, &declared(), "first/model", &plan[0]).await;
    assert_eq!(
        key(&store, &first.unwrap()).await.unwrap(),
        b"synthetic-key-new"
    );
}

#[tokio::test]
async fn a_changed_declaration_refuses_the_approved_model() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let opened = catalog(&store, &declared()).await;
    let plan = approved(&opened).await;
    let changes: [fn(&mut ProviderDeclaration); 6] = [
        |first| first.destination = "https://other.example.test/v1".into(),
        |first| first.provider_id = "provider-other".into(),
        |first| first.local_network = true,
        |first| first.models[0].model_id = "model-other".into(),
        |first| first.models[0].name = "first/other".into(),
        |first| first.models[0].efforts.clear(),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut now = declared();
        change(&mut now[0]);
        // Refused by the former catalogue and by one opened after the change.
        for catalog in [&opened, &catalog(&store, &now).await] {
            let first = depart(&store, catalog, &now, "first/model", &plan[0]).await;
            assert_eq!(first, Err("plan_changed"), "change {index}");
            let second = depart(&store, catalog, &now, "second/model", &plan[1]).await;
            assert!(second.is_ok(), "change {index}");
        }
    }
    // A removed provider, then a plan approved for the new destination: the key
    // of the former destination is not used for it.
    let removed = [provider("second")];
    let first = depart(&store, &opened, &removed, "first/model", &plan[0]).await;
    assert_eq!(first, Err("plan_changed"));
    let mut moved = declared();
    moved[0].destination = "https://other.example.test/v1".into();
    let reopened = catalog(&store, &moved).await;
    assert_eq!(
        blocked(&reopened, Usage::Personal).await,
        [unavailable("first")]
    );
    let new = ModelUse {
        destination: moved[0].destination.clone(),
        ..plan[0].clone()
    };
    let first = depart(&store, &reopened, &moved, "first/model", &new).await;
    assert_eq!(first, Err(REAUTH));
    let first = depart(&store, &opened, &moved, "first/model", &new).await;
    assert_eq!(first, Err("plan_changed"));
}

#[tokio::test]
async fn a_guest_never_gets_a_personal_provider() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let error = ProviderCatalog::open(&store, Kind::Guest, &declared())
        .await
        .unwrap_err();
    assert_eq!(error.code(), "provider_forbidden");
    // Even with the catalogue of an owner, a guest version stays blocked.
    let owner = catalog(&store, &declared()).await;
    let blockers = blocked(&owner, Usage::Invited).await;
    assert_eq!(blockers, [("provider_forbidden", String::new())]);
}

#[tokio::test]
async fn only_an_active_model_connection_with_its_secret_is_listed() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = open(&root).await;
    let nothing = [unavailable("first"), unavailable("second")];
    let empty = catalog(&store, &declared()).await;
    assert_eq!(blocked(&empty, Usage::Personal).await, nothing);

    // Right identifier and binding, but the secret of an MCP server.
    let mcp = ConnectionRef {
        class: ConnectionClass::Mcp,
        ..provider("first").connection(0)
    };
    write(&store, &mcp, FIRST_KEY).await;
    write(&store, &provider("second").connection(0), SECOND_KEY).await;
    let one = catalog(&store, &declared()).await;
    assert_eq!(blocked(&one, Usage::Personal).await, [unavailable("first")]);
    store.close().await;

    // A restored space has its rows but not its vault.
    fs::remove_dir_all(root.join("vault")).unwrap();
    let store = open(&root).await;
    let restored = catalog(&store, &declared()).await;
    assert_eq!(blocked(&restored, Usage::Personal).await, nothing);
}

#[tokio::test]
async fn an_unreadable_vault_is_an_error_and_not_an_absence() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    fs::write(root.join("vault/model.json"), b"{}").unwrap();
    let error = ProviderCatalog::open(&store, Kind::Owner, &declared())
        .await
        .unwrap_err();
    assert_eq!(error.code(), "VAULT_UNAVAILABLE");
}

#[tokio::test]
async fn ambiguous_declarations_and_checks_without_a_transaction_are_refused() {
    let spaces = Spaces::new();
    let store = connected(&spaces.create(A)).await;
    let opened = catalog(&store, &declared()).await;
    let plan = approved(&opened).await;
    let changes: [fn(&mut ProviderDeclaration); 6] = [
        |second| second.connection_id = "conn_first".into(),
        |second| second.provider_id = "provider-first".into(),
        |second| second.models[0].name = "first/model".into(),
        |second| second.models.clear(),
        |second| second.destination = "http://second.example.test".into(),
        |second| second.destination = "https://user:pass@second.example.test".into(),
    ];
    for change in changes {
        let mut now = declared();
        change(&mut now[1]);
        let error = ProviderCatalog::open(&store, Kind::Owner, &now)
            .await
            .unwrap_err();
        assert_eq!(error.code(), "validation_failed");
        let first = depart(&store, &opened, &now, "first/model", &plan[0]).await;
        assert_eq!(first, Err("validation_failed"));
    }
    let planned = PlannedModel {
        name: "first/model",
        effort: None,
        local_network: false,
        approved: &plan[0],
    };
    let mut db = store.pool().acquire().await.unwrap();
    let error = opened
        .recheck(&mut db, &declared(), planned)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "INVALID_REQUEST");
}

#[tokio::test]
async fn a_revoked_default_is_not_replaced_by_another_provider() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = connected(&root).await;
    let unnamed = json!({ "effort": "low" });
    let open = || async {
        catalog(&store, &declared())
            .await
            .with_default_model(Some("second/model"))
    };
    let found = inspect_with(&open().await, Usage::Personal, unnamed.clone()).await;
    let Inspection::Ready(needs) = found else {
        panic!("the default is connected");
    };
    assert_eq!(needs.default_model.as_deref(), Some("second/model"));
    assert_eq!(needs.models[1].provider_id, "provider-second");

    revoke(&store, "conn_second").await;
    let found = inspect_with(&open().await, Usage::Personal, unnamed).await;
    let Inspection::Blocked(blockers) = found else {
        panic!("no other model may be used");
    };
    assert_eq!(blockers.len(), 1);
    assert_eq!(blockers[0].code, "model_unavailable");
    assert_eq!(blockers[0].component.as_deref(), Some("agents/second"));
}
