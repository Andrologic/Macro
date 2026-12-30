//! Personal models that a space can really call, from the providers declared by
//! the host and the connections of the space.
//!
//! [`ProviderCatalog::open`] keeps the providers whose connection is active, bound
//! to the declared destination and readable in the vault. Its inspector then
//! qualifies versions. [`ProviderCatalog::recheck`] repeats the comparison in the
//! transaction of a departure. The catalogue holds no secret and writes nothing.
use super::{find, ConnectionClass, ConnectionRef};
use crate::{
    connect::canonical::sha256_hex,
    deployment::{HostInspector, HostModel, ModelUse, Provider},
    error::SpaceError,
    host::Kind,
    store::SpaceStore,
    vault::{Class, SecretValue},
};
use serde_json::json;
use sqlx::{Connection as _, SqliteConnection};
use std::{collections::BTreeSet, fmt};

/// Provider that the host lets the owner use, without any secret.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderDeclaration {
    /// Connection of the space that holds the key of this provider.
    pub connection_id: String,
    pub provider_id: String,
    /// Address without credentials, query or fragment.
    pub destination: String,
    /// Whether the host found the destination on its own machine or network.
    pub local_network: bool,
    pub models: Vec<ModelDeclaration>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelDeclaration {
    /// Exact `model.name` of a version. Unique among all the providers.
    pub name: String,
    pub model_id: String,
    pub efforts: Vec<String>,
}

impl ProviderDeclaration {
    /// Binding of the connection. Create the connection with this value: a key
    /// is then never sent to another provider or destination.
    pub fn binding_sha256(&self) -> String {
        let material = json!([
            "macro-server-model-connection/1",
            self.provider_id,
            self.destination
        ]);
        sha256_hex(material.to_string().as_bytes())
    }

    pub(crate) fn connection(&self, generation: i64) -> ConnectionRef {
        ConnectionRef {
            id: self.connection_id.clone(),
            class: ConnectionClass::Model,
            binding_sha256: self.binding_sha256(),
            generation,
        }
    }

    pub(super) async fn current_key(
        &self,
        store: &SpaceStore,
    ) -> Result<(i64, SecretValue), SpaceError> {
        store
            .read_current_secret(
                &self.connection_id,
                ConnectionClass::Model,
                &self.binding_sha256(),
            )
            .await
    }
}

/// Model of an approved plan, with what its agent requests in the version.
#[derive(Debug, Clone, Copy)]
pub struct PlannedModel<'a> {
    pub name: &'a str,
    pub effort: Option<&'a str>,
    /// The plan approved a destination of the local network.
    pub local_network: bool,
    pub approved: &'a ModelUse,
}

/// Why a catalogue or a departure is refused. Messages never contain a value.
#[derive(Debug)]
pub enum ProviderError {
    /// A guest never uses the providers of the owner.
    Forbidden,
    /// The declarations are ambiguous or malformed.
    InvalidDeclaration,
    /// The provider, the destination or the model is no longer the approved one.
    PlanChanged,
    /// The connection, the database or the vault refused.
    Space(SpaceError),
}

impl ProviderError {
    /// Stable code, shared with the plans and the space contract.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Forbidden => "provider_forbidden",
            Self::InvalidDeclaration => "validation_failed",
            Self::PlanChanged => "plan_changed",
            Self::Space(error) => error.code(),
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Forbidden => "a guest cannot use a personal provider",
            Self::InvalidDeclaration => "the declared providers are invalid",
            Self::PlanChanged => "the approved model is no longer the declared one",
            Self::Space(error) => return error.fmt(f),
        })
    }
}

impl std::error::Error for ProviderError {}

impl<E: Into<SpaceError>> From<E> for ProviderError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

/// Providers that were usable when the catalogue was opened, each with the
/// generation of its connection. Open it again after any change.
#[derive(Debug)]
pub struct ProviderCatalog {
    connected: Vec<(ProviderDeclaration, i64)>,
    inspector: HostInspector,
}

impl ProviderCatalog {
    /// `kind` comes from the policy of the host, never from a request. A guest is
    /// refused before any connection is read.
    ///
    /// A provider without a usable connection is left out, so its models stay
    /// unavailable. A failure of the database or of the vault is an error.
    pub async fn open(
        store: &SpaceStore,
        kind: Kind,
        declared: &[ProviderDeclaration],
    ) -> Result<Self, ProviderError> {
        if kind != Kind::Owner {
            return Err(ProviderError::Forbidden);
        }
        validate(declared)?;
        let mut connected = Vec::new();
        for provider in declared {
            // Only keep the generation that was checked against the vault.
            match provider.current_key(store).await {
                Ok((generation, _)) => connected.push((provider.clone(), generation)),
                Err(SpaceError::ReauthRequired) => {}
                Err(error) => return Err(error.into()),
            }
        }
        let inspector = inspector(connected.iter().map(|(provider, _)| provider))?;
        Ok(Self {
            connected,
            inspector,
        })
    }

