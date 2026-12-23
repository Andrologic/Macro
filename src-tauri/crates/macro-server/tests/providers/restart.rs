//! Setup through the public interface, then its recovery by another process. The
//! policy file has the owners that the installation gives it.
use super::*;
use macro_server::{
    connect::{
        canonical::encode_key, identity::Binding, rights::Device, session::RelayOrigin,
        store::SpaceInstanceStore, MANDATE_MS,
    },
    connections::access::setup::{
        Configure, ConfiguredProvider, NewKey, PersonalSetup, ProviderKey, Renew,
    },
};
use serde_json::Value;

const TEST: &str = "restart::another_process_restores_the_providers_configured_by_the_owner";
const PHASE: &str = "MACRO_SERVER_TEST_SETUP_PHASE";
const RELAY: &str = "https://relay.example.test";

/// Run one phase of this test in its own process.
fn run(phase: &str, installation: &Installation) {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", TEST, "--nocapture"])
        .env(PHASE, phase)
        .env("MACRO_SERVER_TEST_ROOT", installation.spaces().join(A))
        .env("HOME", installation.path("spaces"));
    let output = with_owners(command, &installation.spaces().join(A))
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success() && text.contains("1 passed"),
        "{phase}: {text}\n{errors}"
    );
    assert!(!text.contains("synthetic-key") && !errors.contains("synthetic-key"));
}

fn association() -> (Binding, Device, Value) {
    let answer: Value = serde_json::from_str(include_str!(
        "../../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json"
    ))
    .unwrap();
    let result = &answer["result"]["receipt"]["result"];
    let mut binding: Binding = serde_json::from_value(result["binding"].clone()).unwrap();
    binding.space_id = A.into();
    let rights = &result["rights"];
    let text = |name: &str| rights[name].as_str().unwrap().to_owned();
    let owner = Device {
        account_id: text("account_id"),
        session_id: text("session_id"),
        device_id: text("device_id"),
    };
    (binding, owner, rights["permissions"].clone())
}

/// Rows of an association. The unit tests of the setup record a real one.
async fn associate(store: &SpaceStore) {
    let (binding, owner, permissions) = association();
    sqlx::query(
        "UPDATE server_space SET hold = 'none', relay_origin = ?, account_id = ?,
             instance_id = ?, rights_validated_at_ms = ?",
    )
    .bind(RELAY)
    .bind(&binding.account_id)
    .bind(&binding.instance_id)
    .bind(Now.now() - MANDATE_MS / 2)
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
             published_generation, permissions_json, encryption_key)
         VALUES (?, ?, ?, 1, 1, ?, ?)",
    )
    .bind(&binding.instance_id)
    .bind(&owner.session_id)
    .bind(&owner.device_id)
    .bind(permissions.to_string())
    .bind(encode_key(&[4; 32]))
    .execute(store.pool())
    .await
    .unwrap();
}

async fn setup(store: &Arc<SpaceStore>) -> Arc<PersonalSetup<Now>> {
    let origin = RelayOrigin::parse(RELAY).unwrap();
    let instance = SpaceInstanceStore::open(store, &origin, &association().0)
        .await
        .unwrap();
    PersonalSetup::open(store.clone(), instance, Now)
        .await
        .unwrap()
}

fn new_key(generation: i64, value: &[u8]) -> NewKey {
    NewKey {
        generation,
        value: ProviderKey::new(value.to_vec()).unwrap(),
    }
}

fn configuration() -> Configure {
    let keys = [FIRST_KEY, SECOND_KEY].map(|key| Some(new_key(0, key)));
    Configure {
        operation_id: "operation-configure".into(),
        generation: 0,
        providers: declared()
            .into_iter()
            .zip(keys)
            .map(|(provider, key)| ConfiguredProvider { provider, key })
            .collect(),
        default_model: Some("first/gpt-5.4".into()),
    }
}

#[tokio::test]
async fn another_process_restores_the_providers_configured_by_the_owner() {
    let Ok(phase) = std::env::var(PHASE) else {
        let installation = Installation::new();
        let root = installation.create(A);
        let account = association().0.account_id;
        let policy = json!({
            "v": 1, "spaceId": A, "revision": 2, "kind": "owner",
            "admission": "open", "reason": null,
            "account": { "relayOrigin": RELAY, "accountId": account },
        });
        installation.write_policy(A, &policy.to_string());
        run("configure", &installation);
        run("restore", &installation);
        assert!(assert_sealed(&root) > 1);
        return;
    };
    let root = std::env::var_os("MACRO_SERVER_TEST_ROOT").unwrap();
    let store = open(Path::new(&root)).await;
    let owner = association().1;
    let plan = [approved(&provider("first")), approved(&provider("second"))];
    if phase == "configure" {
        associate(&store).await;
        let setup = setup(&store).await;
        let done = setup.configure(&owner, configuration()).await.unwrap();
        assert!(done.succeeded);
        let renewal = Renew {
            operation_id: "operation-renew".into(),
            connection_id: "conn_first".into(),
            key: new_key(1, RENEWED_KEY),
        };
        assert!(setup.renew(&owner, renewal).await.unwrap().succeeded);
        let revoked = setup.revoke(&owner, "operation-revoke".into(), "conn_second".into());
        assert!(revoked.await.unwrap().succeeded);
        // The process ends without closing its storage.
        return;
    }
    let setup = setup(&store).await;
    let models = setup.models();
    let default = models.default_model().unwrap();
    assert_eq!(default.as_deref(), Some("first/gpt-5.4"));
    assert_eq!(key(models, &plan[0]).await.unwrap(), RENEWED_KEY);
    assert_eq!(key(models, &plan[1]).await, Err(REAUTH));
    let state = setup.state(&owner).await.unwrap();
    assert_eq!(state.settings.generation(), 1);
    let states = state.connections.iter().map(|it| it.state.as_str());
    assert_eq!(states.collect::<Vec<_>>(), ["active", "revoked"]);
    let again = setup.configure(&owner, configuration()).await.unwrap();
    assert_eq!(again.body["generation"], 1);
    assert_eq!(key(models, &plan[0]).await.unwrap(), RENEWED_KEY);
}
