//! [`ProviderService`] over the [`PersonalSetup`] of a space, for the sealed
//! `providers.*` operations.
//!
//! A device describes a provider, but never decides that an address is local: this
//! module classifies it. A local provider is only declared here. Each publication
//! still needs an approval for its address. No key leaves this module, not even in
//! a refusal.
use super::{
    canonical::{integer, items, text, typed},
    identity::Binding,
    message::Message,
    operation::Operation,
    producer::{Clock, ProviderAnswer, ProviderService},
    rights::Device,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check, Code,
};
use crate::{
    connections::{
        access::{
            setup::{
                Author, Configure, ConfiguredProvider, NewKey, PersonalSetup, ProviderKey, Renew,
                SetupError, SetupState,
            },
            PersonalProvider,
        },
        destination::declared_local,
        providers::{ProviderDeclaration, ProviderError},
        Receipt,
    },
    error::SpaceError,
};
use serde_json::{json, Value};
use std::sync::Arc;

/// Providers of one personal space, for the instance recorded in its database.
pub struct SpaceProviders<C> {
    setup: Arc<PersonalSetup<C>>,
    instance: SpaceInstanceStore,
}

impl<C: Clock + Send + Sync + 'static> SpaceProviders<C> {
    /// Both values must come from the same open space. The launches must use the
    /// models of this `setup`.
    pub fn new(setup: Arc<PersonalSetup<C>>, instance: SpaceInstanceStore) -> Self {
        Self { setup, instance }
    }

    async fn answer(&self, request: &Message, author: Author) -> Check<Message> {
        let body = request.body();
        let id = &body["operation_id"];
        let result = match request.operation() {
            Operation::ProvidersRead => {
                described(&self.setup.state(author).await.map_err(refusal)?)
            }
            Operation::ProvidersConfigure => {
                let done = self.setup.configure(author, configuration(body)?).await;
                let receipt = succeeded(done)?;
                let connection = |stored: &Value| {
                    json!({
                        "connection_id": stored["connectionId"],
                        "generation": stored["generation"],
                        "active": stored["active"],
                    })
                };
                json!({
                    "operation_id": id,
                    "generation": receipt["generation"],
                    "default_model": receipt["defaultModel"],
                    "connections": items(&receipt["connections"])
                        .iter()
                        .map(connection)
                        .collect::<Vec<_>>(),
                })
            }
            Operation::ProvidersRenew => {
                let renew = Renew {
                    operation_id: text(id).to_owned(),
                    connection_id: text(&body["connection_id"]).to_owned(),
                    key: new_key(&body["expected_generation"], &body["key"])?,
                };
                let receipt = succeeded(self.setup.renew(author, renew).await)?;
                changed(body, &receipt)
            }
            Operation::ProvidersRevoke => {
                let connection = text(&body["connection_id"]).to_owned();
                let done = self.setup.revoke(author, text(id).to_owned(), connection);
                changed(body, &succeeded(done.await)?)
            }
            _ => return Err(Code("capability_unavailable")),
        };
        Message::response(request, result)
    }
}

impl<C: Clock + Send + Sync + 'static> ProviderService for SpaceProviders<C> {
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.instance.serves(origin, binding)
    }

    fn handle<'a>(
        &'a self,
        request: &'a Message,
        actor: &'a Device,
        execute_before: Option<i64>,
    ) -> ProviderAnswer<'a> {
        Box::pin(self.answer(request, Author::until(actor, execute_before)))
    }
}

fn configuration(body: &Value) -> Check<Configure> {
    let provider = |value: &Value| {
        let key = &value["key"];
        let destination = text(&value["destination"]);
        Ok(ConfiguredProvider {
            provider: PersonalProvider {
                declaration: ProviderDeclaration {
                    connection_id: text(&value["connection_id"]).to_owned(),
                    provider_id: text(&value["provider_id"]).to_owned(),
                    destination: destination.to_owned(),
                    local_network: declared_local(destination),
                    models: typed(&value["models"])?,
                },
                protocol: typed(&value["protocol"])?,
            },
            key: match key {
                Value::Null => None,
                key => Some(new_key(&key["expected_generation"], &key["value"])?),
            },
        })
    };
    Ok(Configure {
        operation_id: text(&body["operation_id"]).to_owned(),
        generation: integer(&body["expected_generation"])?,
        providers: items(&body["providers"])
            .iter()
            .map(provider)
            .collect::<Check<_>>()?,
        default_model: body["default_model"].as_str().map(str::to_owned),
    })
}

fn new_key(generation: &Value, value: &Value) -> Check<NewKey> {
    Ok(NewKey {
        generation: integer(generation)?,
        value: ProviderKey::new(text(value).as_bytes().to_vec()).map_err(refusal)?,
    })
}

fn described(state: &SetupState) -> Value {
    let provider = |provider: &PersonalProvider| {
        let declaration = &provider.declaration;
        json!({
            "connection_id": declaration.connection_id,
            "provider_id": declaration.provider_id,
            "protocol": provider.protocol,
            "destination": declaration.destination,
            "models": declaration.models,
        })
    };
    let connections = state.connections.iter().map(|connection| {
        json!({
            "connection_id": connection.connection_id,
            "generation": connection.generation,
            "state": connection.state,
        })
    });
    json!({
        "generation": state.settings.generation(),
        "default_model": state.settings.default_model(),
        "providers": state.settings.providers().iter().map(provider).collect::<Vec<_>>(),
        "connections": connections.collect::<Vec<_>>(),
    })
}

fn changed(body: &Value, receipt: &Value) -> Value {
    json!({
        "operation_id": body["operation_id"],
        "connection_id": body["connection_id"],
        "generation": receipt["generation"],
    })
}

/// A write that the vault refused stays failed under the same identifier.
fn succeeded(done: Result<Receipt, SetupError>) -> Check<Value> {
    let receipt = done.map_err(refusal)?;
    super::ensure(receipt.succeeded, "unavailable")?;
    Ok(receipt.body)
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
                // For instance a default model whose connection is revoked.
                SpaceError::ReauthRequired | SpaceError::InvalidRequest => "validation_failed",
                _ => "unavailable",
            },
        },
    })
}