    /// Inspector limited to the models of the connected providers.
    pub fn inspector(&self) -> HostInspector {
        self.inspector.clone()
    }

    /// Default of the space for the agents that name no model. It stays without
    /// effect while its provider is not connected. No other model replaces it.
    pub fn with_default_model(mut self, name: Option<&str>) -> Self {
        self.inspector = self.inspector.with_default_model(name);
        self
    }

    /// Check one approved model in the transaction that records a departure.
    /// `declared` is what the host declares now, not when the catalogue opened.
    ///
    /// After the commit, give the result to [`SpaceStore::read_secret`], which
    /// refuses a revocation or a renewal that happened in the meantime. Never
    /// call it inside the transaction: a write holds the vault and waits for
    /// SQLite.
    pub async fn recheck(
        &self,
        tx: &mut SqliteConnection,
        declared: &[ProviderDeclaration],
        planned: PlannedModel<'_>,
    ) -> Result<ConnectionRef, ProviderError> {
        // Outside a transaction, nothing would tie the answer to the departure.
        if !tx.is_in_transaction() {
            return Err(SpaceError::InvalidRequest.into());
        }
        validate(declared)?;
        let (provider, model) = declared
            .iter()
            .find_map(|provider| Some((provider, provider.model(planned.name)?)))
            .filter(|(provider, model)| provider.matches(model, &planned))
            .ok_or(ProviderError::PlanChanged)?;
        let (known, generation) = self
            .connected
            .iter()
            .find(|(known, _)| known.connection_id == provider.connection_id)
            .ok_or(SpaceError::ReauthRequired)?;
        if known.binding_sha256() != provider.binding_sha256()
            || known.model(planned.name) != Some(model)
        {
            return Err(ProviderError::PlanChanged);
        }
        let connection = provider.connection(*generation);
        let current = find(tx, &connection.id)
            .await?
            .filter(|current| {
                current.active
                    && current.class == Class::Model
                    && current.binding == connection.binding_sha256
            })
            .ok_or(SpaceError::ReauthRequired)?;
        if current.generation != connection.generation {
            return Err(SpaceError::GenerationConflict.into());
        }
        Ok(connection)
    }
}

impl ProviderDeclaration {
    pub(super) fn model(&self, name: &str) -> Option<&ModelDeclaration> {
        self.models.iter().find(|model| model.name == name)
    }

    pub(super) fn matches(&self, model: &ModelDeclaration, planned: &PlannedModel<'_>) -> bool {
        let approved = planned.approved;
        approved.provider == Provider::OwnerProvider
            && approved.provider_id == self.provider_id
            && approved.destination == self.destination
            && approved.model_id == model.model_id
            // A provider that became local needs a new approval, and conversely.
            && planned.local_network == self.local_network
            && planned
                .effort
                .is_none_or(|effort| model.efforts.iter().any(|known| known == effort))
    }
}

/// Every declaration must be valid, even when its connection is not usable.
pub(super) fn validate(declared: &[ProviderDeclaration]) -> Result<(), ProviderError> {
    let (mut connections, mut providers) = (BTreeSet::new(), BTreeSet::new());
    let distinct = declared.iter().all(|provider| {
        !provider.models.is_empty()
            && connections.insert(&provider.connection_id)
            && providers.insert(&provider.provider_id)
    });
    if !distinct {
        return Err(ProviderError::InvalidDeclaration);
    }
    inspector(declared).map(drop)
}

fn inspector<'a>(
    providers: impl IntoIterator<Item = &'a ProviderDeclaration>,
) -> Result<HostInspector, ProviderError> {
    let models = providers.into_iter().flat_map(|provider| {
        provider.models.iter().map(|model| HostModel {
            name: model.name.clone(),
            provider_id: provider.provider_id.clone(),
            model_id: model.model_id.clone(),
            destination: provider.destination.clone(),
            efforts: model.efforts.clone(),
            local_network: provider.local_network,
        })
    });
    HostInspector::new(models.collect()).map_err(|_| ProviderError::InvalidDeclaration)
}

#[cfg(test)]
mod tests;
