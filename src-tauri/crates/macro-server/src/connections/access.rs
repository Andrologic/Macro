//! [`ModelAccess`] of a personal space: the providers declared by the host, their
//! keys in the vault of the space and the configuration given to Argentic.
//! Each adapter receives only the approved models. Credentials are resolved
//! again against live declarations when Argentic opens or restores a session.
use super::{
    find,
    mcp::{resolve_with, system_names, Names},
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
    harness::{ArgenticAdapter030, HarnessAdapter030, ProviderCredentials030},
    persistence::{dto::EngineFailure, failure, Result as EngineResult},
};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, PoisonError, RwLock},
    time::Duration,
};

/// Longest resolution of a name before a session is refused.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(10);

/// Language spoken by a provider, among those of Argentic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Protocol {
    ChatCompletions,
    AnthropicMessages,
    #[serde(rename = "openai-responses")]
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
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersonalProvider {
    pub declaration: ProviderDeclaration,
    pub protocol: Protocol,
}

/// Providers of the owner in one space. Holds no key.
#[derive(Clone)]
pub struct PersonalModels {
    store: Arc<SpaceStore>,
    declared: Arc<RwLock<Declared>>,
}

/// What the host declares now. Both change together with [`PersonalModels::apply`].
struct Declared {
    providers: Vec<PersonalProvider>,
    default_model: Option<String>,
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
            declared: Arc::new(RwLock::new(Declared {
                providers,
                default_model: None,
            })),
        })
    }

    /// Replace the providers that the host declares, not the default model. A
    /// refusal keeps the previous declarations.
    /// A departure being prepared compares them again at its admission.
    pub fn declare(&self, providers: Vec<PersonalProvider>) -> Result<(), ProviderError> {
        check(&providers)?;
        self.declared
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .providers = providers;
        Ok(())
    }

    /// Read the key of an approved model, to send only to its destination.
    ///
    /// The provider, the destination and the model must still be the declared
    /// ones, and the connection must be active and bound to that destination. A
    /// renewed key is accepted. Read it for each session and do not keep it.
    pub async fn key(&self, approved: &ApprovedModel) -> Result<SecretValue, ProviderError> {
        let provider = provider_of(&self.current(), approved)?.clone();
        self.bound_key(approved, &provider).await
    }

    async fn bound_key(
        &self,
        approved: &ApprovedModel,
        expected: &PersonalProvider,
    ) -> Result<SecretValue, ProviderError> {
        let provider = &expected.declaration;
        let generation = find(
            &mut *self.store.pool().acquire().await?,
            &provider.connection_id,
        )
        .await?
        .ok_or(SpaceError::ReauthRequired)?
        .generation;
        // Checks the state, the class, the binding and the generation.
        let key = self
            .store
            .read_secret(&provider.connection(generation))
            .await?;
        if provider_of(&self.current(), approved)? != expected {
            return Err(ProviderError::PlanChanged);
        }
        Ok(key)
    }

    /// One consistent snapshot for the next publication, without any API keys.
    pub(crate) fn publication_settings(&self) -> (Vec<ProviderDeclaration>, Option<String>) {
        let current = self.declared.read().unwrap_or_else(PoisonError::into_inner);
        let providers = current
            .providers
            .iter()
            .map(|p| p.declaration.clone())
            .collect();
        (providers, current.default_model.clone())
    }

    fn current(&self) -> Vec<PersonalProvider> {
        self.declared
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .providers
            .clone()
    }
}

impl ModelAccess for PersonalModels {
    fn declarations(&self) -> EngineResult<Vec<ProviderDeclaration>> {
        let current = self.current().into_iter();
        Ok(current.map(|provider| provider.declaration).collect())
    }

    fn default_model(&self) -> EngineResult<Option<String>> {
        let declared = self.declared.read();
        let declared = declared.unwrap_or_else(PoisonError::into_inner);
        Ok(declared.default_model.clone())
    }

    fn adapter(&self, approved: &[ApprovedModel]) -> EngineResult<Arc<ArgenticAdapter030>> {
        let current = self.current();
        let configuration = approved_configuration(&current, approved).map_err(refused)?;
        let source = ApprovedCredentials {
            access: self.clone(),
            approved: approved.to_vec(),
            providers: current,
            names: system_names,
        };
        let adapter = ArgenticAdapter030::with_credentials(
            serde_json::from_value(configuration)?,
            Arc::new(source),
        )?;
        for model in approved {
            qualify(&adapter, &model.name, model.effort.as_deref())?;
        }
        Ok(Arc::new(adapter))
    }
}

struct ApprovedCredentials {
    access: PersonalModels,
    approved: Vec<ApprovedModel>,
    providers: Vec<PersonalProvider>,
    names: Names,
}

impl ProviderCredentials030 for ApprovedCredentials {
    fn credential<'a>(
        &'a self,
        model: &'a str,
        endpoint: &'a reqwest::Url,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Option<zeroize::Zeroizing<String>>> + Send + 'a>,
    > {
        Box::pin(async move {
            let approved = self.approved.iter().find(|entry| entry.name == model)?;
            let provider = provider_of(&self.providers, approved).ok()?;
            let mut expected = reqwest::Url::parse(&provider.declaration.destination).ok()?;
            {
                let mut path = expected.path_segments_mut().ok()?;
                path.pop_if_empty();
                match provider.protocol {
                    Protocol::ChatCompletions => path.extend(["chat", "completions"]),
                    Protocol::AnthropicMessages => path.extend(["v1", "messages"]),
                    Protocol::OpenAiResponses => path.push("responses"),
                };
            }
            if &expected != endpoint
                || provider_of(&self.access.current(), approved).ok()? != provider
            {
                return None;
            }
            // A public name that leads to the local network was never approved as
            // such. Argentic resolves it again for the request, so this does not
            // stop a name whose addresses change in between.
            if !approved.local_network {
                tokio::time::timeout(RESOLVE_TIMEOUT, resolve_with(endpoint, self.names))
                    .await
                    .ok()?
                    .ok()?;
            }
            let key = self.access.bound_key(approved, provider).await.ok()?;
            Some(zeroize::Zeroizing::new(
                std::str::from_utf8(key.expose()).ok()?.to_owned(),
            ))
        })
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
        local_network: approved.local_network,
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
    let mut configuration = configuration(models)?;
    let mut defaults = approved
        .iter()
        .filter(|model| model.host_default)
        .map(|model| &model.name);
    if let Some(name) = defaults.next() {
        if defaults.any(|other| other != name) {
            return Err(ProviderError::PlanChanged);
        }
        configuration["defaultModel"] = json!(name);
    }
    Ok(configuration)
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

mod settings;
pub mod setup;
pub use settings::PersonalSettings;

#[cfg(test)]
mod tests;
