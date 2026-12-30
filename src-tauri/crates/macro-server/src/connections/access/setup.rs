//! Setup of the personal providers by a device of the owner: declarations, keys
//! and default model, over [`PersonalSettings`] and the vault of the space.
//!
//! Nothing here is a second store. Each key follows the lifecycle of its
//! connection, and the settings are replaced last, in the transaction that checks
//! every connection and records the receipt. A stop before it leaves the previous
//! settings in force. Repeating the same request then goes on from there.
//!
//! [`crate::connect::providers`] gives the sealed operations of the contract to
//! this module. The caller authenticates the session of the device. This module reads everything else again: the policy
//! of the host, the association and the rights of that device.
use super::{
    super::{check_request, find, receipt, record, Connection, WRITE},
    PersonalModels, PersonalProvider, PersonalSettings, ProviderDeclaration, ProviderError,
};
use crate::{
    connect::{
        canonical::sha256_hex,
        operation::Permission,
        producer::Clock,
        rights::{Device, RightsState},
        store::SpaceInstanceStore,
        Code, MANDATE_MS,
    },
    connections::{mcp::Accounts, Operation, Receipt, WriteReason},
    error::SpaceError,
    host::{Account, Kind},
    policy::{AdmissionError, PolicyGate},
    store::SpaceStore,
    vault::{Class, MAX_VALUE},
};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::{fmt, future::Future, sync::Arc};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

/// Kind of the receipt of a whole configuration. It is local to the space.
const CONFIGURE: &str = "providers.configure";
/// Leaves room for the connection in the operation of each key.
const MAX_OPERATION_ID: usize = 120;

/// Why the setup is refused. Messages never contain a key or an identifier.
#[derive(Debug)]
pub enum SetupError {
    /// The policy of the host, the hold or the account of the space.
    Admission(AdmissionError),
    /// The declarations, a connection, the database or the vault.
    Provider(ProviderError),
    /// The rights of the device.
    Refused(Code),
}

impl SetupError {
    /// Stable code, from the contract of the part that refused.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Admission(error) => error.code(),
            Self::Provider(error) => error.code(),
            Self::Refused(code) => code.as_str(),
        }
    }
}

impl fmt::Display for SetupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Admission(error) => error.fmt(f),
            Self::Provider(error) => error.fmt(f),
            Self::Refused(code) => code.fmt(f),
        }
    }
}

impl std::error::Error for SetupError {}

impl From<AdmissionError> for SetupError {
    fn from(error: AdmissionError) -> Self {
        Self::Admission(error)
    }
}

impl<E: Into<ProviderError>> From<E> for SetupError {
    fn from(error: E) -> Self {
        Self::Provider(error.into())
    }
}

/// Device that acts, authenticated by the caller.
#[derive(Debug, Clone)]
pub struct Author {
    device: Device,
    /// No transaction of a change starts from this instant on.
    before: Option<i64>,
}

impl Author {
    /// `before` is the limit that the relay gave for this delivery, if any.
    pub(crate) fn until(device: &Device, before: Option<i64>) -> Self {
        Self {
            device: device.clone(),
            before,
        }
    }
}

impl From<&Device> for Author {
    fn from(device: &Device) -> Self {
        Self::until(device, None)
    }
}

type Result<T, E = SetupError> = std::result::Result<T, E>;

fn refused(code: &'static str) -> SetupError {
    SetupError::Refused(Code(code))
}

/// Key typed by the owner. Erased when dropped, and never shown.
pub struct ProviderKey(Zeroizing<Vec<u8>>);

impl ProviderKey {
    /// A key goes into a header, so it only has visible ASCII characters.
    pub fn new(value: Vec<u8>) -> Result<Self> {
        let key = Self(Zeroizing::new(value));
        let valid =
            (1..=MAX_VALUE).contains(&key.0.len()) && key.0.iter().all(u8::is_ascii_graphic);
        valid
            .then_some(key)
            .ok_or_else(|| SpaceError::InvalidRequest.into())
    }
}

impl fmt::Debug for ProviderKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ProviderKey(..)")
    }
}

/// Key to store, if the connection still has the generation that the owner saw.
#[derive(Debug)]
pub struct NewKey {
    /// Zero before the first key.
    pub generation: i64,
    pub value: ProviderKey,
}

