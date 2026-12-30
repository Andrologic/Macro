//! Everything a running space owns below its root.
use crate::{
    connections::{self, ConnectionClass, ConnectionRef, Operation, Receipt, WriteReason},
    database,
    error::SpaceError,
    lock::LockedSpace,
    vault::{Class, SecretValue, SpaceKey, Vault, MAX_VALUE},
};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    fmt,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tokio::sync::Mutex;

/// Secrets of the Connect instance. They have no row in SQLite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectSecret {
    InstanceKey,
    CreationId,
    ServiceSession,
}

impl ConnectSecret {
    fn id(self) -> &'static str {
        match self {
            Self::InstanceKey => "instance-key",
            Self::CreationId => "creation-id",
            Self::ServiceSession => "service-session",
        }
    }
}

/// The lock, the database and the vault of a space, held together.
pub struct SpaceStore {
    pool: SqlitePool,
    /// Held during a whole operation, so that a reader never sees the vault
    /// between two steps of a write or of a revocation.
    vault: Mutex<Vault>,
    revocations: AtomicU64,
    /// Publication cannot replace an approved plan between the command check
    /// and spawn. Always acquire before the database transaction.
    pub(crate) command_plans: Arc<tokio::sync::RwLock<()>>,
    /// Shared with every SQLite connection, so that a clone of the pool or a
    /// connection that outlives this value still holds the lock.
    space: Arc<LockedSpace>,
}

impl fmt::Debug for SpaceStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SpaceStore")
            .field("space", &self.space)
            .finish_non_exhaustive()
    }
}

impl SpaceStore {
    /// Open the vault and the database of a locked space, then finish what a
    /// previous stop interrupted. The first start creates both.
    ///
    /// The database and the vault are both checked before the first write.
    /// Consumes the unique lock. Share the resulting store, never a second
    /// independently cached vault for the same space.
    ///
    /// ```compile_fail
    /// use macro_server::{lock::LockedSpace, store::SpaceStore, vault::SpaceKey};
    /// async fn duplicate(space: std::sync::Arc<LockedSpace>, a: SpaceKey, b: SpaceKey) {
    ///     let first = SpaceStore::open(space.clone(), a).await.unwrap();
    ///     let second = SpaceStore::open(space, b).await.unwrap();
    /// }
    /// ```
    pub async fn open(space: LockedSpace, key: SpaceKey) -> Result<Self, SpaceError> {
        let space = Arc::new(space);
        let found = database::inspect(&space).await?;
        let vault = Vault::open(&space, key)?;
        // Without its database, a vault in use cannot be reconciled. Creating
        // an empty one would delete every secret.
        if found.is_empty() && !vault.is_empty()? {
            return Err(SpaceError::InvalidStorage);
        }
        let pool = database::open(&space, found).await?;
        let ready = match vault.prepare() {
            Ok(()) => connections::settle_all(&pool, &vault).await,
            Err(error) => Err(error),
        };
        if let Err(error) = ready {
            pool.close().await;
            return Err(error);
        }
        Ok(Self {
            pool,
            vault: Mutex::new(vault),
            revocations: AtomicU64::new(0),
            command_plans: Default::default(),
            space,
        })
    }

    /// Locked root of the space.
    pub fn space(&self) -> &LockedSpace {
        &self.space
    }

    /// Database shared by the engine and the server. The space stays locked while
    /// a clone of the pool or one of its connections exists.
    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Read the secret of an active connection, if nothing changed since the
    /// caller read `connection`.
    pub async fn read_secret(&self, connection: &ConnectionRef) -> Result<SecretValue, SpaceError> {
        let vault = self.vault.lock().await;
        let (_, secret) = connections::read(
            &self.pool,
            &vault,
            &connection.id,
            connection.class,
            &connection.binding_sha256,
            Some(connection.generation),
        )
        .await?;
        Ok(secret)
    }

    /// Resolve an active declaration that accepts a renewed credential. Read
    /// the generation under the same vault lock as the value, so a concurrent
    /// renewal cannot replace it between the SQLite lookup and the vault read.
    pub(crate) async fn read_current_secret(
        &self,
        id: &str,
        class: ConnectionClass,
        binding: &str,
    ) -> Result<(i64, SecretValue), SpaceError> {
        let vault = self.vault.lock().await;
        connections::read(&self.pool, &vault, id, class, binding, None).await
    }

    /// Replace the secret of a connection, or create the connection. A refusal
    /// before the first write is an error and leaves no receipt.
    pub async fn write_secret(
        &self,
        operation: &Operation,
        connection: &ConnectionRef,
        reason: WriteReason,
        value: &[u8],
    ) -> Result<Receipt, SpaceError> {
        let check = connections::unchecked;
        self.write_secret_checked(operation, connection, reason, value, check)
            .await
    }

