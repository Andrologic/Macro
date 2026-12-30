//! A synthetic service and its login over real TLS, on the loopback of this process,
//! with the real vault and SQLite. Every token is fictitious.
use super::*;
use crate::{
    connect::association_store::tests::new_space,
    connections::{mcp::Protocol, ConnectionRef},
    support::Spaces,
};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection, StreamOwned};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::Arc,
};

const REDIRECT: &str = "http://127.0.0.1:49152/synthetic-callback-0001";
const SERVICE: &str = "https://mcp.example.test/v1/mcp";
const ISSUER: &str = "https://login.example.test/tenant";

/// `METHOD host/path` and body of a request.
type Received = (String, String);
type Answers = dyn Fn(&str, &str, usize) -> (u16, String, String) + Send + Sync;

struct Login {
    web: Web,
    received: Arc<Locked<Vec<Received>>>,
}

impl Login {
    /// `change` gives another answer to a request, or nothing.
    fn start(
        change: impl Fn(&str, &str) -> Option<(u16, String, String)> + Send + Sync + 'static,
    ) -> Self {
        let names = ["mcp.example.test", "login.example.test"].map(str::to_owned);
        let pair = rcgen::generate_simple_self_signed(names).unwrap();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let key = PrivatePkcs8KeyDer::from(pair.signing_key.serialize_der());
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![pair.cert.der().clone()], key.into())
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let received = Arc::new(Locked::new(Vec::new()));
        let (log, config) = (received.clone(), Arc::new(config));
        let answers: Arc<Answers> = Arc::new(move |request, body, index| {
            change(request, body).unwrap_or_else(|| usual(request, body, index))
        });
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let tls = ServerConnection::new(config.clone()).unwrap();
                let mut stream = StreamOwned::new(tls, socket.unwrap());
                let Some((request, body)) = receive(&mut stream) else {
                    continue;
                };
                let index = log.lock().unwrap().len();
                let (status, headers, content) = answers(&request, &body, index);
                log.lock().unwrap().push((request, body));
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} Synthetic\r\nContent-Type: application/json\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{content}",
                    content.len()
                );
                stream.conn.send_close_notify();
                let _ = stream.flush();
            }
        });
        let local = Some((address, pair.cert.pem().into_bytes()));
        Self {
            web: Web {
                local: Locked::new(local),
            },
            received,
        }
    }

    fn accounts(self) -> (Accounts, Arc<Locked<Vec<Received>>>) {
        let accounts = Accounts {
            pending: Mutex::default(),
            web: self.web,
        };
        (accounts, self.received)
    }
}

fn receive(stream: &mut impl Read) -> Option<Received> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut words = line.split_whitespace();
    let (method, path) = (words.next()?.to_owned(), words.next()?.to_owned());
    let (mut host, mut length) = (String::new(), 0);
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let Some((name, value)) = line.trim_end().split_once(": ") else {
            break;
        };
        match name.to_ascii_lowercase().as_str() {
            "host" => host = value.to_owned(),
            "content-length" => length = value.parse().ok()?,
            "authorization" => panic!("no exchange presents a token"),
            _ => {}
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some((
        format!("{method} {host}{path}"),
        String::from_utf8(body).ok()?,
    ))
}

const RESOURCE: &str = "GET mcp.example.test/.well-known/oauth-protected-resource/v1/mcp";
const METADATA: &str = "GET login.example.test/.well-known/oauth-authorization-server/tenant";
const TOKEN: &str = "POST login.example.test/token";

fn metadata() -> Value {
    json!({
        "issuer": ISSUER, "authorization_endpoint": "https://login.example.test/authorize?tenant=1",
        "token_endpoint": "https://login.example.test/token",
        "registration_endpoint": "https://login.example.test/register",
        "code_challenge_methods_supported": ["S256"],
    })
}

