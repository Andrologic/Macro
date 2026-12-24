//! Sealing key of this device for personal servers. The private key is created
//! here, kept in the system vault and never returned to the web view.
use super::{
    blocking, manager::Manager, PilotSecretError, PilotSecretKind, PilotSecretScope, Vault,
};
use crate::connect::sealed::{DeviceKey, Refused};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};

/// A sealed envelope is at most 262144 bytes, a clear message less.
const LIMIT: usize = 270_336;

impl From<Refused> for PilotSecretError {
    fn from(_: Refused) -> Self {
        Self::IntegrityFailed
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealInput {
    recipient_public_key: String,
    associated_data: String,
    message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedOutput {
    encapsulated_key: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenInput {
    sender_public_key: String,
    encapsulated_key: String,
    associated_data: String,
    ciphertext: String,
}

impl<B: Vault> Manager<B> {
    fn device_key(
        &self,
        scope: &PilotSecretScope,
        generation: &str,
    ) -> Result<Option<DeviceKey>, PilotSecretError> {
        if !matches!(scope.kind, PilotSecretKind::ServerDeviceKey) {
            return Err(PilotSecretError::InvalidScope);
        }
        let private = self.read(scope, generation)?;
        Ok(private.as_deref().map(DeviceKey::import).transpose()?)
    }

    /// A missing key is only created on request. Replacing it silently would
    /// hide that the server no longer recognizes this device.
    fn device_public_key(
        &self,
        scope: &PilotSecretScope,
        generation: &str,
        create: bool,
    ) -> Result<Option<String>, PilotSecretError> {
        if let Some(key) = self.device_key(scope, generation)? {
            return Ok(Some(key.public()));
        }
        if !create {
            return Ok(None);
        }
        static CREATION: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _creation = CREATION
            .lock()
            .map_err(|_| PilotSecretError::VaultUnavailable)?;
        if self.device_key(scope, generation)?.is_none() {
            self.write(scope, generation, &DeviceKey::generate())?;
        }
        Ok(self.device_key(scope, generation)?.map(|key| key.public()))
    }

    fn seal(
        &self,
        scope: &PilotSecretScope,
        generation: &str,
        input: &SealInput,
    ) -> Result<SealedOutput, PilotSecretError> {
        if input.message.len() > LIMIT || input.associated_data.len() > LIMIT {
            return Err(PilotSecretError::IntegrityFailed);
        }
        let key = self
            .device_key(scope, generation)?
            .ok_or(PilotSecretError::IntegrityFailed)?;
        let (encapsulated_key, ciphertext) = key.seal(
            &input.recipient_public_key,
            input.associated_data.as_bytes(),
            input.message.as_bytes(),
        )?;
        Ok(SealedOutput {
            encapsulated_key,
            ciphertext: STANDARD.encode(ciphertext),
        })
    }

    fn open(
        &self,
        scope: &PilotSecretScope,
        generation: &str,
        input: &OpenInput,
    ) -> Result<String, PilotSecretError> {
        if input.ciphertext.len() > LIMIT || input.associated_data.len() > LIMIT {
            return Err(PilotSecretError::IntegrityFailed);
        }
        let ciphertext = STANDARD
            .decode(&input.ciphertext)
            .map_err(|_| PilotSecretError::IntegrityFailed)?;
        let key = self
            .device_key(scope, generation)?
            .ok_or(PilotSecretError::IntegrityFailed)?;
        let message = key.open(
            &input.sender_public_key,
            &input.encapsulated_key,
            input.associated_data.as_bytes(),
            &ciphertext,
        )?;
        String::from_utf8(message).map_err(|_| PilotSecretError::IntegrityFailed)
    }
}

#[tauri::command]
pub async fn macro_server_device_key(
    scope: PilotSecretScope,
    generation: String,
    create: bool,
) -> Result<Option<String>, PilotSecretError> {
    let manager = super::manager()?;
    blocking(move || manager.device_public_key(&scope, &generation, create)).await
}

#[tauri::command]
pub async fn macro_server_seal(
    scope: PilotSecretScope,
    generation: String,
    input: SealInput,
) -> Result<SealedOutput, PilotSecretError> {
    let manager = super::manager()?;
    blocking(move || manager.seal(&scope, &generation, &input)).await
}

#[tauri::command]
pub async fn macro_server_open(
    scope: PilotSecretScope,
    generation: String,
    input: OpenInput,
) -> Result<String, PilotSecretError> {
    let manager = super::manager()?;
    blocking(move || manager.open(&scope, &generation, &input)).await
}

#[cfg(test)]
mod tests {
    use super::super::{tests::setup, VaultStatus};
    use super::*;

    fn scope(resource: &str) -> PilotSecretScope {
        PilotSecretScope {
            kind: PilotSecretKind::ServerDeviceKey,
            resource_id: resource.into(),
            ..super::super::tests::scope()
        }
    }

    #[test]
    fn device_key_is_stable_native_and_scoped() {
        let (manager, _, generation) = setup();
        let device = scope("session:device-1");
        let key = |create| manager.device_public_key(&device, &generation, create);
        assert_eq!(key(false), Ok(None));
        let public = key(true).unwrap().unwrap();
        assert_eq!(key(true), Ok(Some(public.clone())));
        assert_eq!(key(false), Ok(Some(public.clone())));
        // The generic IPC never reads or replaces it.
        assert_eq!(
            super::super::exposed(&device),
            Err(PilotSecretError::InvalidScope)
        );
        let private = manager.read(&device, &generation).unwrap().unwrap();
        assert_ne!(private, public);

        let peer = scope("session:device-2");
        let peer_public = manager
            .device_public_key(&peer, &generation, true)
            .unwrap()
            .unwrap();
        let sealed = manager
            .seal(
                &device,
                &generation,
                &SealInput {
                    recipient_public_key: peer_public,
                    associated_data: "header".into(),
                    message: "private".into(),
                },
            )
            .unwrap();
        let input = |associated_data: &str| OpenInput {
            sender_public_key: public.clone(),
            encapsulated_key: sealed.encapsulated_key.clone(),
            associated_data: associated_data.into(),
            ciphertext: sealed.ciphertext.clone(),
        };
        assert_eq!(
            manager.open(&peer, &generation, &input("header")),
            Ok("private".into())
        );
        assert_eq!(
            manager.open(&peer, &generation, &input("other")),
            Err(PilotSecretError::IntegrityFailed)
        );
        // A forged message must not lock the other Connect credentials.
        assert_eq!(
            manager
                .activate(super::super::tests::context(), Some(&generation))
                .unwrap()
                .status,
            VaultStatus::Ready
        );
    }

    #[test]
    fn another_kind_or_an_old_generation_cannot_be_used_as_a_key() {
        let (manager, _, generation) = setup();
        let session = super::super::tests::scope();
        assert_eq!(
            manager.device_public_key(&session, &generation, true),
            Err(PilotSecretError::InvalidScope)
        );
        assert_eq!(
            manager.device_public_key(&scope("session:device-1"), "0", true),
            Err(PilotSecretError::ContextChanged)
        );
    }
}
