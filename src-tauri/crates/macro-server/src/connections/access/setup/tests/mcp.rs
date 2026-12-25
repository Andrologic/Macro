//! Remote MCP servers, with the same real association, SQLite and vault. No server
//! is contacted and every secret is fictitious.
use super::*;
use crate::connections::mcp::{self, McpServer, SecretDelivery};

fn server(name: &str) -> McpServer {
    McpServer {
        connection_id: format!("mcp_{name}"),
        origin: "library-demo/report".into(),
        server: name.into(),
        secret_name: "TOKEN".into(),
        delivery: SecretDelivery::Bearer,
        destination: format!("https://{name}.example.test/mcp"),
        protocol: mcp::Protocol::Auto,
        read_tools: vec!["read".into()],
    }
}

fn secret(value: &str) -> McpSecret {
    McpSecret::new(value.into()).unwrap()
}

fn adding(id: &str, generation: i64, server: McpServer, value: &str) -> AddMcp {
    AddMcp {
        operation_id: id.into(),
        generation,
        server,
        secret: secret(value),
    }
}

impl Bench {
    async fn add(&self, request: AddMcp) -> Result<Receipt, &'static str> {
        let done = self.setup.add_mcp(&self.owner, request).await;
        done.map_err(|error| error.code())
    }

    async fn renew_mcp(&self, id: &str, generation: i64) -> Result<Receipt, &'static str> {
        let request = RenewMcp {
            operation_id: id.into(),
            connection_id: "mcp_orders".into(),
            generation,
            secret: secret(RENEWED),
        };
        let done = self.setup.renew_mcp(&self.owner, request).await;
        done.map_err(|error| error.code())
    }

    async fn revoke_mcp(
        &self,
        id: &str,
        connection: &str,
        generation: i64,
    ) -> Result<Receipt, &'static str> {
        let request = RevokeMcp {
            operation_id: id.into(),
            connection_id: connection.into(),
            generation,
        };
        let done = self.setup.revoke_mcp(&self.owner, request).await;
        done.map_err(|error| error.code())
    }

    /// Generation, state and presence of the declaration of each MCP connection.
    async fn mcp(&self) -> Vec<(i64, String, bool)> {
        let state = self.setup.mcp_state(&self.owner).await.unwrap();
        state
            .into_iter()
            .map(|it| (it.generation, it.state, it.server.is_some()))
            .collect()
    }

    async fn mcp_secret(&self, generation: i64) -> Result<String, &'static str> {
        let connection = server("orders").connection(generation);
        let read = self.store.read_secret(&connection).await;
        read.map(|it| String::from_utf8(it.expose().to_vec()).unwrap())
            .map_err(|error| error.code())
    }
}

#[tokio::test]
async fn a_server_is_added_renewed_revoked_and_connected_again() {
    let bench = Bench::new().await;
    let first = || adding("add-1", 0, server("orders"), FIRST);
    let added = bench.add(first()).await.unwrap();
    assert_eq!(bench.mcp_secret(1).await.unwrap(), FIRST);
    let renewed = bench.renew_mcp("renew-1", 1).await.unwrap();
    assert_eq!(bench.mcp_secret(2).await.unwrap(), RENEWED);
    // An older order never cancels the renewal.
    let late = bench.revoke_mcp("revoke-late", "mcp_orders", 1).await;
    assert_eq!(late, Err(CONFLICT));
    assert_eq!(bench.operations("revoke-late").await, 0);
    assert_eq!(bench.renew_mcp("renew-late", 1).await, Err(CONFLICT));
    assert_eq!(bench.mcp_secret(2).await.unwrap(), RENEWED);

    let bench = bench.restart().await;
    let revoked = bench.revoke_mcp("revoke-1", "mcp_orders", 2).await.unwrap();
    assert_eq!(revoked.body["generation"], 3);
    assert_eq!(bench.mcp_secret(3).await, Err(REAUTH));
    assert_eq!(bench.renew_mcp("renew-2", 3).await, Err(REAUTH));
    let mut again = server("orders");
    again.read_tools.push("list".into());
    let connected = adding("add-2", 3, again.clone(), SECOND);
    assert_eq!(bench.add(connected).await.unwrap().body["generation"], 4);

    // Every repetition gives its first receipt, even after later changes.
    let bench = bench.restart().await;
    assert_eq!(bench.add(first()).await.unwrap(), added);
    assert_eq!(bench.renew_mcp("renew-1", 1).await.unwrap(), renewed);
    let repeated = bench.revoke_mcp("revoke-1", "mcp_orders", 2).await;
    assert_eq!(repeated.unwrap(), revoked);
    let state = bench.setup.mcp_state(&bench.owner).await.unwrap();
    assert_eq!(state[0].server.as_ref(), Some(&again));
    assert_eq!((state[0].generation, &*state[0].state), (4, "active"));
    assert_eq!(bench.mcp_secret(4).await.unwrap(), SECOND);
    // The same identifier never serves another request.
    let reused = bench.revoke_mcp("revoke-1", "mcp_orders", 4).await;
    assert_eq!(reused, Err("OPERATION_CONFLICT"));
    let reused = bench.add(adding("add-1", 4, server("orders"), FIRST)).await;
    assert_eq!(reused, Err("OPERATION_CONFLICT"));
    assert_sealed(bench.store.space().context().root());
}

