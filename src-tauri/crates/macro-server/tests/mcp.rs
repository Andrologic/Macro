//! Refusals of the MCP client before any exchange, on synthetic spaces. The unit
//! tests of `connections::mcp` cover the exchanges with a loopback server, which
//! this public interface must never reach.
#![cfg(target_os = "linux")]
mod support;

use macro_server::{
    connections::{
        mcp::{list_tools, McpServer, Protocol, SecretDelivery},
        ConnectionClass, ConnectionRef, Operation, WriteReason,
    },
    deployment::ConnectionUse,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::SpaceStore,
    vault::SpaceKey,
};
use support::*;

fn declared() -> McpServer {
    McpServer {
        connection_id: "conn_demo".into(),
        origin: "origin-demo".into(),
        server: "reports".into(),
        secret_name: "DEMO_TOKEN".into(),
        delivery: SecretDelivery::Bearer,
        // Reserved name: even by mistake, no real service would answer.
        destination: "https://mcp.example.test/mcp".into(),
        protocol: Protocol::Auto,
        read_tools: Vec::new(),
    }
}

fn approved(server: &McpServer) -> ConnectionUse {
    ConnectionUse {
        component: "agents/main".into(),
        connection_id: server.connection_id.clone(),
        destination: server.destination.clone(),
        secret_names: vec![server.secret_name.clone()],
    }
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        actor: "actor_demo".into(),
        params_sha256: "a".repeat(64),
    }
}

async fn open(spaces: &Spaces, id: &str) -> SpaceStore {
    let root = spaces.create(id);
    create_key(spaces.path());
    let id = ServerSpaceId::parse(id).unwrap();
    let context = SpaceContext::open(id, root, effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(spaces.path()).unwrap();
    SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap()
}

async fn connect(store: &SpaceStore, server: &McpServer, class: ConnectionClass, value: &[u8]) {
    let connection = ConnectionRef {
        id: server.connection_id.clone(),
        class,
        binding_sha256: server.binding_sha256(),
        generation: 0,
    };
    let written = store
        .write_secret(
            &operation("connect"),
            &connection,
            WriteReason::Reconnection,
            value,
        )
        .await
        .unwrap();
    assert!(written.succeeded);
}

async fn refusal(store: &SpaceStore, server: &McpServer) -> &'static str {
    let error = list_tools(store, server, &approved(server)).await;
    error.unwrap_err().code()
}

#[tokio::test]
async fn only_a_public_https_service_is_accepted() {
    let spaces = Spaces::new();
    let store = open(&spaces, A).await;
    for destination in [
        "",
        "mcp.example.test/mcp",
        "http://mcp.example.test/mcp",
        "http://127.0.0.1:8080/mcp",
        "https://127.0.0.1/mcp",
        "https://[::1]/mcp",
        "https://10.0.0.1/mcp",
        "https://8.8.8.8/mcp",
        "https://localhost/mcp",
        "https://mcp.localhost/mcp",
        "https://nas.local/mcp",
        "https://user:pass@mcp.example.test/mcp",
        "https://mcp.example.test/mcp?key=demo",
        "https://mcp.example.test/mcp#part",
        // Addresses that would not be called as they were approved.
        "https://mcp.example.test/a/../mcp",
        "https://MCP.example.test/mcp",
        "https://mcp.example.test:443/mcp",
    ] {
        let server = McpServer {
            destination: destination.into(),
            ..declared()
        };
        assert_eq!(
            refusal(&store, &server).await,
            "validation_failed",
            "{destination}"
        );
    }
    for name in ["", "a b", "Host", "Mcp-Session-Id", "Content-Type"] {
        let server = McpServer {
            delivery: SecretDelivery::Header(name.into()),
            ..declared()
        };
        assert_eq!(
            refusal(&store, &server).await,
            "validation_failed",
            "{name}"
        );
    }
}

#[tokio::test]
async fn the_declared_server_must_be_the_approved_one() {
    let spaces = Spaces::new();
    let store = open(&spaces, A).await;
    let server = declared();
    connect(&store, &server, ConnectionClass::Mcp, b"synthetic").await;
    let plan = approved(&server);
    let changed = [
        ConnectionUse {
            connection_id: "conn_other".into(),
            ..plan.clone()
        },
        ConnectionUse {
            destination: "https://mcp.example.test/other".into(),
            ..plan.clone()
        },
        ConnectionUse {
            secret_names: vec!["OTHER_TOKEN".into()],
            ..plan.clone()
        },
        ConnectionUse {
            secret_names: vec!["DEMO_TOKEN".into(), "OTHER_TOKEN".into()],
            ..plan
        },
    ];
    for approved in changed {
        let error = list_tools(&store, &server, &approved).await.unwrap_err();
        assert_eq!(error.code(), "plan_changed");
    }
}

#[tokio::test]
async fn a_secret_only_serves_the_connection_it_was_given_for() {
    const REFUSED: &str = "CONNECTION_REAUTH_REQUIRED";
    let spaces = Spaces::new();
    let (a, b) = (open(&spaces, A).await, open(&spaces, B).await);
    let server = declared();
    assert_eq!(refusal(&a, &server).await, REFUSED);
    connect(&a, &server, ConnectionClass::Mcp, b"synthetic").await;
    // The same identifier in the space of another user.
    assert_eq!(refusal(&b, &server).await, REFUSED);
    // The key of a model, even with the right binding.
    connect(&b, &server, ConnectionClass::Model, b"synthetic").await;
    assert_eq!(refusal(&b, &server).await, REFUSED);

    let changed = [
        McpServer {
            origin: "origin-other".into(),
            ..declared()
        },
        McpServer {
            server: "other".into(),
            ..declared()
        },
        McpServer {
            secret_name: "OTHER_TOKEN".into(),
            ..declared()
        },
        McpServer {
            destination: "https://mcp.example.test/other".into(),
            ..declared()
        },
        McpServer {
            delivery: SecretDelivery::Header("X-Demo-Key".into()),
            ..declared()
        },
    ];
    for changed in changed {
        assert_ne!(changed.binding_sha256(), server.binding_sha256());
        assert_eq!(refusal(&a, &changed).await, REFUSED);
    }

    a.revoke_connection(&operation("revoke"), &server.connection_id)
        .await
        .unwrap();
    assert_eq!(refusal(&a, &server).await, REFUSED);
}
