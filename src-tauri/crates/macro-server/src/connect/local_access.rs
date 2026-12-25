//! Access given back to the owner from the machine itself, when no authorized
//! device is left to send `rights.set`.
//!
//! The new device shows the same code as for another device of the owner. Whoever
//! administers the machine compares its check, then this module records the rights
//! as pending. Only Connect makes them usable: the instance publishes them with its
//! own session, and Connect still checks the account and the session of the device
//! at each request. Nothing here opens a space that is suspended, withdrawn,
//! restored or bound to another account, and a device that was revoked stays so.
use super::{
    canonical::{canonical_json, decode_key, encode_key, sha256_hex, typed, untyped},
    ensure,
    identity::{Binding, Usage},
    message::{is_label, Message},
    operation::Permission,
    rights::{reserved, Device},
    session::RelayOrigin,
    Check, Code, CONTRACT,
};
use crate::{host::Account, store::SpaceStore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DEVICE: &str = "macro-device-1:";
const SERVER: &str = "macro-access-1:";
/// Same limit as Desktop.
pub const MAX_CODE: usize = 8_192;

/// What a device says of itself. Everything is public, and nothing is proven until
/// the person compares [`DeviceCode::check`] on both screens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceCode {
    relay_origin: String,
    account_id: String,
    session_id: String,
    device_id: String,
    label: String,
    public_key: String,
}

impl DeviceCode {
    /// Read the text that Desktop shows. Spaces and line breaks do not count.
    pub fn parse(text: &str) -> Check<Self> {
        const INVALID: Code = Code("validation_failed");
        let compact: String = text.split_whitespace().collect();
        let encoded = compact
            .strip_prefix(DEVICE)
            .filter(|_| compact.len() <= MAX_CODE)
            .ok_or(INVALID)?;
        let bytes = decode_key(encoded).ok_or(INVALID)?;
        // Also refuses a repeated or unknown field.
        let code: Self = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        let origin = RelayOrigin::parse(&code.relay_origin).map_err(|_| INVALID)?;
        ensure(
            origin.as_str() == code.relay_origin
                && is_label(&code.label)
                && !code
                    .label
                    .contains(|c: char| c.is_control() || is_format(c)),
            "validation_failed",
        )?;
        code.request("instance-check", 0, &[Permission::ServerRead])
            .map_err(|_| INVALID)?;
        Ok(code)
    }

    /// Name that the device gives itself.
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Short text to compare with the screen of the device. A substituted key
    /// changes it.
    pub fn check(&self) -> String {
        key_check(&self.public_key)
    }

    /// The device uses the relay and the account of this space.
    pub fn belongs_to(&self, account: &Account) -> bool {
        self.relay_origin == account.relay_origin && self.account_id == account.account_id
    }

    /// The same change as a device would ask for, so that the contract checks the
    /// identifiers, the key and the permissions.
    fn request(&self, instance: &str, generation: i64, permissions: &[Permission]) -> Check {
        Message::new(json!({
            "contract": CONTRACT, "type": "request", "operation": "rights.set",
            "request_id": "request-local-access", "account_id": self.account_id,
            "instance_id": instance, "rights_generation": 1,
            "body": {
                "operation_id": "operation-local-access", "session_id": self.session_id,
                "device_id": self.device_id, "expected_generation": generation,
                "permissions": permissions, "device_encryption_public_key": self.public_key,
            },
        }))
        .map(drop)
    }
}

/// Characters that show nothing or change the order of a line, which a terminal
/// must not receive. Desktop removes the whole category `Cf` from a name.
fn is_format(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}'
        | '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}'
        | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'
        | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}'
        | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}'
        | '\u{e0000}'..='\u{e007f}')
}

/// `keyCheck` of Desktop.
fn key_check(key: &str) -> String {
    let digest = sha256_hex(format!("macro-desktop/key-check:{key}").as_bytes());
    [&digest[..4], &digest[4..8], &digest[8..12], &digest[12..16]].join(" ")
}

/// What happens to the devices that already have access.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Others {
    Keep,
    /// For a lost or stolen computer.
    Revoke,
}

/// Access recorded in the space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Granted {
    /// Text that the device must receive to find this server.
    pub code: String,
    /// Check of the key of this server, shown by the device with the code.
    pub check: String,
    /// Devices that lost their access.
    pub revoked: u64,
}

