//! Remote MCP servers of the owner, changed by a device that holds
//! `connections.manage`. The secret follows the lifecycle of its connection, and
//! the declaration is written last, with the receipt. Nothing here contacts a
//! server.
use super::{
    detached, operation, refused, Access, Author, Clock, Permission, PersonalSetup, Result,
};
use crate::{
    connections::{
        check_request, find,
        mcp::{McpError, McpServer, SecretDelivery, KEYLESS},
        receipt, record, Operation, Receipt,
    },
    connections::{WriteReason, REVOKE, WRITE},
    error::SpaceError,
    vault::{Class, MAX_VALUE},
};
use serde_json::json;
use sqlx::SqliteConnection;
use std::{fmt, sync::Arc};
use zeroize::Zeroizing;

/// Kind of the receipt of a complete addition. It is local to the space.
const ADD: &str = "connections.add";
/// Both limits keep the whole state in one answer of the contract.
const MAX_CONNECTIONS: i64 = 128;
const MAX_DECLARATIONS: i64 = 128 * 1024;

/// Secret typed by the owner. Erased when dropped, and never shown.
pub struct McpSecret(Zeroizing<Vec<u8>>);

impl McpSecret {
    /// A header value: visible ASCII characters, with spaces inside only.
    pub fn new(value: Vec<u8>) -> Result<Self> {
        let secret = Self(Zeroizing::new(value));
        let bytes = &secret.0;
        let valid = bytes.len() <= MAX_VALUE
            && bytes.iter().all(|b| b.is_ascii_graphic() || *b == b' ')
            && bytes.first().is_some_and(|b| *b != b' ')
            && bytes.last() != Some(&b' ');
        valid
            .then_some(secret)
            .ok_or_else(|| SpaceError::InvalidRequest.into())
    }
}

impl McpSecret {
    /// For a server that asks for no secret.
    pub fn keyless() -> Self {
        Self(Zeroizing::new(KEYLESS.to_vec()))
    }
}

impl fmt::Debug for McpSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("McpSecret(..)")
    }
}

/// Connect a server, or connect it again. Another origin, server, secret name,
/// destination or header needs another connection.
#[derive(Debug)]
pub struct AddMcp {
    /// 1 to 120 characters from `[A-Za-z0-9._:-]`.
    pub operation_id: String,
    /// Generation that the owner saw, zero for a new connection.
    pub generation: i64,
    pub server: McpServer,
    pub secret: McpSecret,
}

/// Ask the service for the page where the user authorizes their account.
#[derive(Debug)]
pub struct AuthorizeMcp {
    pub server: McpServer,
    /// Address of the loopback of the computer of the user.
    pub redirect_uri: String,
}

/// Page to open in the browser of the user, and the end of its validity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountPage {
    pub url: String,
    pub expires_at_ms: i64,
}

/// What a failure of the service means for the person who connects an account.
fn unauthorized(error: McpError) -> super::SetupError {
    match error {
        McpError::Space(error) => error.into(),
        McpError::Unavailable => refused("unavailable"),
        // Its page expired, was refused or was already used.
        McpError::Unauthorized => refused("unauthorized"),
        // The service does not offer what is needed, or not safely.
        _ => refused("validation_failed"),
    }
}

/// New secret of a declared server whose connection is active.
#[derive(Debug)]
pub struct RenewMcp {
    pub operation_id: String,
    pub connection_id: String,
    pub generation: i64,
    pub secret: McpSecret,
}

#[derive(Debug)]
pub struct RevokeMcp {
    pub operation_id: String,
    pub connection_id: String,
    /// An order older than the last renewal or reconnection is refused.
    pub generation: i64,
}

/// Connection of an MCP server, without its secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpState {
    pub connection_id: String,
    pub generation: i64,
    /// `active`, `reauth_required` or `revoked`.
    pub state: String,
    /// `None` after an addition that stopped before its end.
    pub server: Option<McpServer>,
}