/// Provider qualified by the host, never a raw payload from a device.
#[derive(Debug)]
pub struct ConfiguredProvider {
    pub provider: PersonalProvider,
    /// `None` keeps the connection as it is, even revoked.
    pub key: Option<NewKey>,
}

/// Complete new configuration. A provider left out is no longer declared, but its
/// key stays in the vault until [`PersonalSetup::revoke`].
#[derive(Debug)]
pub struct Configure {
    /// 1 to 120 characters from `[A-Za-z0-9._:-]`.
    pub operation_id: String,
    /// Generation of the settings that the owner saw, zero before the first ones.
    pub generation: i64,
    pub providers: Vec<ConfiguredProvider>,
    /// Exact name of a declared model. `None` only without any provider.
    pub default_model: Option<String>,
}

/// New key of a declared provider whose connection is active.
#[derive(Debug)]
pub struct Renew {
    pub operation_id: String,
    pub connection_id: String,
    pub key: NewKey,
}

/// Connection of a personal model, without its key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionState {
    pub connection_id: String,
    pub generation: i64,
    /// `active`, `reauth_required` or `revoked`.
    pub state: String,
}

/// What the owner needs before a change.
#[derive(Debug, PartialEq, Eq)]
pub struct SetupState {
    pub settings: PersonalSettings,
    /// Every model connection of the space, including those that no provider
    /// declares: a configuration that stopped, or a provider that was removed.
    pub connections: Vec<ConnectionState>,
}

#[derive(Clone, Copy, PartialEq)]
enum Access {
    /// Read, or remove an access. Stays possible in a suspended space.
    Storage,
    /// Give a new access, under the same rules as a departure.
    Change,
}

/// Setup of one personal space. Share a single value: it orders the changes and
/// keeps [`Self::models`] equal to the saved settings.
pub struct PersonalSetup<C> {
    store: Arc<SpaceStore>,
    gate: PolicyGate,
    instance: SpaceInstanceStore,
    models: PersonalModels,
    clock: C,
    changing: Mutex<()>,
    accounts: Accounts,
}

