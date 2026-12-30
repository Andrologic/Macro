//! Access of the opt-in bench `dev/macro-server/mcp-live` to its local services,
//! which `MACRO_MCP_LIVE` names. Only compiled for the tests of this crate: the
//! server itself has no way to trust another certificate or a local address.
use super::{account, read_tools, McpError, McpServer, Protocol, SecretDelivery};
use crate::store::SpaceStore;
use reqwest::{Certificate, Client};
use serde_json::Value;
use std::{fs, net::SocketAddr, path::PathBuf, process::Command};

fn folder() -> Option<PathBuf> {
    std::env::var_os("MACRO_MCP_LIVE").map(PathBuf::from)
}

fn file(name: &str) -> PathBuf {
    let folder = folder().expect("run dev/macro-server/mcp-live/run.sh");
    folder.join(name)
}

/// Address and certificate shared by the service and its login.
pub(crate) fn services() -> Option<(SocketAddr, Vec<u8>)> {
    let folder = folder()?;
    let port = fs::read_to_string(folder.join("port")).unwrap();
    let address = SocketAddr::from(([127, 0, 0, 1], port.parse().unwrap()));
    Some((address, fs::read(folder.join("authority.pem")).unwrap()))
}

/// Declaration of the service at `path`, for the account of the person.
pub(crate) fn server(path: &str) -> McpServer {
    let (address, _) = services().expect("run dev/macro-server/mcp-live/run.sh");
    McpServer {
        connection_id: format!("mcp_{path}"),
        origin: "library-alice/report".into(),
        server: "orders".into(),
        secret_name: "ORDERS_TOKEN".into(),
        delivery: SecretDelivery::Account,
        destination: format!("https://mcp.example.test:{}/{path}/mcp", address.port()),
        protocol: Protocol::Auto,
        read_tools: vec!["read-notes".into()],
    }
}

/// What the services were asked, without any token.
pub(crate) fn requests(kind: &str) -> usize {
    let log = fs::read_to_string(file("requests.log")).unwrap_or_default();
    log.lines().filter(|line| line.starts_with(kind)).count()
}

/// The person opens `page` in a browser, signs in and accepts, or refuses.
pub(crate) fn browse(page: &str, refuse: bool) {
    let script = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../dev/macro-server/mcp-live/browser.mjs"
    );
    let mut command = Command::new("node");
    command.arg(script).arg(file("authority.pem")).arg(page);
    if refuse {
        command.arg("--refuse");
    }
    let output = command.output().unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{error}");
}

/// Catalogue read with the access of the vault.
pub(crate) async fn catalogue(
    store: &SpaceStore,
    server: &McpServer,
) -> Result<Vec<String>, McpError> {
    let (address, authority) = services().unwrap();
    let builder =
        Client::builder().add_root_certificate(Certificate::from_pem(&authority).unwrap());
    let tools = read_tools(store, server, server.url().unwrap(), &[address], builder).await?;
    Ok(tools.into_iter().map(|tool| tool.name).collect())
}

/// What the vault holds for this account.
pub(crate) async fn tokens(store: &SpaceStore, server: &McpServer) -> Value {
    let (_, secret) = super::read_secret(store, server).await.unwrap();
    serde_json::from_slice(secret.expose()).unwrap()
}

/// Leave the tokens to the next step of the bench, which runs an agent.
pub(crate) fn hand_over(tokens: &Value) {
    fs::write(file("tokens.json"), tokens.to_string()).unwrap();
}

/// Token of a session that starts at `now`, with its instant of renewal.
pub(crate) async fn access_at(
    store: &SpaceStore,
    server: &McpServer,
    now: i64,
) -> Result<(String, Option<i64>), McpError> {
    let access = account::access_at(store, server, now).await?;
    let token = String::from_utf8(access.token.expose().to_vec()).unwrap();
    Ok((token, access.until_ms))
}

pub(crate) use account::end_at_authority;