fn usual(request: &str, body: &str, index: usize) -> (u16, String, String) {
    let found = |value: Value| (200, String::new(), value.to_string());
    match request {
        "POST mcp.example.test/v1/mcp" => (
            401,
            "WWW-Authenticate: Bearer scope=\"orders:read\", resource_metadata=\"https://mcp.example.test/.well-known/oauth-protected-resource/v1/mcp\"\r\n".into(),
            String::new(),
        ),
        RESOURCE => found(json!({ "resource": SERVICE, "authorization_servers": [ISSUER],
            "scopes_supported": ["orders:read", "orders:write"] })),
        METADATA => found(metadata()),
        "POST login.example.test/register" => {
            let mut client: Value = serde_json::from_str(body).unwrap();
            client["client_id"] = "synthetic-client".into();
            (201, String::new(), client.to_string())
        }
        TOKEN => found(json!({ "token_type": "Bearer", "expires_in": 3600,
            "access_token": format!("access-{index}"), "refresh_token": format!("refresh-{index}") })),
        _ => (404, String::new(), String::new()),
    }
}

fn server() -> McpServer {
    McpServer {
        connection_id: "mcp_orders".into(),
        origin: "library-demo/report".into(),
        server: "orders".into(),
        secret_name: "ORDERS_TOKEN".into(),
        delivery: SecretDelivery::Account,
        destination: SERVICE.into(),
        protocol: Protocol::Auto,
        read_tools: vec!["read-orders".into()],
    }
}

fn field(query: &str, name: &str) -> String {
    let pairs = pairs(query.as_bytes()).unwrap();
    let mut found = pairs.into_iter().filter(|(key, _)| key == name);
    let (_, value) = found.next().unwrap_or_else(|| panic!("{name} in {query}"));
    assert!(found.next().is_none());
    value
}

async fn refused(login: Login) -> &'static str {
    let (accounts, _) = login.accounts();
    accounts
        .begin(&server(), REDIRECT)
        .await
        .unwrap_err()
        .code()
}

#[tokio::test]
async fn an_account_is_authorized_with_pkce_and_only_the_scope_asked_for() {
    let (accounts, received) = Login::start(|_, _| None).accounts();
    let page = accounts.begin(&server(), REDIRECT).await.unwrap();
    let url = Url::parse(&page.url).unwrap();
    assert!(page
        .url
        .starts_with("https://login.example.test/authorize?tenant=1&"));
    let query = url.query().unwrap();
    assert_eq!(field(query, "client_id"), "synthetic-client");
    assert_eq!(field(query, "redirect_uri"), REDIRECT);
    assert_eq!(field(query, "resource"), SERVICE);
    // The service could also give the right to write.
    assert_eq!(field(query, "scope"), "orders:read");
    assert_eq!(field(query, "code_challenge_method"), "S256");
    let state = field(query, "state");

    // Another page, another login or a repeated field, then the right answer.
    for wrong in [
        "code=one&state=other".to_owned(),
        "code=one".into(),
        format!("code=one&state={state}&state={state}"),
        format!("code=one&state={state}&iss=https%3A%2F%2Fother.example.test"),
    ] {
        let error = accounts.finish(&server(), wrong.as_bytes()).await;
        assert_eq!(error.unwrap_err().code(), "CONNECTION_REAUTH_REQUIRED");
    }
    let answer = format!("code=one&state={state}&iss=https%3A%2F%2Flogin.example.test%2Ftenant");
    let sealed = accounts.finish(&server(), answer.as_bytes()).await.unwrap();
    // A command repeated after a lost answer does not use the code again.
    let again = accounts.finish(&server(), answer.as_bytes()).await.unwrap();
    assert_eq!(sealed, again);
    let tokens: Value = serde_json::from_slice(&sealed).unwrap();
    assert!(tokens["access"].as_str().unwrap().starts_with("access-"));

    let received = received.lock().unwrap();
    let exchanges: Vec<_> = received.iter().filter(|(to, _)| to == TOKEN).collect();
    assert_eq!(exchanges.len(), 1);
    let form = &exchanges[0].1;
    assert_eq!(field(form, "code"), "one");
    let verifier = field(form, "code_verifier");
    let challenge = encode_key(digest(&SHA256, verifier.as_bytes()).as_ref());
    assert_eq!(field(query, "code_challenge"), challenge);
    assert!(!page.url.contains(&verifier));
    // The page only holds public values.
    let registered = received.iter().find(|(to, _)| to.contains("/register"));
    let registered: Value = serde_json::from_str(&registered.unwrap().1).unwrap();
    assert_eq!(registered["redirect_uris"], json!([REDIRECT]));
    assert_eq!(registered["application_type"], "native");
}

