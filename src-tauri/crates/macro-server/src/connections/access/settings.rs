//! Host-approved declarations of one space. The keys stay in the vault.
use super::{check, Kind, PersonalModels, PersonalProvider, ProviderError, SpaceError, SpaceStore};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, PoisonError};

const KEY: &str = "macro-server:personal-models:v1";

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersonalSettings {
    generation: i64,
    providers: Vec<PersonalProvider>,
    default_model: Option<String>,
}

impl PersonalSettings {
    pub fn generation(&self) -> i64 {
        self.generation
    }

    pub fn default_model(&self) -> Option<&str> {
        self.default_model.as_deref()
    }

    fn validate(&self) -> Result<(), ProviderError> {
        check(&self.providers)?;
        let valid = match &self.default_model {
            None => self.providers.is_empty(),
            Some(name) => self
                .providers
                .iter()
                .flat_map(|p| &p.declaration.models)
                .any(|model| &model.name == name),
        };
        if !valid || self.generation <= 0 {
            return Err(ProviderError::InvalidDeclaration);
        }
        Ok(())
    }

    /// Load a single snapshot at startup. Never fall back to another model
    /// when a saved setting is unreadable or a connection was revoked.
    pub async fn load(store: &SpaceStore, kind: Kind) -> Result<Self, ProviderError> {
        if kind != Kind::Owner {
            return Err(ProviderError::Forbidden);
        }
        let mut connection = store.pool().acquire().await?;
        Self::read_from(&mut connection, kind).await
    }

    /// The diagnostic uses the same validation in its read-only SQLite snapshot.
    pub async fn read_from(
        connection: &mut sqlx::SqliteConnection,
        kind: Kind,
    ) -> Result<Self, ProviderError> {
        if kind != Kind::Owner {
            return Err(ProviderError::Forbidden);
        }
        let row: Option<String> =
            sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
                .bind(KEY)
                .fetch_optional(connection)
                .await?;
        let Some(raw) = row else {
            return Ok(Self::default());
        };
        let settings: Self =
            serde_json::from_str(&raw).map_err(|_| ProviderError::InvalidDeclaration)?;
        settings.validate()?;
        Ok(settings)
    }

    /// Connections and destinations expected by the persisted declarations.
    pub fn bindings(&self) -> impl Iterator<Item = (&str, String)> {
        self.providers.iter().map(|provider| {
            let declaration = &provider.declaration;
            (
                declaration.connection_id.as_str(),
                declaration.binding_sha256(),
            )
        })
    }

    /// The caller supplies declarations qualified by the host, never a raw
    /// device payload. Only one writer can advance a given generation.
    pub async fn save(
        store: &SpaceStore,
        kind: Kind,
        expected: i64,
        providers: Vec<PersonalProvider>,
        default_model: Option<String>,
    ) -> Result<Self, ProviderError> {
        if kind != Kind::Owner {
            return Err(ProviderError::Forbidden);
        }
        let settings = Self::following(expected, providers, default_model)?;
        settings
            .replace_previous(&mut *store.pool().acquire().await?)
            .await?;
        Ok(settings)
    }

    /// Validated settings that may only replace those of the `expected` generation.
    pub(super) fn following(
        expected: i64,
        providers: Vec<PersonalProvider>,
        default_model: Option<String>,
    ) -> Result<Self, ProviderError> {
        let settings = Self {
            generation: expected
                .checked_add(1)
                .ok_or(SpaceError::GenerationConflict)?,
            providers,
            default_model,
        };
        settings.validate()?;
        Ok(settings)
    }

    pub(super) fn providers(&self) -> &[PersonalProvider] {
        &self.providers
    }

    /// Write these settings, in the transaction of the caller if it has one.
    pub(super) async fn replace_previous(
        &self,
        connection: &mut sqlx::SqliteConnection,
    ) -> Result<(), ProviderError> {
        let expected = self.generation - 1;
        let raw = serde_json::to_string(self).map_err(|_| ProviderError::InvalidDeclaration)?;
        let result = if expected == 0 {
            sqlx::query(
                "INSERT INTO app_settings(key, value_json, updated_at)
                         VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO NOTHING",
            )
            .bind(KEY)
            .bind(raw)
            .execute(connection)
            .await?
        } else {
            sqlx::query(
                "UPDATE app_settings SET value_json = ?, updated_at = CURRENT_TIMESTAMP
                         WHERE key = ? AND json_extract(value_json, '$.generation') = ?",
            )
            .bind(raw)
            .bind(KEY)
            .bind(expected)
            .execute(connection)
            .await?
        };
        if result.rows_affected() != 1 {
            return Err(SpaceError::GenerationConflict.into());
        }
        Ok(())
    }
}

impl PersonalModels {
    pub async fn restore(
        store: Arc<SpaceStore>,
        kind: Kind,
    ) -> Result<(Self, PersonalSettings), ProviderError> {
        let settings = PersonalSettings::load(&store, kind).await?;
        let models = Self::new(store, kind, settings.providers.clone())?;
        models.apply(&settings);
        Ok((models, settings))
    }

    /// Use saved settings without a restart. A deployment approved with another
    /// default is then refused until the user approves a new plan.
    pub fn apply(&self, settings: &PersonalSettings) {
        let mut declared = self
            .declared
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        declared.providers = settings.providers.clone();
        declared.default_model = settings.default_model.clone();
    }
}