impl<C: Clock + Send + Sync + 'static> PersonalSetup<C> {
    /// Restore the saved providers of an associated space, if the host says that
    /// it belongs to the owner. `instance` is the association of this `store`.
    pub async fn open(
        store: Arc<SpaceStore>,
        instance: SpaceInstanceStore,
        clock: C,
    ) -> Result<Arc<Self>> {
        let gate = PolicyGate::new(store.space())?;
        Self::open_under(gate, store, instance, clock).await
    }

    pub(crate) async fn open_under(
        gate: PolicyGate,
        store: Arc<SpaceStore>,
        instance: SpaceInstanceStore,
        clock: C,
    ) -> Result<Arc<Self>> {
        let kind = gate.storage()?.kind();
        let (models, _) = PersonalModels::restore(store.clone(), kind).await?;
        Ok(Arc::new(Self {
            store,
            gate,
            instance,
            models,
            clock,
            changing: Mutex::new(()),
            accounts: Accounts::default(),
        }))
    }

    /// Models to give to [`crate::deployment::Launches`]. A clone follows the next
    /// configurations.
    pub fn models(&self) -> &PersonalModels {
        &self.models
    }

    /// Current settings and connections, read together.
    pub async fn state(&self, author: impl Into<Author>) -> Result<SetupState> {
        let author = author.into();
        let mut tx = self.store.pool().begin().await?;
        self.authorize(&mut tx, &author, Access::Storage).await?;
        let settings = PersonalSettings::read_from(&mut tx, Kind::Owner).await?;
        let connections: Vec<(String, i64, String)> = sqlx::query_as(
            "SELECT connection_id, generation, state FROM server_connections
             WHERE class = 'model' ORDER BY connection_id",
        )
        .fetch_all(&mut *tx)
        .await?;
        Ok(SetupState {
            settings,
            connections: connections
                .into_iter()
                .map(|(connection_id, generation, state)| ConnectionState {
                    connection_id,
                    generation,
                    state,
                })
                .collect(),
        })
    }

    /// Store the given keys, then replace the declarations and the default model.
    ///
    /// Every generation is compared before the first key is written, and again
    /// with the settings. The connection of the default model must be active.
    ///
    /// After an interruption, repeat the same request with the same keys: a key
    /// already stored is not written again. If the write of a key itself failed,
    /// that operation stays refused with `VAULT_UNAVAILABLE`. Read [`Self::state`]
    /// and use a new identifier. A repetition returns the first receipt, and does
    /// not compare the keys, whose fingerprint is never kept. A caller that stops
    /// waiting does not stop the change.
    pub async fn configure(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: Configure,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move { this.configure_once(&author, request).await }).await
    }

    /// Replace the key of an active connection. After a revocation, connect again
    /// with [`Self::configure`]. The receipt may record a failure of the vault.
    pub async fn renew(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: Renew,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move { this.renew_once(&author, request).await }).await
    }

    /// Make the key of a connection unusable, whatever its generation. The settings
    /// do not change: no other model replaces the default one.
    ///
    /// Also accepted while the space is suspended or its rights are too old,
    /// because it only removes an access.
    pub async fn revoke(
        self: &Arc<Self>,
        author: impl Into<Author>,
        operation_id: String,
        connection_id: String,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move {
            this.revoke_once(&author, operation_id, &connection_id)
                .await
        })
        .await
    }

    async fn configure_once(&self, author: &Author, request: Configure) -> Result<Receipt> {
        let plan = Plan::new(&author.device, request)?;
        let _changing = self.changing.lock().await;

        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.authorize(&mut tx, author, Access::Change).await?;
        let done = self.configured(&mut tx, &plan).await?;
        let current = PersonalSettings::read_from(&mut tx, Kind::Owner).await?;
        if let Some(done) = done {
            // The first attempt may have lost the answer of its commit.
            self.models.apply(&current);
            return Ok(done);
        }
        if current.generation() != plan.settings.generation() - 1 {
            return Err(SpaceError::GenerationConflict.into());
        }
        for (provider, key) in plan.providers() {
            plan.check_before(&mut tx, provider, key).await?;
        }
        // The vault is always taken before SQLite.
        tx.rollback().await?;

        for (provider, key) in plan.providers() {
            let Some(key) = key else { continue };
            let written = self
                .store
                .write_secret_checked(
                    &plan.key_operation(provider),
                    &provider.connection(key.generation),
                    WriteReason::Reconnection,
                    &key.value.0,
                    async |tx| self.authorize(tx, author, Access::Change).await,
                )
                .await?;
            if !written.succeeded {
                return Err(SpaceError::VaultUnavailable.into());
            }
        }

        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        // The host or another device may have withdrawn this right meanwhile.
        self.authorize(&mut tx, author, Access::Change).await?;
        let mut connected = Vec::new();
        for (provider, key) in plan.providers() {
            connected.push(plan.check_after(&mut tx, provider, key).await?);
        }
        plan.settings.replace_previous(&mut tx).await?;
        let body = json!({
            "generation": plan.settings.generation(),
            "defaultModel": plan.settings.default_model(),
            "connections": connected,
        });
        let target = self.target();
        record(&mut tx, &plan.operation, CONFIGURE, target, Some(&body)).await?;
        tx.commit().await?;
        self.models.apply(&plan.settings);
        Ok(Receipt {
            succeeded: true,
            body,
        })
    }

    async fn renew_once(&self, author: &Author, request: Renew) -> Result<Receipt> {
        let Renew {
            operation_id,
            connection_id,
            key,
        } = request;
        let _changing = self.changing.lock().await;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.authorize(&mut tx, author, Access::Change).await?;
        let settings = PersonalSettings::read_from(&mut tx, Kind::Owner).await?;
        tx.rollback().await?;
        let connection = settings
            .providers()
            .iter()
            .map(|provider| &provider.declaration)
            .find(|declaration| declaration.connection_id == connection_id)
            .ok_or(SpaceError::NotFound)?
            .connection(key.generation);
        let params = json!([
            "providers.renew/1",
            connection.id,
            connection.binding_sha256,
            connection.generation,
        ]);
        let operation = operation(&author.device, operation_id, &params)?;
        self.store
            .write_secret_checked(
                &operation,
                &connection,
                WriteReason::Renewal,
                &key.value.0,
                async |tx| self.authorize(tx, author, Access::Change).await,
            )
            .await
    }

    async fn revoke_once(
        &self,
        author: &Author,
        operation_id: String,
        connection_id: &str,
    ) -> Result<Receipt> {
        let params = json!(["providers.revoke/1", connection_id]);
        let operation = operation(&author.device, operation_id, &params)?;
        let _changing = self.changing.lock().await;
        self.store
            .revoke_connection_checked(&operation, connection_id, async |tx| {
                self.authorize(tx, author, Access::Storage).await?;
                // The connections of other services have their own rights.
                find(tx, connection_id)
                    .await?
                    .filter(|current| current.class == Class::Model)
                    .ok_or(SpaceError::NotFound)?;
                Ok(())
            })
            .await
    }

    /// Check who acts, against what the host and the space record now. Every change
    /// calls it in its own transaction, under the write lock: a right withdrawn
    /// before is always seen, and one withdrawn later follows the change.
    async fn authorize(
        &self,
        tx: &mut SqliteConnection,
        author: &Author,
        access: Access,
    ) -> Result<()> {
        self.authorize_for(tx, author, access, Permission::ProvidersManage)
            .await
    }

    /// [`Self::authorize`] for the connections that `permission` covers.
    async fn authorize_for(
        &self,
        tx: &mut SqliteConnection,
        author: &Author,
        access: Access,
        permission: Permission,
    ) -> Result<()> {
        if author
            .before
            .is_some_and(|before| self.clock.now() >= before)
        {
            return Err(refused("unavailable"));
        }
        // A guest is refused first, even in a space that is closed.
        let mut policy = self.gate.storage()?;
        if policy.kind() == Kind::Owner && access == Access::Change {
            policy = self.gate.admit(&mut *tx).await?.policy().clone();
        }
        if policy.kind() != Kind::Owner {
            return Err(ProviderError::Forbidden.into());
        }
        let (relay_origin, account_id, validated, floor): (_, _, Option<i64>, i64) =
            sqlx::query_as(
                "SELECT relay_origin, account_id, rights_validated_at_ms, clock_floor_ms
                 FROM server_space WHERE singleton = 1",
            )
            .fetch_one(&mut *tx)
            .await?;
        let bound =
            Option::zip(relay_origin, account_id).map(|(relay_origin, account_id)| Account {
                relay_origin,
                account_id,
            });
        if bound.is_none() || bound.as_ref() != policy.account() {
            return Err(AdmissionError::AccountMismatch.into());
        }
        let (device, _) = self
            .instance
            .reread(tx, &author.device)
            .await
            .map_err(|error| SetupError::Refused(error.into()))?;
        let allowed = device.is_some_and(|device| {
            device.encryption_key.is_some()
                && device.rights.state == RightsState::Granted
                && device.rights.permissions.contains(&permission)
        });
        if !allowed {
            return Err(refused("forbidden"));
        }
        // Past this delay, a withdrawal decided in Connect may not be known here.
        let now = self.clock.now().max(floor);
        let recent = validated.is_some_and(|validated| now < validated.saturating_add(MANDATE_MS));
        if access == Access::Change && !recent {
            return Err(refused("rights_expired"));
        }
        Ok(())
    }

    async fn configured(&self, tx: &mut SqliteConnection, plan: &Plan) -> Result<Option<Receipt>> {
        Ok(receipt(tx, &plan.operation, CONFIGURE, self.target()).await?)
    }

    fn target(&self) -> &str {
        self.store.space().context().space_id().as_str()
    }
}

