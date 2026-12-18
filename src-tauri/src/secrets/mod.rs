mod api_keys;
pub(crate) mod archive_mcp;
pub(crate) mod blocking;
mod chatgpt;
pub(crate) mod policy;
mod store;

#[cfg(test)]
mod tests;

pub use api_keys::{delete_api_key, get_api_key, set_api_key};
pub(crate) use chatgpt::reload_chatgpt_secret;
pub use chatgpt::{delete_provider_secret, get_chatgpt_secret, set_chatgpt_secret};
use std::path::Path;
pub use store::{ChatGptSecret, SecretError};

#[cfg(test)]
static SECRET_STORE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(crate) fn lock_test_store() -> std::sync::MutexGuard<'static, ()> {
    SECRET_STORE_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretMetadata {
    pub id: String,
    pub namespace: String,
    pub secret_type: String,
    pub secret_ref: String,
}

fn metadata_for_api_key(id: String) -> SecretMetadata {
    let (namespace, secret_ref) = if let Some(rest) = id.strip_prefix("web-search:") {
        ("webSearch", format!("macro-secret://web-search/{rest}"))
    } else if let Some(rest) = id.strip_prefix("mcp-env:") {
        let reference_path = rest.replacen(':', "/", 1);
        ("mcp", format!("macro-secret://mcp-env/{reference_path}"))
    } else if let Some(rest) = id.strip_prefix("mcp-oauth:") {
        ("mcp", format!("macro-secret://mcp-oauth/{rest}"))
    } else if let Some(rest) = id.strip_prefix("mcp-oauth-client:") {
        ("mcp", format!("macro-secret://mcp-oauth-client/{rest}"))
    } else if let Some(rest) = id
        .strip_prefix("speech-provider:")
        .or_else(|| id.strip_prefix("speech:"))
    {
        ("speech", format!("macro-secret://speech/{rest}"))
    } else if id.starts_with("macro-installation:") {
        ("system", format!("macro-secret://system/{id}"))
    } else {
        ("providers", format!("macro-secret://providers/{id}"))
    };
    SecretMetadata {
        id,
        namespace: namespace.to_string(),
        secret_type: "apiKey".to_string(),
        secret_ref,
    }
}

pub fn list_secret_metadata() -> Result<Vec<SecretMetadata>, SecretError> {
    policy::POLICY.read(|data| {
        let mut entries = data
            .api_keys
            .keys()
            .cloned()
            .map(metadata_for_api_key)
            .collect::<Vec<_>>();
        entries.extend(data.chatgpt_sessions.keys().map(|id| SecretMetadata {
            secret_ref: format!("macro-secret://chatgpt/{id}"),
            id: id.clone(),
            namespace: "providers".to_string(),
            secret_type: "chatgptSession".to_string(),
        }));
        entries.sort_by(|left, right| {
            (&left.namespace, &left.id, &left.secret_type).cmp(&(
                &right.namespace,
                &right.id,
                &right.secret_type,
            ))
        });
        Ok(entries)
    })
}

pub fn delete_secret_metadata(id: &str, secret_type: &str) -> Result<(), SecretError> {
    match secret_type {
        "apiKey" => delete_api_key(id),
        "chatgptSession" => delete_provider_secret(id),
        _ => Ok(()),
    }
}

pub fn init(app_data_dir: &Path) -> Result<(), SecretError> {
    policy::POLICY.initialize(app_data_dir)
}

fn clear_caches() {
    api_keys::clear_cache();
    chatgpt::clear_cache();
}

pub(crate) fn chatgpt_auth_lock_path(provider_id: &str) -> Result<std::path::PathBuf, SecretError> {
    store::chatgpt_auth_lock_path(provider_id)
}

pub(crate) fn harden_private_file(path: &Path) -> Result<(), SecretError> {
    store::set_private_file_permissions(path)?;
    Ok(())
}

pub(crate) async fn get_api_key_async(provider_id: &str) -> Result<Option<String>, SecretError> {
    let provider_id = provider_id.to_owned();
    blocking::run(move || get_api_key(&provider_id)).await?
}

pub(crate) async fn set_api_key_async(id: &str, value: &str) -> Result<(), SecretError> {
    let (id, value) = (id.to_owned(), value.to_owned());
    blocking::run(move || set_api_key(&id, &value)).await?
}
pub(crate) async fn set_api_keys_async(
    entries: Vec<(String, String)>,
    must_be_absent: Vec<String>,
) -> Result<bool, SecretError> {
    blocking::run(move || api_keys::set_api_keys(&entries, &must_be_absent)).await?
}
pub(crate) async fn delete_api_key_async(id: &str) -> Result<(), SecretError> {
    let id = id.to_owned();
    blocking::run(move || delete_api_key(&id)).await?
}
pub(crate) async fn get_chatgpt_secret_async(
    id: &str,
) -> Result<Option<ChatGptSecret>, SecretError> {
    let id = id.to_owned();
    blocking::run(move || get_chatgpt_secret(&id)).await?
}
pub(crate) async fn reload_chatgpt_secret_async(
    id: &str,
) -> Result<Option<ChatGptSecret>, SecretError> {
    let id = id.to_owned();
    blocking::run(move || reload_chatgpt_secret(&id)).await?
}
pub(crate) async fn set_chatgpt_secret_async(
    id: &str,
    value: &ChatGptSecret,
) -> Result<(), SecretError> {
    let (id, value) = (id.to_owned(), value.clone());
    blocking::run(move || set_chatgpt_secret(&id, &value)).await?
}
pub(crate) async fn delete_provider_secret_async(id: &str) -> Result<(), SecretError> {
    let id = id.to_owned();
    blocking::run(move || delete_provider_secret(&id)).await?
}
pub(crate) async fn list_secret_metadata_async() -> Result<Vec<SecretMetadata>, SecretError> {
    blocking::run(list_secret_metadata).await?
}
pub(crate) async fn delete_secret_metadata_async(id: &str, kind: &str) -> Result<(), SecretError> {
    let (id, kind) = (id.to_owned(), kind.to_owned());
    blocking::run(move || delete_secret_metadata(&id, &kind)).await?
}