    /// [`Self::write_secret`], if `check` accepts it in the transaction that
    /// reserves the write. `check` runs with the vault held: it only uses the
    /// given SQLite connection.
    pub(crate) async fn write_secret_checked<E: From<SpaceError>>(
        &self,
        operation: &Operation,
        connection: &ConnectionRef,
        reason: WriteReason,
        value: &[u8],
        check: impl AsyncFnOnce(&mut SqliteConnection) -> Result<(), E>,
    ) -> Result<Receipt, E> {
        let (pool, vault) = (&self.pool, self.vault.lock().await);
        connections::write(pool, &vault, operation, connection, reason, value, check).await
    }

    /// Make the current secret of a connection unusable, and any renewal that
    /// started from it.
    pub async fn revoke_connection(
        &self,
        operation: &Operation,
        connection_id: &str,
    ) -> Result<Receipt, SpaceError> {
        self.revoke_connection_checked(operation, connection_id, connections::unchecked)
            .await
    }

    /// [`Self::revoke_connection`], if `check` accepts it in the transaction that
    /// revokes, under the same rule as [`Self::write_secret_checked`].
    pub(crate) async fn revoke_connection_checked<E: From<SpaceError>>(
        &self,
        operation: &Operation,
        connection_id: &str,
        check: impl AsyncFnOnce(&mut SqliteConnection) -> Result<(), E>,
    ) -> Result<Receipt, E> {
        let vault = self.vault.lock().await;
        // First, so that no new session uses a secret while it is being revoked.
        self.revocations.fetch_add(1, Ordering::SeqCst);
        connections::revoke(&self.pool, &vault, operation, connection_id, check).await
    }

    /// Revocations requested since the space was opened. Only this process changes
    /// the connections of the space, which it locks.
    pub(crate) fn revocations(&self) -> u64 {
        self.revocations.load(Ordering::SeqCst)
    }

    /// Erase the secrets that a withdrawal of the space revoked in SQLite, and
    /// have the running tools forget the ones they read.
    pub(crate) async fn erase_revoked(&self) -> Result<(), SpaceError> {
        self.revocations.fetch_add(1, Ordering::SeqCst);
        let vault = self.vault.lock().await;
        connections::settle_all(&self.pool, &vault).await
    }

    /// First association only. Never replace keys behind a pending offer.
    pub(crate) async fn install_instance_keys(&self, bytes: &[u8]) -> Result<(), SpaceError> {
        let vault = self.vault.lock().await;
        let key = ConnectSecret::InstanceKey;
        if connect_generation(&vault, key)?.is_some() {
            return Err(SpaceError::GenerationConflict);
        }
        vault.put(Class::Connect, key.id(), 1, bytes, |_, _| true)
    }

    /// Read a secret of the Connect instance.
    pub async fn connect_secret(
        &self,
        secret: ConnectSecret,
    ) -> Result<Option<SecretValue>, SpaceError> {
        let vault = self.vault.lock().await;
        match connect_generation(&vault, secret)? {
            Some(generation) => {
                vault.make_durable(Class::Connect)?;
                vault.get(Class::Connect, secret.id(), generation)
            }
            None => Ok(None),
        }
    }

    /// Set or, with `None`, remove a secret of the Connect instance. The old
    /// value is replaced in one step.
    pub async fn set_connect_secret(
        &self,
        secret: ConnectSecret,
        value: Option<&[u8]>,
    ) -> Result<(), SpaceError> {
        let vault = self.vault.lock().await;
        let others = |id: &str, _| id != secret.id();
        let Some(value) = value else {
            return vault.retain(Class::Connect, others);
        };
        if value.is_empty() || value.len() > MAX_VALUE {
            return Err(SpaceError::InvalidRequest);
        }
        let generation = connect_generation(&vault, secret)?.unwrap_or(0) + 1;
        vault.put(Class::Connect, secret.id(), generation, value, others)
    }

    /// Close the database for every user of the pool. The lock is released with
    /// the last reference to it.
    pub async fn close(self) {
        self.pool.close().await;
    }
}

fn connect_generation(vault: &Vault, secret: ConnectSecret) -> Result<Option<i64>, SpaceError> {
    let ids = vault.ids(Class::Connect)?;
    let mut generations = ids.iter().filter(|(id, _)| id == secret.id());
    match (generations.next(), generations.next()) {
        (found, None) => Ok(found.map(|(_, generation)| *generation)),
        // A replacement never leaves two. Do not guess which one is right.
        _ => Err(SpaceError::VaultUnavailable),
    }
}