/// Some authorities, such as `oidc-provider`, only renew an access asked for with
/// `offline_access` and an explicit consent.
#[tokio::test]
async fn a_renewable_access_is_asked_for_when_the_authority_offers_it() {
    let page = async |offered: Value, asked: &'static str| {
        let login = Login::start(move |request, _| match request {
            METADATA => {
                let mut described = metadata();
                described["scopes_supported"] = offered.clone();
                Some((200, String::new(), described.to_string()))
            }
            "POST mcp.example.test/v1/mcp" => {
                let headers = format!("WWW-Authenticate: Bearer{asked}\r\n");
                Some((401, headers, String::new()))
            }
            _ => None,
        });
        let (accounts, _) = login.accounts();
        let page = accounts.begin(&server(), REDIRECT).await.unwrap();
        let url = Url::parse(&page.url).unwrap();
        let found = |name| {
            let pair = url.query_pairs().find(|(key, _)| key == name);
            pair.map(|(_, value)| value.into_owned())
        };
        (found("scope"), found("prompt"))
    };
    let offline = || json!(["openid", "offline_access"]);
    let consent = Some("consent".to_owned());
    for (offered, asked, scope, prompt) in [
        (
            offline(),
            " scope=\"orders:read\"",
            Some("orders:read offline_access"),
            consent.clone(),
        ),
        (
            offline(),
            " scope=\"offline_access orders:read\"",
            Some("offline_access orders:read"),
            consent,
        ),
        (
            json!(["openid"]),
            " scope=\"orders:read\"",
            Some("orders:read"),
            None,
        ),
        // The default rights of the service stay the ones it chose.
        (offline(), "", None, None),
        (offline(), " scope=\"   \"", None, None),
    ] {
        let shown = page(offered, asked).await;
        assert_eq!(shown, (scope.map(str::to_owned), prompt), "{asked}");
    }
}

#[tokio::test]
async fn a_refusal_of_the_person_or_another_declaration_needs_a_new_page() {
    let (accounts, received) = Login::start(|_, _| None).accounts();
    let page = accounts.begin(&server(), REDIRECT).await.unwrap();
    let state = field(Url::parse(&page.url).unwrap().query().unwrap(), "state");
    let mut moved = server();
    moved.destination = "https://other.example.test/mcp".into();
    let answer = format!("code=one&state={state}");
    assert!(accounts.finish(&moved, answer.as_bytes()).await.is_err());
    let denied = format!("error=access_denied&state={state}");
    assert!(accounts.finish(&server(), denied.as_bytes()).await.is_err());
    assert!(accounts.finish(&server(), answer.as_bytes()).await.is_err());
    assert!(!received.lock().unwrap().iter().any(|(to, _)| to == TOKEN));
}

