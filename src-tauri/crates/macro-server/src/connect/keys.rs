//! One sealed value for both keys so a crash cannot mix two identities.
use super::{identity::Binding, sealed::SealedSuite, session::SigningKey, Check};
use crate::{
    error::SpaceError,
    store::{ConnectSecret, SpaceStore},
};
use zeroize::Zeroizing;

const PREFIX: &[u8] = b"macro-server-1/instance-keys\0";

/// Initialize once, before registering the first offer. The encryption key
/// comes from the suite's library. A retry loads the existing pair instead.
pub async fn initialize(
    space: &SpaceStore,
    encryption: &[u8; 32],
) -> Result<SigningKey, SpaceError> {
    let unbound: bool = sqlx::query_scalar(
        "SELECT instance_id IS NULL AND hold <> 'restore' FROM server_space WHERE singleton = 1",
    )
    .fetch_one(space.pool())
    .await?;
    if !unbound {
        return Err(SpaceError::GenerationConflict);
    }
    let (signing, pkcs8) = SigningKey::generate().map_err(|_| SpaceError::VaultUnavailable)?;
    let pkcs8 = Zeroizing::new(pkcs8);
    let mut bytes = Zeroizing::new(Vec::with_capacity(PREFIX.len() + 32 + pkcs8.len()));
    bytes.extend_from_slice(PREFIX);
    bytes.extend_from_slice(encryption);
    bytes.extend_from_slice(&pkcs8);
    space.install_instance_keys(&bytes).await?;
    Ok(signing)
}

/// Recover the pair without creating keys on read failure. For a confirmed
/// instance always supply its durable binding, including after a restart.
pub async fn load<H: SealedSuite>(
    space: &SpaceStore,
    binding: Option<&Binding>,
    import: impl FnOnce(&[u8; 32]) -> Check<H>,
) -> Result<(SigningKey, H), SpaceError> {
    let matches: bool = sqlx::query_scalar(
        "SELECT instance_id IS ? AND hold <> 'restore' FROM server_space WHERE singleton = 1",
    )
    .bind(binding.map(|b| b.instance_id.as_str()))
    .fetch_one(space.pool())
    .await?;
    if !matches {
        return Err(SpaceError::ForeignDatabase);
    }
    let secret = space
        .connect_secret(ConnectSecret::InstanceKey)
        .await?
        .ok_or(SpaceError::VaultUnavailable)?;
    let (encryption, pkcs8) = secret
        .expose()
        .strip_prefix(PREFIX)
        .and_then(|bytes| bytes.split_first_chunk::<32>())
        .ok_or(SpaceError::VaultUnavailable)?;
    let signing = SigningKey::from_pkcs8(pkcs8).map_err(|_| SpaceError::VaultUnavailable)?;
    let suite = import(encryption).map_err(|_| SpaceError::VaultUnavailable)?;
    if let Some(binding) = binding {
        if space.space().context().space_id().as_str() != binding.space_id
            || signing.public_key() != binding.instance_signing_public_key
            || suite.public_key() != binding.instance_encryption_public_key
        {
            return Err(SpaceError::VaultUnavailable);
        }
    }
    Ok((signing, suite))
}