/// Validated request of [`PersonalSetup::configure`].
struct Plan {
    operation: Operation,
    settings: PersonalSettings,
    /// In the order of the settings.
    keys: Vec<Option<NewKey>>,
}

impl Plan {
    fn new(author: &Device, request: Configure) -> Result<Self> {
        let (providers, keys): (Vec<_>, Vec<_>) = request
            .providers
            .into_iter()
            .map(|entry| (entry.provider, entry.key))
            .unzip();
        let settings =
            PersonalSettings::following(request.generation, providers, request.default_model)?;
        let generations: Vec<_> = keys
            .iter()
            .map(|key| key.as_ref().map(|key| key.generation))
            .collect();
        let params = json!(["providers.configure/1", settings, generations]);
        let plan = Self {
            operation: operation(author, request.operation_id, &params)?,
            settings,
            keys,
        };
        // A malformed identifier must not stop the request after a first key.
        for (provider, _) in plan.providers() {
            check_request(&plan.key_operation(provider), &provider.connection_id)?;
        }
        Ok(plan)
    }

    fn providers(&self) -> impl Iterator<Item = (&ProviderDeclaration, Option<&NewKey>)> {
        let providers = self.settings.providers().iter();
        providers
            .map(|provider| &provider.declaration)
            .zip(self.keys.iter().map(Option::as_ref))
    }