#[tokio::test]
async fn a_service_that_cannot_prove_its_login_is_refused() {
    let answer = |to: &'static str, value: Value| {
        Login::start(move |request, _| {
            (request == to).then(|| (200, String::new(), value.to_string()))
        })
    };
    let resource = |resource: &str, issuer: &str| {
        answer(
            RESOURCE,
            json!({ "resource": resource, "authorization_servers": [issuer] }),
        )
    };
    let described = |name: &str, value: Value| {
        let mut changed = metadata();
        changed[name] = value;
        answer(METADATA, changed)
    };
    for (login, code) in [
        // It answers anyone: there is no account to authorize.
        (
            answer("POST mcp.example.test/v1/mcp", json!({})),
            "mcp_protocol_unsupported",
        ),
        (
            resource("https://other.example.test/", ISSUER),
            "mcp_response_invalid",
        ),
        (
            resource("https://mcp.example.test/v1/mc", ISSUER),
            "mcp_response_invalid",
        ),
        // Neither the local network nor clear text.
        (
            resource(SERVICE, "https://192.168.1.10/"),
            "mcp_response_invalid",
        ),
        (
            resource(SERVICE, "http://login.example.test/"),
            "mcp_response_invalid",
        ),
        (
            described("issuer", json!("https://other.example.test")),
            "mcp_response_invalid",
        ),
        (
            described("token_endpoint", json!("https://localhost/token")),
            "mcp_response_invalid",
        ),
        (
            described(
                "authorization_endpoint",
                json!("http://login.example.test/"),
            ),
            "mcp_response_invalid",
        ),
        (
            described("code_challenge_methods_supported", json!(["plain"])),
            "mcp_protocol_unsupported",
        ),
        (
            described("registration_endpoint", Value::Null),
            "mcp_protocol_unsupported",
        ),
        (
            described(
                "token_endpoint_auth_methods_supported",
                json!(["client_secret_basic"]),
            ),
            "mcp_protocol_unsupported",
        ),
    ] {
        assert_eq!(refused(login).await, code);
    }
    let redirected = Login::start(|request, _| {
        (request == METADATA).then(|| {
            let headers = "Location: https://other.example.test/\r\n";
            (302, headers.into(), String::new())
        })
    });
    assert_eq!(refused(redirected).await, "mcp_destination_forbidden");
    let elsewhere = Login::start(|request, _| {
        request.starts_with("POST mcp").then(|| {
            let headers =
                "WWW-Authenticate: Bearer resource_metadata=\"https://other.example.test/x\"\r\n";
            (401, headers.into(), String::new())
        })
    });
    assert_eq!(refused(elsewhere).await, "mcp_response_invalid");
}

/// Space with an account whose token ends at `expires_at_ms`.
async fn connected(expires_at_ms: Option<i64>) -> (Spaces, SpaceStore) {
    let (spaces, _, store) = new_space().await;
    let tokens = Tokens {
        access: "first-access".into(),
        refresh: Some("first-refresh".into()),
        expires_at_ms,
        early_ms: None,
        client_id: "synthetic-client".into(),
        token_endpoint: "https://login.example.test/token".into(),
        resource: SERVICE.into(),
    };
    let connection: ConnectionRef = server().connection(0);
    let operation = Operation {
        id: "operation-account".into(),
        actor: "synthetic".into(),
        params_sha256: sha256_hex(b"account"),
    };
    let sealed = tokens.sealed().unwrap();
    let written = store
        .write_secret(&operation, &connection, WriteReason::Reconnection, &sealed)
        .await;
    assert!(written.unwrap().succeeded);
    (spaces, store)
}

fn text(access: &Access) -> &str {
    std::str::from_utf8(access.token.expose()).unwrap()
}

const NOW: i64 = 1_768_028_400_000;

#[tokio::test]
async fn a_token_is_renewed_once_before_its_end_and_kept_in_the_vault() {
    let login = Login::start(|_, _| None);
    let (_spaces, store) = connected(Some(NOW + EARLY_MS + 1)).await;
    let declared = server();
    let get = |now| access_with(&store, &declared, &login.web, now);
    let first = get(NOW).await.unwrap();
    assert_eq!((first.generation, text(&first)), (1, "first-access"));
    assert!(login.received.lock().unwrap().is_empty());

    // Two runs at the same time: the service accepts each refresh token once.
    let (one, two) = tokio::join!(get(NOW + 1), get(NOW + 1));
    let (one, two) = (one.unwrap(), two.unwrap());
    assert_eq!((one.generation, text(&one)), (2, "access-0"));
    assert_eq!((two.generation, text(&two)), (2, "access-0"));
    assert_eq!(one.until_ms, Some(NOW + 1 + 3_600_000 - EARLY_MS));
    {
        let received = login.received.lock().unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(field(&received[0].1, "refresh_token"), "first-refresh");
        assert_eq!(field(&received[0].1, "resource"), SERVICE);
    }
    // The rotated token is the one used next.
    get(NOW + 3_600_000).await.unwrap();
    let received = login.received.lock().unwrap();
    assert_eq!(field(&received[1].1, "refresh_token"), "refresh-0");
}