impl<C: Clock + Send + Sync + 'static> PersonalSetup<C> {
    /// Every MCP connection of the space, read together.
    pub async fn mcp_state(&self, author: impl Into<Author>) -> Result<Vec<McpState>> {
        let author = author.into();
        let mut tx = self.store.pool().begin().await?;
        self.authorize_mcp(&mut tx, &author, Access::Storage)
            .await?;
        let rows: Vec<(String, i64, String, String, Option<String>)> = sqlx::query_as(
            "SELECT c.connection_id, c.generation, c.state, c.binding_sha256, s.value_json
             FROM server_connections c
             LEFT JOIN app_settings s ON s.key = ? || c.connection_id
             WHERE c.class = 'mcp' ORDER BY c.connection_id",
        )
        .bind(McpServer::setting(""))
        .fetch_all(&mut *tx)
        .await?;
        let mut found = Vec::with_capacity(rows.len());
        for (connection_id, generation, state, binding, raw) in rows {
            let server = raw
                .and_then(|raw| declared(&connection_id, &raw))
                .filter(|server| server.binding_sha256() == binding);
            found.push(McpState {
                connection_id,
                generation,
                state,
                server,
            });
        }
        Ok(found)
    }

    /// Store the secret, then the declaration. As for [`Self::configure`], repeat
    /// the same request after an interruption: a secret already stored is not
    /// written again, and a finished request gives its first receipt.
    pub async fn add_mcp(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: AddMcp,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move { this.add_mcp_once(&author, request).await }).await
    }

    /// Prepare the authorization of an account. It stores nothing: [`Self::add_mcp`]
    /// then takes what the browser received as its secret.
    pub async fn authorize_account(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: AuthorizeMcp,
    ) -> Result<AccountPage> {
        let (this, author) = (self.clone(), author.into());
        detached(async move {
            let mut tx = this.store.pool().begin().await?;
            this.authorize_mcp(&mut tx, &author, Access::Change).await?;
            tx.rollback().await?;
            let page = this.accounts.begin(&request.server, &request.redirect_uri);
            let page = page.await.map_err(unauthorized)?;
            Ok(AccountPage {
                url: page.url,
                expires_at_ms: page.expires_at_ms,
            })
        })
        .await
    }

    /// Replace the secret of an active connection. The receipt may record a failure
    /// of the vault.
    pub async fn renew_mcp(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: RenewMcp,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move { this.renew_mcp_once(&author, request).await }).await
    }

    /// Make the secret unusable. The declaration stays, to connect again. Like
    /// [`Self::revoke`], also accepted while the space is suspended.
    pub async fn revoke_mcp(
        self: &Arc<Self>,
        author: impl Into<Author>,
        request: RevokeMcp,
    ) -> Result<Receipt> {
        let (this, author) = (self.clone(), author.into());
        detached(async move { this.revoke_mcp_once(&author, request).await }).await
    }

    async fn add_mcp_once(&self, author: &Author, request: AddMcp) -> Result<Receipt> {
        let AddMcp {
            operation_id,
            generation,
            server,
            secret,
        } = request;
        let keyless = server.delivery == SecretDelivery::None;
        if !server.is_valid() || keyless != (secret.0.as_slice() == KEYLESS) {
            return Err(SpaceError::InvalidRequest.into());
        }
        let params = json!(["connections.add/1", server, generation]);
        let added = operation(&author.device, operation_id, &params)?;
        // A caller cannot choose this identifier, which contains a slash.
        let write = Operation {
            id: format!("{}/secret", added.id),
            ..added.clone()
        };
        let id = &server.connection_id;
        check_request(&write, id)?;
        let _changing = self.changing.lock().await;

        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.authorize_mcp(&mut tx, author, Access::Change).await?;
        if let Some(done) = receipt(&mut tx, &added, ADD, id).await? {
            return Ok(done);
        }
        let current = find(&mut tx, id).await?;
        if current.as_ref().is_some_and(|current| {
            current.class != Class::Mcp || current.binding != server.binding_sha256()
        }) {
            return Err(SpaceError::ReauthRequired.into());
        }
        // The vault first ends a write that was interrupted, then compares.
        let pending = current.as_ref().is_some_and(|it| it.pending.is_some());
        let stored = receipt(&mut tx, &write, WRITE, id).await?.is_some();
        let known = current.as_ref().map_or(0, |current| current.generation);
        if !pending && !stored && known != generation {
            return Err(SpaceError::GenerationConflict.into());
        }
        check_room(&mut tx, &server, current.is_none()).await?;
        // The vault is always taken before SQLite.
        tx.rollback().await?;

        let account = server.delivery == SecretDelivery::Account;
        let value = if account && !stored {
            // Kept in memory: after a slow exchange, repeating this request ends it.
            let finished = self.accounts.finish(&server, &secret.0).await;
            finished.map_err(unauthorized)?
        } else {
            secret.0
        };
        let written = self
            .store
            .write_secret_checked(
                &write,
                &server.connection(generation),
                WriteReason::Reconnection,
                &value,
                async |tx| self.authorize_mcp(tx, author, Access::Change).await,
            )
            .await?;
        if !written.succeeded {
            return Err(SpaceError::VaultUnavailable.into());
        }
        if account {
            self.accounts.forget(id).await;
        }

        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.authorize_mcp(&mut tx, author, Access::Change).await?;
        let current = find(&mut tx, id).await?.ok_or(SpaceError::NotFound)?;
        // Renewed or revoked since this request stored its secret.
        if !current.active || current.generation != generation + 1 {
            return Err(SpaceError::GenerationConflict.into());
        }
        server
            .store_in(&mut tx)
            .await
            .map_err(|_| SpaceError::InvalidStorage)?;
        let body = json!({ "connectionId": id, "state": "active", "generation": generation + 1 });
        record(&mut tx, &added, ADD, id, Some(&body)).await?;
        tx.commit().await?;
        Ok(Receipt {
            succeeded: true,
            body,
        })
    }

    async fn renew_mcp_once(&self, author: &Author, request: RenewMcp) -> Result<Receipt> {
        let RenewMcp {
            operation_id,
            connection_id,
            generation,
            secret,
        } = request;
        let _changing = self.changing.lock().await;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        self.authorize_mcp(&mut tx, author, Access::Change).await?;
        let raw: Option<String> =
            sqlx::query_scalar("SELECT value_json FROM app_settings WHERE key = ?")
                .bind(McpServer::setting(&connection_id))
                .fetch_optional(&mut *tx)
                .await?;
        tx.rollback().await?;
        let server = raw
            .and_then(|raw| declared(&connection_id, &raw))
            .ok_or(SpaceError::NotFound)?;
        if matches!(
            server.delivery,
            SecretDelivery::None | SecretDelivery::Account
        ) {
            return Err(SpaceError::InvalidRequest.into());
        }
        let connection = server.connection(generation);
        let params = json!([
            "connections.renew/1",
            connection.id,
            connection.binding_sha256,
            generation,
        ]);
        let operation = operation(&author.device, operation_id, &params)?;
        self.store
            .write_secret_checked(
                &operation,
                &connection,
                WriteReason::Renewal,
                &secret.0,
                async |tx| self.authorize_mcp(tx, author, Access::Change).await,
            )
            .await
    }

    async fn revoke_mcp_once(&self, author: &Author, request: RevokeMcp) -> Result<Receipt> {
        let RevokeMcp {
            operation_id,
            connection_id: id,
            generation,
        } = request;
        let params = json!(["connections.revoke/1", id, generation]);
        let operation = operation(&author.device, operation_id, &params)?;
        let _changing = self.changing.lock().await;
        self.store
            .revoke_connection_checked(&operation, &id, async |tx| {
                self.authorize_mcp(tx, author, Access::Storage).await?;
                let current = find(tx, &id)
                    .await?
                    .filter(|current| current.class == Class::Mcp)
                    .ok_or(SpaceError::NotFound)?;
                // A repetition gives its first receipt, whatever happened since.
                if receipt(tx, &operation, REVOKE, &id).await?.is_none()
                    && current.generation != generation
                {
                    return Err(SpaceError::GenerationConflict.into());
                }
                Ok(())
            })
            .await
    }

    async fn authorize_mcp(
        &self,
        tx: &mut SqliteConnection,
        author: &Author,
        access: Access,
    ) -> Result<()> {
        self.authorize_for(tx, author, access, Permission::ConnectionsManage)
            .await
    }
}

/// Stored declaration of this connection, if it can still be used.
fn declared(id: &str, raw: &str) -> Option<McpServer> {
    let server: McpServer = serde_json::from_str(raw).ok()?;
    (server.connection_id == id && server.is_valid()).then_some(server)
}

async fn check_room(tx: &mut SqliteConnection, server: &McpServer, new: bool) -> Result<()> {
    let prefix = McpServer::setting("");
    let (count, others): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_connections WHERE class = 'mcp'),
                (SELECT coalesce(sum(length(value_json)), 0) FROM app_settings
                 WHERE substr(key, 1, length(?1)) = ?1 AND key != ?2)",
    )
    .bind(&prefix)
    .bind(McpServer::setting(&server.connection_id))
    .fetch_one(tx)
    .await?;
    let added = json!(server).to_string().len() as i64;
    if (new && count >= MAX_CONNECTIONS) || others + added > MAX_DECLARATIONS {
        return Err(refused("resource_limit"));
    }
    Ok(())
}
