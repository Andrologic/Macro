//! Use the same encrypted file reader as the service. No plaintext reaches the CLI.
use super::{database::Connection, defect, ok, unknown, unverified, Finding};
use macro_server::{
    identity::SpaceContext,
    vault::{SpaceKey, VaultInventory},
};

pub(super) struct Vault {
    /// Entries of the three files, unless one of them is refused.
    entries: Option<VaultInventory>,
    files: Finding,
    key: Finding,
}

impl Vault {
    pub(super) fn read(space: &SpaceContext) -> Self {
        let documents = match VaultInventory::read(space) {
            Ok(documents) => documents,
            Err(_) => {
                return Self {
                    entries: None,
                    files: defect(
                        "a file of the vault is unreadable, damaged or belongs elsewhere",
                    ),
                    key: unverified("the files of the vault give no usable state"),
                }
            }
        };
        let count = documents.count();
        let files = match count {
            0 => ok("no secret is recorded"),
            _ => ok(format!("{count} encrypted entries, all well formed")),
        };
        Self {
            key: check_key(&documents),
            files,
            entries: Some(documents),
        }
    }

    pub(super) fn findings(&self) -> [(&'static str, Finding); 2] {
        [
            ("vault.files", self.files.clone()),
            ("vault.key", self.key.clone()),
        ]
    }

    pub(super) fn entries(&self) -> Option<usize> {
        self.entries.as_ref().map(VaultInventory::count)
    }

    pub(super) fn has_instance_key(&self) -> Option<bool> {
        self.entries.as_ref().map(VaultInventory::has_instance_key)
    }

    pub(super) fn missing_models(&self, connections: &[&Connection]) -> Option<usize> {
        let entries = self.entries.as_ref()?;
        Some(
            connections
                .iter()
                .filter(|c| !entries.has_model(&c.id, c.generation))
                .count(),
        )
    }
}

fn check_key(documents: &VaultInventory) -> Finding {
    let Some(credentials) = std::env::var_os("CREDENTIALS_DIRECTORY") else {
        return unverified("systemd gave no key to this command");
    };
    if super::super::forbid_tracing().is_err() {
        return unknown("the key cannot be protected in this process");
    }
    let Ok(key) = SpaceKey::from_credentials(credentials.as_ref()) else {
        return defect("the key given to this command is missing or malformed");
    };
    if documents.count() == 0 {
        return unverified("a key is available, but no entry can prove that it is the right one");
    }
    if documents.verify(&key).is_ok() {
        ok("the key opens every entry")
    } else {
        defect("the key does not open every entry")
    }
}