#[tokio::test]
async fn an_interrupted_addition_declares_nothing_then_goes_on() {
    let bench = Bench::new().await;
    bench
        .sql(
            "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_operations
             WHEN NEW.kind = 'connections.add'
             BEGIN SELECT RAISE(ABORT, 'synthetic_failure'); END",
        )
        .await;
    let add = || adding("add-1", 0, server("orders"), FIRST);
    assert_eq!(bench.add(add()).await, Err("SPACE_STORAGE_FAILED"));
    assert_eq!(bench.mcp().await, [(1, "active".into(), false)]);
    assert_eq!(
        bench.renew_mcp("renew-1", 1).await,
        Err("RESOURCE_NOT_FOUND")
    );
    bench.sql("DROP TRIGGER synthetic_failure").await;
    let bench = bench.restart().await;
    assert_eq!(bench.add(add()).await.unwrap().body["generation"], 1);
    assert_eq!(bench.mcp().await, [(1, "active".into(), true)]);
}

#[tokio::test]
async fn a_right_withdrawn_after_the_secret_prevents_the_declaration() {
    let bench = Bench::new().await;
    bench
        .sql(
            "CREATE TRIGGER synthetic_withdrawal AFTER UPDATE ON server_connections
             WHEN NEW.state = 'active' AND NEW.class = 'mcp'
             BEGIN UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[]', encryption_key = NULL; END",
        )
        .await;
    let refused = bench.add(adding("add-1", 0, server("orders"), FIRST)).await;
    assert_eq!(refused, Err("forbidden"));
    let declared: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app_settings WHERE key LIKE '%personal-mcp%'")
            .fetch_one(bench.store.pool())
            .await
            .unwrap();
    assert_eq!(declared, 0);
}

#[tokio::test]
async fn a_stale_or_invalid_addition_writes_nothing() {
    let bench = Bench::new().await;
    let stale = adding("a", 1, server("orders"), FIRST);
    assert_eq!(bench.add(stale).await, Err(CONFLICT));
    let changes: [fn(&mut McpServer); 6] = [
        |it| it.destination = "http://orders.example.test/mcp".into(),
        |it| it.destination = "https://127.0.0.1/mcp".into(),
        |it| it.destination = "https://nas.local/mcp".into(),
        |it| it.delivery = SecretDelivery::Header("Host".into()),
        |it| it.read_tools = vec!["read*".into()],
        |it| it.connection_id = "mcp/orders".into(),
    ];
    for change in changes {
        let mut invalid = server("orders");
        change(&mut invalid);
        let refused = bench.add(adding("b", 0, invalid, FIRST)).await;
        assert_eq!(refused, Err("INVALID_REQUEST"));
    }
    for value in ["", " a", "a ", "a\nb", "clé"] {
        assert!(McpSecret::new(value.into()).is_err(), "{value:?}");
    }
    assert!(bench.mcp().await.is_empty());

    bench
        .add(adding("c", 0, server("orders"), FIRST))
        .await
        .unwrap();
    // Another destination needs another connection, not the stored secret.
    let mut moved = server("orders");
    moved.destination = "https://other.example.test/mcp".into();
    assert_eq!(bench.add(adding("d", 1, moved, SECOND)).await, Err(REAUTH));
    assert_eq!(bench.mcp_secret(1).await.unwrap(), FIRST);

    // The whole state must stay readable in one answer.
    let mut long = server("stock");
    long.read_tools = (0..1_100).map(|i| format!("{i:0>120}")).collect();
    assert_eq!(
        bench.add(adding("e", 0, long, FIRST)).await,
        Err("resource_limit")
    );
    assert_eq!(bench.mcp().await.len(), 1);
    bench
        .sql(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 127)
             INSERT INTO server_connections (connection_id, class, binding_sha256)
             SELECT 'mcp_n' || i, 'mcp', printf('%064d', i) FROM n",
        )
        .await;
    let full = bench.add(adding("f", 0, server("stock"), FIRST)).await;
    assert_eq!(full, Err("resource_limit"));
    // A known connection can still be connected again.
    bench
        .add(adding("g", 1, server("orders"), SECOND))
        .await
        .unwrap();
}