/// Five minutes is the default of some authorities, such as Keycloak.
#[tokio::test]
async fn a_brief_token_serves_half_of_its_life_before_its_renewal() {
    let login = Login::start(|to, _| {
        (to == TOKEN).then(|| {
            let tokens = json!({ "token_type": "Bearer", "expires_in": 300,
                "access_token": "brief-access", "refresh_token": "brief-refresh" });
            (200, String::new(), tokens.to_string())
        })
    });
    let (_spaces, store) = connected(Some(NOW)).await;
    let declared = server();
    for now in [NOW, NOW + 1, NOW + 149_999] {
        let access = access_with(&store, &declared, &login.web, now).await;
        let access = access.unwrap();
        assert_eq!((access.generation, text(&access)), (2, "brief-access"));
        assert_eq!(access.until_ms, Some(NOW + 150_000));
    }
    assert_eq!(login.received.lock().unwrap().len(), 1);
    let later = access_with(&store, &declared, &login.web, NOW + 150_000).await;
    assert_eq!(later.unwrap().generation, 3);
}

#[tokio::test]
async fn a_revoked_or_ended_account_is_never_renewed_again() {
    let state = async |store: &SpaceStore| -> String {
        sqlx::query_scalar("SELECT state FROM server_connections")
            .fetch_one(store.pool())
            .await
            .unwrap()
    };
    // The user revoked it here: nothing is asked to the service.
    let login = Login::start(|_, _| None);
    let (_spaces, store) = connected(Some(NOW)).await;
    sqlx::query("UPDATE server_connections SET state = 'revoked'")
        .execute(store.pool())
        .await
        .unwrap();
    let result = access_with(&store, &server(), &login.web, NOW).await;
    assert_eq!(result.err().unwrap().code(), "CONNECTION_REAUTH_REQUIRED");
    assert!(login.received.lock().unwrap().is_empty());
    assert_eq!(state(&store).await, "revoked");

    // The service ended it: the user sees that the account must be connected again.
    let ended = Login::start(|to, _| {
        (to == TOKEN).then(|| {
            let error = json!({ "error": "invalid_grant" }).to_string();
            (400, String::new(), error)
        })
    });
    let (_spaces, store) = connected(Some(NOW)).await;
    let result = access_with(&store, &server(), &ended.web, NOW).await;
    assert_eq!(result.err().unwrap().code(), "CONNECTION_REAUTH_REQUIRED");
    assert_eq!(state(&store).await, "reauth_required");
}

#[tokio::test]
async fn an_unreachable_login_leaves_the_token_until_its_end() {
    let down = Login::start(|_, _| Some((503, String::new(), String::new())));
    let (_spaces, store) = connected(Some(NOW + 60_000)).await;
    let still = access_with(&store, &server(), &down.web, NOW)
        .await
        .unwrap();
    assert_eq!((still.generation, text(&still)), (1, "first-access"));
    let over = access_with(&store, &server(), &down.web, NOW + 60_000).await;
    assert_eq!(over.err().unwrap().code(), "mcp_unavailable");
}

/// Public metadata of real services, read like for an account but without registering
/// anything: no account, no client and no token. The answers belong to these services
/// and may change.
#[tokio::test]
#[ignore = "requires dev/macro-server/mcp-live/run.sh --public"]
async fn the_login_of_real_services_is_understood() {
    let accounts = Accounts::default();
    let read = async |destination: &str| {
        let server = McpServer {
            destination: destination.into(),
            ..server()
        };
        accounts.login(&server).await
    };
    for (destination, issuer) in [
        ("https://mcp.notion.com/mcp", "https://mcp.notion.com"),
        ("https://mcp.linear.app/mcp", "https://mcp.linear.app"),
        // A path in the issuer, and a resource without its last slash.
        ("https://mcp.stripe.com/", "https://access.stripe.com/mcp"),
    ] {
        let login = read(destination).await;
        let login = login.unwrap_or_else(|error| panic!("{destination}: {error}"));
        assert_eq!(login.issuer, issuer);
        println!("{destination}: usable, scope {:?}", login.scope);
    }
    // It only knows applications created by hand.
    let refused = read("https://api.githubcopilot.com/mcp/").await;
    assert_eq!(refused.err().unwrap().code(), "mcp_protocol_unsupported");
}
