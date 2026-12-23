//! Personal connections of the recipe: two model providers and one MCP server,
//! all fictitious. **Nothing here contacts a provider or an MCP server**, and
//! `service-guest.sh` runs these steps without any network.
use macro_server::{
    connect::{
        identity::Binding, producer::Clock, rights::Device, session::RelayOrigin,
        store::SpaceInstanceStore,
    },
    connections::{
        access::{
            setup::{Configure, ConfiguredProvider, NewKey, PersonalSetup, ProviderKey, Renew},
            PersonalProvider, Protocol,
        },
        mcp::{self, McpServer, SecretDelivery},
        providers::{ModelDeclaration, ProviderDeclaration},
        ConnectionClass, ConnectionRef, Operation, Receipt, WriteReason,
    },
    deployment::{ApprovedModel, ModelUse, Provider},
    host::Kind,
    store::SpaceStore,
};
use serde::Deserialize;
use std::sync::Arc;

/// `service-guest.sh` looks for their common prefix in the files of the space.
const FIRST_KEY: &[u8] = b"synthetic-key-first-0001";
const SECOND_KEY: &[u8] = b"synthetic-key-second-0002";
const RENEWED_KEY: &[u8] = b"synthetic-key-renewed-0003";
const MCP_KEY: &[u8] = b"synthetic-key-mcp-0004";
const DEFAULT: &str = "first/synthetic-model";

/// Device that confirmed the association, as the relay authenticated it. The
/// space checks its rights again.
#[derive(Deserialize)]
pub struct Confirmed {
    binding: Binding,
    device: Device,
}

fn provider(name: &str) -> PersonalProvider {
    PersonalProvider {
        declaration: ProviderDeclaration {
            connection_id: format!("conn_{name}"),
            provider_id: format!("provider-{name}"),
            // Reserved name: even by mistake, no real service would answer.
            destination: format!("https://{name}.example.test/v1"),
            local_network: false,
            models: vec![ModelDeclaration {
                name: format!("{name}/synthetic-model"),
                model_id: "synthetic-model".into(),
                efforts: vec![],
            }],
        },
        protocol: Protocol::ChatCompletions,
    }
}

fn new_key(generation: i64, value: &[u8]) -> NewKey {
    NewKey {
        generation,
        value: ProviderKey::new(value.to_vec()).unwrap(),
    }
}

fn configuration() -> Configure {
    let keys = [("first", FIRST_KEY), ("second", SECOND_KEY)];
    Configure {
        operation_id: "operation-providers-recipe".into(),
        generation: 0,
        providers: keys
            .map(|(name, key)| ConfiguredProvider {
                provider: provider(name),
                key: Some(new_key(0, key)),
            })
            .into(),
        default_model: Some(DEFAULT.into()),
    }
}

fn mcp_server() -> McpServer {
    McpServer {
        connection_id: "conn_mcp".into(),
        origin: "origin-recipe".into(),
        server: "reports".into(),
        secret_name: "RECIPE_TOKEN".into(),
        delivery: SecretDelivery::Bearer,
        destination: "https://mcp.example.test/mcp".into(),
        protocol: mcp::Protocol::Auto,
    }
}

fn mcp_connection(generation: i64) -> ConnectionRef {
    let server = mcp_server();
    ConnectionRef {
        binding_sha256: server.binding_sha256(),
        id: server.connection_id,
        class: ConnectionClass::Mcp,
        generation,
    }
}

/// `origin` comes from the host. The space refuses an instance it did not record.
async fn open<C: Clock + Send + Sync + 'static>(
    store: &Arc<SpaceStore>,
    origin: &RelayOrigin,
    confirmed: &Confirmed,
    clock: C,
) -> Arc<PersonalSetup<C>> {
    let instance = &confirmed.binding.instance_id;
    let (instance, binding) = SpaceInstanceStore::resume(store, origin, instance)
        .await
        .unwrap();
    assert!(binding == confirmed.binding);
    PersonalSetup::open(store.clone(), instance, clock)
        .await
        .unwrap()
}