#[tokio::test]
async fn only_an_entitled_device_of_the_owner_changes_the_servers() {
    let bench = Bench::new().await;
    bench
        .add(adding("add-1", 0, server("orders"), FIRST))
        .await
        .unwrap();
    bench
        .add(adding("add-2", 0, server("stock"), SECOND))
        .await
        .unwrap();
    let account = bench.account().to_owned();
    let next = || adding("add-3", 1, server("orders"), SECOND);

    bench.write_policy("guest", &account, None);
    assert_eq!(bench.add(next()).await, Err("provider_forbidden"));
    assert_eq!(bench.renew_mcp("r", 1).await, Err("provider_forbidden"));
    let revoked = bench.revoke_mcp("v", "mcp_orders", 1).await;
    assert_eq!(revoked, Err("provider_forbidden"));
    bench.write_policy("owner", &account, None);

    let mut other = bench.owner.clone();
    other.session_id = "session-other".into();
    let refused = bench.setup.add_mcp(&other, next()).await.unwrap_err();
    assert_eq!(refused.code(), "forbidden");
    let refused = bench.setup.mcp_state(&other).await.unwrap_err();
    assert_eq!(refused.code(), "forbidden");
    // The relay gave a limit that has passed.
    let late = Author::until(&bench.owner, Some(bench.clock.now()));
    let refused = bench.setup.add_mcp(late, next()).await.unwrap_err();
    assert_eq!(refused.code(), "unavailable");

    // Rights that are too old, or a suspension, still let the owner revoke.
    let now = bench.clock.now();
    bench.clock.0.store(now + MANDATE_MS, Ordering::Relaxed);
    assert_eq!(bench.add(next()).await, Err("rights_expired"));
    assert_eq!(bench.renew_mcp("r", 1).await, Err("rights_expired"));
    bench.revoke_mcp("v1", "mcp_orders", 1).await.unwrap();
    bench.clock.0.store(now, Ordering::Relaxed);
    bench.write_policy("owner", &account, Some("suspended"));
    assert_eq!(bench.renew_mcp("r", 2).await, Err("SPACE_ADMISSION_CLOSED"));
    bench.revoke_mcp("v2", "mcp_stock", 1).await.unwrap();
    bench.write_policy("owner", &account, None);

    // The right on the providers gives none here.
    bench
        .sql(
            "UPDATE server_devices SET generation = generation + 1,
                 permissions_json = '[\"server.read\",\"providers.manage\"]'",
        )
        .await;
    assert_eq!(bench.add(next()).await, Err("forbidden"));
    assert_eq!(bench.renew_mcp("r", 2).await, Err("forbidden"));
    let refused = bench.revoke_mcp("v3", "mcp_orders", 2).await;
    assert_eq!(refused, Err("forbidden"));
    let refused = bench.setup.mcp_state(&bench.owner).await.unwrap_err();
    assert_eq!(refused.code(), "forbidden");
    assert!(bench.setup.state(&bench.owner).await.is_ok());
}

#[tokio::test]
async fn the_key_of_a_model_is_not_reachable_as_a_server() {
    let bench = Bench::new().await;
    bench.configure(both("configure-1")).await.unwrap();
    assert!(bench.mcp().await.is_empty());
    let revoked = bench.revoke_mcp("v", "conn_first", 1).await;
    assert_eq!(revoked, Err("RESOURCE_NOT_FOUND"));
    let mut taken = server("orders");
    taken.connection_id = "conn_first".into();
    assert_eq!(bench.add(adding("a", 1, taken, SECOND)).await, Err(REAUTH));
    assert_eq!(bench.key("first").await.unwrap(), FIRST);
}

#[tokio::test]
async fn a_server_without_a_key_has_a_connection_but_nothing_to_renew() {
    let bench = Bench::new().await;
    let keyless = |id: &str, secret_name: &str, secret| AddMcp {
        operation_id: id.into(),
        generation: 0,
        server: McpServer {
            secret_name: secret_name.into(),
            delivery: SecretDelivery::None,
            ..server("orders")
        },
        secret,
    };
    // Neither a secret that would be ignored, nor a name that nothing provides.
    let refused = bench.add(keyless("operation-1", "", secret("typed"))).await;
    assert_eq!(refused.unwrap_err(), "INVALID_REQUEST");
    let refused = bench.add(keyless("operation-2", "TOKEN", McpSecret::keyless()));
    assert_eq!(refused.await.unwrap_err(), "INVALID_REQUEST");
    let mut missing = adding("operation-3", 0, server("orders"), "typed");
    missing.secret = McpSecret::keyless();
    assert_eq!(bench.add(missing).await.unwrap_err(), "INVALID_REQUEST");

    let added = bench.add(keyless("operation-4", "", McpSecret::keyless()));
    assert!(added.await.unwrap().succeeded);
    let refused = bench.renew_mcp("operation-5", 1).await;
    assert_eq!(refused.unwrap_err(), "INVALID_REQUEST");
    let revoked = bench.revoke_mcp("operation-6", "mcp_orders", 1).await;
    assert!(revoked.unwrap().succeeded);
}
