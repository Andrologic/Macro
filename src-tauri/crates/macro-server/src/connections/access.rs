//! [`ModelAccess`] of a personal space: the providers declared by the host, their
//! keys in the vault of the space and the configuration given to Argentic.
//!
//! **No model can be called yet.** The pinned Argentic only reads a key from a
//! variable of the process, which this server never sets. [`PersonalModels`]
//! therefore checks everything, then refuses the adapter. The missing interface
//! is described in `docs/macro-server/providers.md`.
use super::{
    find,
    providers::{validate, PlannedModel, ProviderDeclaration, ProviderError},
};
use crate::{
    deployment::{ApprovedModel, ModelAccess},
    error::SpaceError,
    host::Kind,
    store::SpaceStore,
    vault::SecretValue,
};
use argentic_runtime::{
    harness::{ArgenticAdapter030, HarnessAdapter030},
    persistence::{dto::EngineFailure, failure, Result as EngineResult},
};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, PoisonError, RwLock},
};

/// Language spoken by a provider, among those of Argentic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protocol {
    ChatCompletions,
    AnthropicMessages,
    OpenAiResponses,
}

impl Protocol {
    fn as_str(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat-completions",
            Self::AnthropicMessages => "anthropic-messages",
            Self::OpenAiResponses => "openai-responses",
        }
    }
}

/// Provider of the owner, with what Argentic needs to call it.
///
/// Argentic sends the end of a model name to the provider. Each name is
/// therefore `<prefix>/<model_id>`, with an optional `#variant`, and a prefix
/// belongs to one provider. The destination is the base address to which
/// Argentic adds the path of the protocol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalProvider {
    pub declaration: ProviderDeclaration,
    pub protocol: Protocol,
}

/// Providers of the owner in one space. Holds no key.
pub struct PersonalModels {
    store: Arc<SpaceStore>,
    providers: RwLock<Vec<PersonalProvider>>,
}

impl PersonalModels {
    /// `kind` comes from the policy of the host, never from a request.
    pub fn new(
        store: Arc<SpaceStore>,
        kind: Kind,
        providers: Vec<PersonalProvider>,
    ) -> Result<Self, ProviderError> {
        if kind != Kind::Owner {
            return Err(ProviderError::Forbidden);
        }
        check(&providers)?;
        Ok(Self {
            store,
            providers: RwLock::new(providers),
        })
    }

    /// Replace what the host declares. A refusal keeps the previous declarations.
    /// A departure being prepared compares them again at its admission.
    pub fn declare(&self, providers: Vec<PersonalProvider>) -> Result<(), ProviderError> {
        check(&providers)?;
        *self
            .providers
            .write()
            .unwrap_or_else(PoisonError::into_inner) = providers;
        Ok(())
    }

    /// Read the key of an approved model, to send only to its destination.
    ///
    /// The provider, the destination and the model must still be the declared
    /// ones, and the connection must be active and bound to that destination. A
    /// renewed key is accepted. Read it for each session and do not keep it.
    pub async fn key(&self, approved: &ApprovedModel) -> Result<SecretValue, ProviderError> {
        let provider = provider_of(&self.current(), approved)?.declaration.clone();
        let generation = find(
            &mut *self.store.pool().acquire().await?,
            &provider.connection_id,
        )
        .await?
        .ok_or(SpaceError::ReauthRequired)?
        .generation;
        // Checks the state, the class, the binding and the generation.
        Ok(self
            .store
            .read_secret(&provider.connection(generation))
            .await?)
    }