    /// Operation of one key. A caller cannot choose this identifier, because its
    /// own ones never contain a slash.
    fn key_operation(&self, provider: &ProviderDeclaration) -> Operation {
        Operation {
            id: format!("{}/{}", self.operation.id, provider.connection_id),
            ..self.operation.clone()
        }
    }

    fn has_default(&self, provider: &ProviderDeclaration) -> bool {
        let name = self.settings.default_model();
        name.is_some_and(|name| provider.model(name).is_some())
    }

    /// Refuse what is already known to fail, before the first key is written.
    async fn check_before(
        &self,
        tx: &mut SqliteConnection,
        provider: &ProviderDeclaration,
        key: Option<&NewKey>,
    ) -> Result<()> {
        let current = bound(tx, provider).await?;
        let Some(key) = key else {
            let current = current.ok_or(SpaceError::ReauthRequired)?;
            return self.check_default(provider, &current);
        };
        // The vault first ends a write that was interrupted, then compares.
        if current.as_ref().is_some_and(|it| it.pending.is_some()) {
            return Ok(());
        }
        let operation = self.key_operation(provider);
        let stored = receipt(tx, &operation, WRITE, &provider.connection_id).await?;
        let generation = current.map_or(0, |current| current.generation);
        if stored.is_none() && generation != key.generation {
            return Err(SpaceError::GenerationConflict.into());
        }
        Ok(())
    }

    /// Check the connection that the settings will use, in their transaction.
    async fn check_after(
        &self,
        tx: &mut SqliteConnection,
        provider: &ProviderDeclaration,
        key: Option<&NewKey>,
    ) -> Result<Value> {
        let current = bound(tx, provider)
            .await?
            .ok_or(SpaceError::ReauthRequired)?;
        // Renewed or revoked since this request stored its key.
        if key.is_some_and(|key| !current.active || current.generation != key.generation + 1) {
            return Err(SpaceError::GenerationConflict.into());
        }
        self.check_default(provider, &current)?;
        Ok(json!({
            "connectionId": provider.connection_id,
            "generation": current.generation,
            "active": current.active,
        }))
    }

    fn check_default(&self, provider: &ProviderDeclaration, current: &Connection) -> Result<()> {
        if self.has_default(provider) && !current.active {
            return Err(SpaceError::ReauthRequired.into());
        }
        Ok(())
    }
}

/// Connection of a provider. Another class or destination needs another one.
async fn bound(
    tx: &mut SqliteConnection,
    provider: &ProviderDeclaration,
) -> Result<Option<Connection>> {
    let current = find(tx, &provider.connection_id).await?;
    if current.as_ref().is_some_and(|current| {
        current.class != Class::Model || current.binding != provider.binding_sha256()
    }) {
        return Err(SpaceError::ReauthRequired.into());
    }
    Ok(current)
}

/// The fingerprint of `params` never covers a key.
fn operation(author: &Device, id: String, params: &Value) -> Result<Operation> {
    let valid = (1..=MAX_OPERATION_ID).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'));
    if !valid {
        return Err(SpaceError::InvalidRequest.into());
    }
    // The three identifiers of a device may exceed the limit of an actor.
    let actor = json!([author.account_id, author.session_id, author.device_id]);
    Ok(Operation {
        id,
        actor: format!("device:{}", sha256_hex(actor.to_string().as_bytes())),
        params_sha256: sha256_hex(params.to_string().as_bytes()),
    })
}

/// Go on without a caller that stops waiting.
async fn detached<T: Send + 'static>(
    change: impl Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    tokio::spawn(change)
        .await
        .unwrap_or_else(|_| Err(refused("unavailable")))
}

mod mcp;
pub use mcp::{AccountPage, AddMcp, AuthorizeMcp, McpSecret, McpState, RenewMcp, RevokeMcp};

#[cfg(test)]
mod tests;
