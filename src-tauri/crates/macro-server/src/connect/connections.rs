//! [`ConnectionService`] over the [`PersonalSetup`] of a space, for the sealed
//! `connections.*` operations.
//!
//! A device describes a remote MCP server, but only a public HTTPS name passes the
//! checks of the declarations. No secret leaves this module, not even in a refusal,
//! and no server is contacted.
use super::{
    canonical::{integer, text, timestamp, typed},
    identity::Binding,
    message::Message,
    operation::Operation,
    producer::{Clock, ConnectionAnswer, ConnectionService},
    rights::Device,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check, Code,
};
use crate::{
    connections::{
        access::setup::{
            AddMcp, Author, AuthorizeMcp, McpSecret, McpState, PersonalSetup, RenewMcp, RevokeMcp,
            SetupError,
        },
        mcp::{McpServer, SecretDelivery},
        providers::ProviderError,
        Receipt,
    },
    error::SpaceError,
};
use serde_json::{json, Value};
use std::sync::Arc;

/// MCP connections of one personal space, for the instance recorded in its database.
pub struct SpaceConnections<C> {
    setup: Arc<PersonalSetup<C>>,
    instance: SpaceInstanceStore,
}

impl<C: Clock + Send + Sync + 'static> SpaceConnections<C> {
    /// Both values must come from the same open space.
    pub fn new(setup: Arc<PersonalSetup<C>>, instance: SpaceInstanceStore) -> Self {
        Self { setup, instance }
    }

    async fn answer(&self, request: &Message, author: Author) -> Check<Message> {
        let body = request.body();
        let named = |field: &str| text(&body[field]).to_owned();
        let (operation_id, connection_id) = (named("operation_id"), named("connection_id"));
        let done = match request.operation() {
            Operation::ConnectionsRead => {
                let state = self.setup.mcp_state(author).await.map_err(refusal)?;
                let connections: Vec<_> = state.iter().map(described).collect();
                return Message::response(request, json!({ "connections": connections }));
            }
            Operation::ConnectionsAdd => {
                let add = AddMcp {
                    operation_id,
                    generation: integer(&body["expected_generation"])?,
                    server: declaration(connection_id, &body["declaration"])?,
                    secret: secret(&body["secret"])?,
                };
                self.setup.add_mcp(author, add).await
            }
            Operation::ConnectionsAuthorize => {
                let authorize = AuthorizeMcp {
                    server: declaration(connection_id, &body["declaration"])?,
                    redirect_uri: named("redirect_uri"),
                };
                let page = self.setup.authorize_account(author, authorize).await;
                let page = page.map_err(refusal)?;
                let result = json!({
                    "connection_id": body["connection_id"],
                    "authorization_url": page.url,
                    "expires_at": timestamp(page.expires_at_ms)?,
                });
                return Message::response(request, result);
            }
            Operation::ConnectionsRenew => {
                let renew = RenewMcp {
                    operation_id,
                    connection_id,
                    generation: integer(&body["expected_generation"])?,
                    secret: secret(&body["secret"])?,
                };
                self.setup.renew_mcp(author, renew).await
            }
            Operation::ConnectionsRevoke => {
                let revoke = RevokeMcp {
                    operation_id,
                    connection_id,
                    generation: integer(&body["expected_generation"])?,
                };
                self.setup.revoke_mcp(author, revoke).await
            }
            _ => return Err(Code("capability_unavailable")),
        };
        let receipt: Receipt = done.map_err(refusal)?;
        // A write that the vault refused stays failed under the same identifier.
        super::ensure(receipt.succeeded, "unavailable")?;
        let result = json!({
            "operation_id": body["operation_id"],
            "connection_id": body["connection_id"],
            "generation": receipt.body["generation"],
        });
        Message::response(request, result)
    }
}

impl<C: Clock + Send + Sync + 'static> ConnectionService for SpaceConnections<C> {
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.instance.serves(origin, binding)
    }

    fn handle<'a>(
        &'a self,
        request: &'a Message,
        actor: &'a Device,
        execute_before: Option<i64>,
    ) -> ConnectionAnswer<'a> {
        Box::pin(self.answer(request, Author::until(actor, execute_before)))
    }
}

fn secret(value: &Value) -> Check<McpSecret> {
    if value.is_null() {
        return Ok(McpSecret::keyless());
    }
    McpSecret::new(text(value).as_bytes().to_vec()).map_err(refusal)
}

fn declaration(connection_id: String, value: &Value) -> Check<McpServer> {
    let named = |field: &str| text(&value[field]).to_owned();
    let delivery = &value["delivery"];
    Ok(McpServer {
        connection_id,
        origin: named("origin"),
        server: named("server"),
        secret_name: named("secret_name"),
        delivery: match text(&delivery["kind"]) {
            "bearer" => SecretDelivery::Bearer,
            "none" => SecretDelivery::None,
            "account" => SecretDelivery::Account,
            _ => SecretDelivery::Header(text(&delivery["name"]).to_owned()),
        },
        destination: named("destination"),
        protocol: typed(&value["protocol"])?,
        read_tools: typed(&value["read_tools"])?,
    })
}

fn described(connection: &McpState) -> Value {
    let declaration = connection.server.as_ref().map(|server| {
        json!({
            "origin": server.origin,
            "server": server.server,
            "secret_name": server.secret_names().first(),
            "delivery": match &server.delivery {
                SecretDelivery::Bearer => json!({ "kind": "bearer" }),
                SecretDelivery::Header(name) => json!({ "kind": "header", "name": name }),
                SecretDelivery::None => json!({ "kind": "none" }),
                SecretDelivery::Account => json!({ "kind": "account" }),
            },
            "destination": server.destination,
            "protocol": server.protocol,
            "read_tools": server.read_tools,
        })
    });
    json!({
        "connection_id": connection.connection_id,
        "generation": connection.generation,
        "state": connection.state,
        "declaration": declaration,
    })
}

/// Code of the contract. The device learns no detail of the host or the vault.
fn refusal(error: SetupError) -> Code {
    Code(match error {
        SetupError::Refused(Code("rights_expired")) => "stale_rights",
        SetupError::Refused(code) => code.wire(),
        SetupError::Admission(error) => match error.code() {
            "SPACE_ADMISSION_CLOSED" | "SPACE_IDENTITY_MISMATCH" => "forbidden",
            _ => "unavailable",
        },
        SetupError::Provider(error) => match error {
            ProviderError::Forbidden => "forbidden",
            ProviderError::InvalidDeclaration => "validation_failed",
            ProviderError::PlanChanged => "plan_changed",
            ProviderError::Space(error) => match error {
                SpaceError::GenerationConflict => "stale_revision",
                SpaceError::OperationConflict => "operation_conflict",
                SpaceError::NotFound => "not_found",
                // Another declaration under this name, or a renewal once revoked.
                SpaceError::ReauthRequired | SpaceError::InvalidRequest => "validation_failed",
                _ => "unavailable",
            },
        },
    })
}