    fn current(&self) -> Vec<PersonalProvider> {
        self.providers
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

impl ModelAccess for PersonalModels {
    fn declarations(&self) -> EngineResult<Vec<ProviderDeclaration>> {
        let current = self.current().into_iter();
        Ok(current.map(|provider| provider.declaration).collect())
    }

    /// Always refused for now, with `capability_unavailable` once every other
    /// check passed. Without its key, an adapter would send the content of the
    /// run in requests that the provider can only reject.
    fn adapter(&self, approved: &[ApprovedModel]) -> EngineResult<Arc<ArgenticAdapter030>> {
        let configuration = approved_configuration(&self.current(), approved).map_err(refused)?;
        let adapter = argentic(configuration)?;
        for model in approved {
            qualify(&adapter, &model.name, model.effort.as_deref())?;
        }
        Err(failure(
            "capability_unavailable",
            "modelCredential",
            "Argentic cannot receive the key of a provider from the space vault",
        ))
    }
}

fn refused(error: ProviderError) -> EngineFailure {
    failure(error.code(), "providers", &error.to_string())
}

/// Declared provider of a model, if it is still the approved one.
fn provider_of<'a>(
    providers: &'a [PersonalProvider],
    approved: &ApprovedModel,
) -> Result<&'a PersonalProvider, ProviderError> {
    let planned = PlannedModel {
        name: &approved.name,
        effort: approved.effort.as_deref(),
        approved: &approved.approved,
    };
    providers
        .iter()
        .find(|provider| {
            let declaration = &provider.declaration;
            declaration
                .model(planned.name)
                .is_some_and(|model| declaration.matches(model, &planned))
        })
        .ok_or(ProviderError::PlanChanged)
}

/// Configuration limited to the approved models, without any key.
fn approved_configuration(
    providers: &[PersonalProvider],
    approved: &[ApprovedModel],
) -> Result<Value, ProviderError> {
    let mut models = Vec::with_capacity(approved.len());
    for model in approved {
        models.push((provider_of(providers, model)?, model.name.as_str()));
    }
    configuration(models)
}

fn configuration<'a>(
    models: impl IntoIterator<Item = (&'a PersonalProvider, &'a str)>,
) -> Result<Value, ProviderError> {
    let mut entries = BTreeMap::<_, (&PersonalProvider, BTreeSet<_>)>::new();
    for (provider, name) in models {
        let (prefix, model) = name
            .split_once('/')
            .ok_or(ProviderError::InvalidDeclaration)?;
        let (known, names) = entries
            .entry(prefix)
            .or_insert_with(|| (provider, BTreeSet::new()));
        if known.declaration.provider_id != provider.declaration.provider_id {
            return Err(ProviderError::InvalidDeclaration);
        }
        names.insert(model);
    }
    let entries: Map<_, _> = entries
        .into_iter()
        .map(|(prefix, (provider, models))| {
            let entry = json!({
                "protocol": provider.protocol.as_str(),
                "baseUrl": provider.declaration.destination,
                "models": models,
            });
            (prefix.to_owned(), entry)
        })
        .collect();
    Ok(json!({ "providers": entries }))
}

fn argentic(configuration: Value) -> EngineResult<ArgenticAdapter030> {
    ArgenticAdapter030::new(serde_json::from_value(configuration)?)
}

fn qualify(adapter: &ArgenticAdapter030, name: &str, effort: Option<&str>) -> EngineResult<()> {
    let mut agent = json!({ "permissions": "read-only", "model": { "name": name } });
    if let Some(effort) = effort {
        agent["model"]["effort"] = json!(effort);
    }
    adapter.qualify_agent(&agent, "/agents")
}

/// Refuse a declaration that Argentic could not call exactly as it is approved.
fn check(providers: &[PersonalProvider]) -> Result<(), ProviderError> {
    let declared: Vec<_> = providers
        .iter()
        .map(|provider| provider.declaration.clone())
        .collect();
    validate(&declared)?;
    if providers.is_empty() {
        return Ok(());
    }
    let mut names = Vec::new();
    for provider in providers {
        for model in &provider.declaration.models {
            let sent = model
                .name
                .split_once('/')
                .map(|(_, tail)| tail.split_once('#').map_or(tail, |(model, _)| model));
            if sent != Some(model.model_id.as_str()) {
                return Err(ProviderError::InvalidDeclaration);
            }
            names.push((provider, model.name.as_str()));
        }
    }
    let invalid = |_| ProviderError::InvalidDeclaration;
    let adapter = argentic(configuration(names)?).map_err(invalid)?;
    for model in declared.iter().flat_map(|provider| &provider.models) {
        for effort in &model.efforts {
            qualify(&adapter, &model.name, Some(effort)).map_err(invalid)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
