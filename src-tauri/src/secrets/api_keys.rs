use super::{policy::POLICY, SecretError};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

static API_KEY_CACHE: LazyLock<Mutex<HashMap<String, Option<String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn clear_cache() {
    API_KEY_CACHE.lock().expect("api key cache lock").clear();
}

pub fn get_api_key(provider_id: &str) -> Result<Option<String>, SecretError> {
    POLICY.cached(
        || {
            API_KEY_CACHE
                .lock()
                .expect("api key cache lock")
                .get(provider_id)
                .cloned()
        },
        |data| data.api_keys.get(provider_id).cloned(),
        |value| {
            API_KEY_CACHE
                .lock()
                .expect("api key cache lock")
                .insert(provider_id.to_owned(), value.clone());
        },
    )
}

pub fn set_api_key(provider_id: &str, api_key: &str) -> Result<(), SecretError> {
    if super::archive_mcp::legacy_id(provider_id) {
        return Err(SecretError::ReservedIdentifier);
    }
    POLICY.mutation(|store, mut data| {
        data.api_keys
            .insert(provider_id.to_owned(), api_key.to_owned());
        store.write_file(&data)?;
        if !POLICY.available() {
            return Err(SecretError::PolicyUnavailable);
        }
        API_KEY_CACHE
            .lock()
            .expect("api key cache lock")
            .insert(provider_id.to_owned(), Some(api_key.to_owned()));
        Ok(())
    })
}

/// Saves several keys in a single replacement of the vault file: all of them or
/// none. Nothing is written, and `Ok(false)` is returned, when a key named in
/// `must_be_absent` already holds a value; the security epoch still rotates.
/// An error may come after the replacement, so the keys are then possibly saved.
pub(crate) fn set_api_keys(
    entries: &[(String, String)],
    must_be_absent: &[String],
) -> Result<bool, SecretError> {
    if entries
        .iter()
        .any(|(id, _)| super::archive_mcp::legacy_id(id))
    {
        return Err(SecretError::ReservedIdentifier);
    }
    POLICY.mutation(|store, mut data| {
        if must_be_absent
            .iter()
            .any(|id| data.api_keys.contains_key(id))
        {
            return Ok(false);
        }
        for (id, value) in entries {
            data.api_keys.insert(id.clone(), value.clone());
        }
        // A failure may come after the file was replaced: the cache must not
        // keep serving the previous values.
        let forget = || {
            let mut cache = API_KEY_CACHE.lock().expect("api key cache lock");
            for (id, _) in entries {
                cache.remove(id);
            }
        };
        if let Err(error) = store.write_file(&data) {
            forget();
            return Err(error);
        }
        if !POLICY.available() {
            forget();
            return Err(SecretError::PolicyUnavailable);
        }
        let mut cache = API_KEY_CACHE.lock().expect("api key cache lock");
        for (id, value) in entries {
            cache.insert(id.clone(), Some(value.clone()));
        }
        Ok(true)
    })
}

pub fn delete_api_key(provider_id: &str) -> Result<(), SecretError> {
    POLICY.mutation(|store, mut data| {
        data.api_keys.remove(provider_id);
        store.write_file(&data)?;
        if !POLICY.available() {
            return Err(SecretError::PolicyUnavailable);
        }
        API_KEY_CACHE
            .lock()
            .expect("api key cache lock")
            .insert(provider_id.to_owned(), None);
        Ok(())
    })
}