/// First configuration of the space, by its owner.
pub async fn configure<C: Clock + Send + Sync + 'static>(
    store: Arc<SpaceStore>,
    origin: &RelayOrigin,
    confirmed: &Confirmed,
    clock: C,
) {
    let setup = open(&store, origin, confirmed, clock).await;
    let owner = &confirmed.device;
    let before = setup.state(owner).await.unwrap();
    assert_eq!(before.settings.generation(), 0);
    assert!(before.connections.is_empty());
    let receipt = setup.configure(owner, configuration()).await.unwrap();
    assert!(receipt.succeeded);
    let renewal = Renew {
        operation_id: "operation-renewal-recipe".into(),
        connection_id: "conn_first".into(),
        key: new_key(1, RENEWED_KEY),
    };
    assert!(setup.renew(owner, renewal).await.unwrap().succeeded);

    // No setup by a device exists for MCP: the host approves this declaration.
    let operation = Operation {
        id: "operation-mcp-recipe".into(),
        actor: "recipe".into(),
        params_sha256: mcp_server().binding_sha256(),
    };
    let reason = WriteReason::Reconnection;
    let written = store
        .write_secret(&operation, &mcp_connection(0), reason, MCP_KEY)
        .await
        .unwrap();
    assert!(written.succeeded);
    mcp_server().save(&store, Kind::Owner).await.unwrap();
    check(&store, &setup, owner, &receipt).await;
}

/// Same state, read by another process with the key that systemd unsealed.
pub async fn restored<C: Clock + Send + Sync + 'static>(
    store: Arc<SpaceStore>,
    origin: &RelayOrigin,
    confirmed: &Confirmed,
    clock: C,
) {
    let setup = open(&store, origin, confirmed, clock).await;
    let owner = &confirmed.device;
    let receipt = setup.configure(owner, configuration()).await.unwrap();
    check(&store, &setup, owner, &receipt).await;
}

/// The messages of these checks never show a key.
async fn check<C: Clock + Send + Sync + 'static>(
    store: &SpaceStore,
    setup: &Arc<PersonalSetup<C>>,
    owner: &Device,
    receipt: &Receipt,
) {
    // A repetition returns the first receipt and keeps the renewed key.
    let again = setup.configure(owner, configuration()).await.unwrap();
    assert_eq!(&again, receipt);
    assert_eq!(receipt.body["generation"], 1);

    let state = setup.state(owner).await.unwrap();
    assert_eq!(state.settings.generation(), 1);
    assert_eq!(state.settings.default_model(), Some(DEFAULT));
    let connections: Vec<_> = state
        .connections
        .iter()
        .map(|it| (it.connection_id.as_str(), it.generation, it.state.as_str()))
        .collect();
    assert_eq!(
        connections,
        [("conn_first", 2, "active"), ("conn_second", 1, "active")]
    );
    for (name, expected) in [("first", RENEWED_KEY), ("second", SECOND_KEY)] {
        let key = setup.models().key(&approved(name)).await.unwrap();
        assert!(key.expose() == expected, "{name}: another key");
    }

    let id = mcp_server().connection_id;
    let saved = McpServer::load(store, Kind::Owner, &id).await.unwrap();
    assert_eq!(saved, mcp_server());
    let secret = store.read_secret(&mcp_connection(1)).await.unwrap();
    assert!(secret.expose() == MCP_KEY, "mcp: another secret");
}

/// Model of a plan approved with these declarations.
fn approved(name: &str) -> ApprovedModel {
    let ProviderDeclaration {
        provider_id,
        destination,
        models,
        ..
    } = provider(name).declaration;
    ApprovedModel {
        name: models[0].name.clone(),
        effort: None,
        host_default: false,
        approved: ModelUse {
            component: "agents/main".into(),
            provider: Provider::OwnerProvider,
            provider_id,
            model_id: models[0].model_id.clone(),
            destination,
        },
    }
}
