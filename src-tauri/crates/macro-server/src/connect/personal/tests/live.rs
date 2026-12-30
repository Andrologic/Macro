//! Account of a person on a service of the opt-in bench `dev/macro-server/mcp-live`:
//! sealed requests, vault and SQLite of this crate, against an independent OAuth
//! authority and the bearer check of the official MCP SDK. The browser is simulated.
use super::*;
use crate::connections::mcp::{live, McpServer, McpUse, RunMcp};
use argentic_runtime::persistence::dto::EngineSourceRevision;
use std::{
    io::{Read, Write},
    net::TcpListener,
};

/// What Desktop does around the browser: a listener on the loopback, whose answer it
/// gives back without reading it.
fn returned(listener: TcpListener) -> String {
    let (mut stream, _) = listener.accept().unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        head.push(byte[0]);
    }
    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    let line = String::from_utf8(head).unwrap();
    let target = line.split(' ').nth(1).unwrap();
    target.split_once('?').unwrap().1.to_owned()
}

fn declaration(server: &McpServer) -> Value {
    json!({
        "origin": server.origin, "server": server.server, "secret_name": server.secret_name,
        "delivery": { "kind": "account" }, "destination": server.destination,
        "protocol": "auto", "read_tools": server.read_tools,
    })
}

/// The whole path of a person: the page, the browser, then the answer.
async fn authorize(
    desktop: &mut Desktop,
    server: &McpServer,
    generation: i64,
    refuse: bool,
) -> Result<Value, String> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let redirect = format!(
        "http://{}/synthetic-callback-0001",
        listener.local_addr().unwrap()
    );
    let body = json!({ "connection_id": server.connection_id,
        "declaration": declaration(server), "redirect_uri": redirect });
    let page = desktop.call("connections.authorize", body).await?;
    let page = page["authorization_url"].as_str().unwrap().to_owned();
    let answer = tokio::task::spawn_blocking(move || {
        let answer = std::thread::spawn(|| returned(listener));
        live::browse(&page, refuse);
        answer.join().unwrap()
    });
    let add = json!({
        "operation_id": format!("add-{}-{generation}-{refuse}", server.connection_id),
        "connection_id": server.connection_id, "expected_generation": generation,
        "declaration": declaration(server), "secret": answer.await.unwrap(),
    });
    desktop.call("connections.add", add).await
}

#[tokio::test]
#[ignore = "requires dev/macro-server/mcp-live/run.sh --local"]
async fn an_account_is_connected_renewed_and_ended_with_a_real_authority() {
    let (long, short) = (live::server("notes"), live::server("short"));
    let mut site = Site::new().await;
    let space = site.started().await;
    let (stop, stopped) = watch::channel(false);
    let running = space.run(stopped, |_| {}, |_| {});
    let (desktop, store) = (&mut site.desktop, site.store.clone());
    let calls = async {
        let refused = authorize(desktop, &long, 0, true).await;
        assert_eq!(refused.unwrap_err(), "unauthorized");
        let state = desktop.call("connections.read", json!({})).await.unwrap();
        assert_eq!(state["connections"], json!([]));

        let added = authorize(desktop, &long, 0, false).await.unwrap();
        assert_eq!(added["generation"], 1);
        let state = desktop.call("connections.read", json!({})).await.unwrap();
        assert_eq!(state["connections"][0]["state"], "active");
        let granted = live::tokens(&store, &long).await;
        for secret in ["access", "refresh"] {
            let secret = granted[secret].as_str().expect("the access can be renewed");
            assert!(!state.to_string().contains(secret));
        }
        live::hand_over(&granted);
        // The service checks the signature, the audience and the scope of the token.
        let tools = live::catalogue(&store, &long).await.unwrap();
        assert_eq!(tools, ["read-notes", "delete-notes"]);

        // Near its end, the authority replaces both tokens.
        let near = granted["expires_at_ms"].as_i64().unwrap() - 60_000;
        let (token, _) = live::access_at(&store, &long, near).await.unwrap();
        let renewed = live::tokens(&store, &long).await;
        assert_eq!(renewed["access"], token);
        assert_ne!(renewed["access"], granted["access"]);
        assert_ne!(renewed["refresh"], granted["refresh"]);
        live::catalogue(&store, &long).await.unwrap();

        // Withdrawn on the side of the service: shown, and never asked again.
        live::end_at_authority(&renewed).await;
        let ended = live::access_at(&store, &long, near + 7_200_000).await;
        assert_eq!(ended.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
        let state = desktop.call("connections.read", json!({})).await.unwrap();
        assert_eq!(state["connections"][0]["state"], "reauth_required");
        let again = authorize(desktop, &long, 2, false).await.unwrap();
        assert_eq!(again["generation"], 3);
        live::catalogue(&store, &long).await.unwrap();

        // A run checks its access before each action. A token of five minutes, the
        // default of some authorities, must not be replaced each time.
        authorize(desktop, &short, 0, false).await.unwrap();
        let before = live::requests("token refresh_token");
        let source = json!({ "owner": { "projectId": "project", "planId": "source", "branch": "main" },
            "revision": "1", "sourceSha256": "test" });
        let source: EngineSourceRevision = serde_json::from_value(source).unwrap();
        let used = McpUse {
            server: short.clone(),
            tools: ["read-notes".to_owned()].into(),
        };
        let run = RunMcp::open(store.clone(), source, vec![used])
            .await
            .unwrap();
        for _ in 0..5 {
            assert_eq!(run.current().await.unwrap().len(), 1);
        }
        assert_eq!(live::requests("token refresh_token") - before, 0);
        stop.send(true).unwrap();
    };
    let (done, ()) = tokio::join!(running, calls);
    done.unwrap();
}