/// Give the device the rights that Connect gave to the first device of the owner.
/// Repeating the call changes nothing and returns the same code.
///
/// `account` comes from an open policy of the host. The space is stopped, so that
/// no producer works from older rights.
pub async fn grant_access(
    space: &SpaceStore,
    account: &Account,
    device: &DeviceCode,
    others: Others,
    label: &str,
) -> Check<Granted> {
    ensure(device.belongs_to(account), "not_found")?;
    let mut tx = space.pool().begin_with("BEGIN IMMEDIATE").await?;
    let instance: Option<String> = sqlx::query_scalar(
        "SELECT instance_id FROM server_space WHERE singleton = 1 AND hold = 'none'
         AND space_id = ? AND relay_origin = ? AND account_id = ?",
    )
    .bind(space.space().context().space_id().as_str())
    .bind(&account.relay_origin)
    .bind(&account.account_id)
    .fetch_optional(&mut *tx)
    .await?
    .flatten();
    let instance = instance.ok_or(Code("admission_closed"))?;
    let raw: String = sqlx::query_scalar(
        "SELECT receipt_json FROM server_connect_receipts WHERE instance_id = ?
         AND json_extract(receipt_json, '$.operation') = 'association.confirm'
         AND json_extract(receipt_json, '$.state') = 'applied'",
    )
    .bind(&instance)
    .fetch_one(&mut *tx)
    .await?;
    let receipt: Value = serde_json::from_str(&raw).map_err(|_| Code("unavailable"))?;
    let binding: Binding = typed(&receipt["result"]["binding"])?;
    ensure(
        binding.instance_id == instance
            && binding.account_id == account.account_id
            && binding.usage == Usage::Personal,
        "identity_mismatch",
    )?;
    let reused = [
        &binding.machine_signing_public_key,
        &binding.instance_signing_public_key,
        &binding.instance_encryption_public_key,
    ]
    .contains(&&device.public_key);
    ensure(!reused, "key_reused")?;
    // Never more than what Connect itself accepted for this owner.
    let mut permissions: Vec<Permission> = typed(&receipt["result"]["rights"]["permissions"])?;
    permissions.retain(|permission| {
        *permission != Permission::InvitationsManage && !reserved(binding.usage, *permission)
    });

    let target = Device {
        account_id: device.account_id.clone(),
        session_id: device.session_id.clone(),
        device_id: device.device_id.clone(),
    };
    let wanted = untyped(&permissions)?.to_string();
    let known: Option<(i64, String, Option<String>)> = sqlx::query_as(
        "SELECT generation, permissions_json, encryption_key FROM server_devices
         WHERE instance_id = ? AND session_id = ? AND device_id = ?",
    )
    .bind(&instance)
    .bind(&target.session_id)
    .bind(&target.device_id)
    .fetch_optional(&mut *tx)
    .await?;
    // A new session of the account can ask again. This one was refused for good.
    ensure(
        known.as_ref().is_none_or(|(_, _, key)| key.is_some()),
        "session_revoked",
    )?;
    let same = known.as_ref().is_some_and(|(_, permissions, key)| {
        *permissions == wanted && key.as_ref() == Some(&device.public_key)
    });
    if !same {
        let generation = known.map_or(0, |(generation, _, _)| generation);
        device.request(&instance, generation, &permissions)?;
        // Without its publication, the new generation is pending for Connect.
        sqlx::query(
            "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
                 permissions_json, encryption_key)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (instance_id, session_id, device_id) DO UPDATE SET
                 generation = excluded.generation,
                 permissions_json = excluded.permissions_json,
                 encryption_key = excluded.encryption_key",
        )
        .bind(&instance)
        .bind(&target.session_id)
        .bind(&target.device_id)
        .bind(generation + 1)
        .bind(&wanted)
        .bind(&device.public_key)
        .execute(&mut *tx)
        .await?;
    }
    let revoked = if others == Others::Revoke {
        sqlx::query(
            "UPDATE server_devices
             SET generation = generation + 1, permissions_json = '[]', encryption_key = NULL
             WHERE instance_id = ? AND encryption_key IS NOT NULL
               AND NOT (session_id = ? AND device_id = ?)",
        )
        .bind(&instance)
        .bind(&target.session_id)
        .bind(&target.device_id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
    } else {
        0
    };
    let answer = json!({
        "relay_origin": device.relay_origin, "account_id": device.account_id,
        "session_id": device.session_id, "device_id": device.device_id,
        "machine": {
            "machine_id": binding.machine_id, "label": label,
            "platform": "ubuntu-24.04", "architecture": std::env::consts::ARCH,
        },
        "binding": untyped(&binding)?,
    });
    let code = format!(
        "{SERVER}{}",
        encode_key(canonical_json(&answer)?.as_bytes())
    );
    tx.commit().await?;
    Ok(Granted {
        code,
        check: key_check(&binding.instance_encryption_public_key),
        revoked,
    })
}

#[cfg(test)]
mod tests;
