use super::{command_error, get_pool, provider_mutation_lock, CommandResult, DbPool};
use crate::config::{
    ConfigChangeSource, ConfigDocumentKind, ConfigManager, ConfigPatchRequest, ConfigScope,
    JsonPatchOperation,
};
use crate::db::models::*;
use crate::{ai::macro_ai, secrets, speech};
use serde::Deserialize;
use serde_json::Value;
use tauri::{ipc::InvokeBody, ipc::Request, State};

const SECRET_PREFIX: &str = "speech:";

fn secret_id(provider_id: &str) -> String {
    format!("{SECRET_PREFIX}{provider_id}")
}

fn is_managed_provider(provider_id: &str) -> bool {
    provider_id == macro_ai::SPEECH_PROVIDER_ID
}

async fn configured_speech_providers(
    manager: &ConfigManager,
) -> CommandResult<Vec<SpeechProviderConfig>> {
    let document = manager
        .effective_user_document(ConfigDocumentKind::Providers)
        .await;
    let definitions = document
        .get("speechProviders")
        .and_then(Value::as_object)
        .ok_or_else(|| command_error("providers.json ne contient pas de registre vocal valide."))?;
    let now = chrono::Utc::now().to_rfc3339();
    let mut providers = Vec::with_capacity(definitions.len());
    for (id, definition) in definitions {
        let has_stored_api_key = if is_managed_provider(id) {
            macro_ai::access_token_async()
                .await
                .map_err(command_error)?
                .is_some()
        } else {
            secrets::get_api_key_async(&secret_id(id))
                .await
                .map_err(|error| command_error(error.to_string()))?
                .is_some()
        };
        providers.push(SpeechProviderConfig {
            id: id.clone(),
            name: definition
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string(),
            provider_type: definition
                .get("providerType")
                .and_then(Value::as_str)
                .unwrap_or("openai-compatible")
                .to_string(),
            base_url: definition
                .get("baseUrl")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            model: definition
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            has_stored_api_key,
            is_enabled: definition
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            is_local: definition
                .get("isLocal")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            created_at: now.clone(),
            updated_at: now.clone(),
        });
    }
    providers.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(providers)
}

async fn patch_speech_provider(
    manager: &ConfigManager,
    id: &str,
    definition: Option<Value>,
) -> CommandResult<()> {
    let document = manager
        .get_document(ConfigDocumentKind::Providers, ConfigScope::User)
        .await
        .map_err(|error| command_error(error.message))?;
    let escaped = id.replace('~', "~0").replace('/', "~1");
    let path = format!("/speechProviders/{escaped}");
    let mut patch = Vec::with_capacity(2);
    let op = if definition.is_some() {
        if !document.value["speechProviders"].is_object() {
            patch.push(JsonPatchOperation {
                op: "add".to_string(),
                path: "/speechProviders".to_string(),
                from: None,
                value: Some(serde_json::json!({})),
            });
        }
        "add"
    } else {
        if document.value.pointer(&path).is_none() {
            return Ok(());
        }
        "remove"
    };
    patch.push(JsonPatchOperation {
        op: op.to_string(),
        path,
        from: None,
        value: definition,
    });
    manager
        .apply_patch(ConfigPatchRequest {
            kind: ConfigDocumentKind::Providers,
            scope: ConfigScope::User,
            expected_etag: document.etag,
            patch,
            source: ConfigChangeSource::UserInterface,
        })
        .await
        .map_err(|error| command_error(error.message))?;
    Ok(())
}

fn validate_provider_fields(
    name: &str,
    provider_type: &str,
    base_url: &str,
    model: &str,
    is_local: bool,
) -> CommandResult<()> {
    if name.trim().is_empty() || base_url.trim().is_empty() || model.trim().is_empty() {
        return Err(command_error(
            "Speech provider name, base URL, and model are required.",
        ));
    }
    if !matches!(
        provider_type.trim(),
        "openai" | "openai-compatible" | "deepgram"
    ) {
        return Err(command_error(format!(
            "Unsupported speech provider type: {}",
            provider_type.trim()
        )));
    }
    crate::core::provider_endpoint::validate_provider_endpoint(base_url, is_local)
        .map_err(command_error)?;
    Ok(())
}

fn header(request: &Request<'_>, name: &str) -> CommandResult<String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| command_error(format!("Missing speech request header: {name}")))
}

#[tauri::command]
pub async fn speech_list_provider_configs(
    pool: State<'_, DbPool>,
    config_manager: State<'_, ConfigManager>,
) -> CommandResult<Vec<SpeechProviderConfig>> {
    let _pool = get_pool(&pool).await?;
    configured_speech_providers(config_manager.inner()).await
}

#[tauri::command]
pub async fn speech_create_provider_config(
    pool: State<'_, DbPool>,
    config_manager: State<'_, ConfigManager>,
    name: String,
    provider_type: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
    is_local: bool,
    is_enabled: bool,
) -> CommandResult<SpeechProviderConfig> {
    validate_provider_fields(&name, &provider_type, &base_url, &model, is_local)?;
    let _pool = get_pool(&pool).await?;
    let lock = provider_mutation_lock("speech:create");
    let _guard = lock.lock_owned().await;
    crate::secrets::blocking::with_guard(_guard, async {
        let id = format!("speech-{}", uuid::Uuid::new_v4().simple());
        let definition = serde_json::json!({
            "providerType": provider_type.trim(),
            "name": name.trim(),
            "baseUrl": base_url.trim(),
            "model": model.trim(),
            "enabled": is_enabled,
            "isLocal": is_local
        });
        create_speech_provider(config_manager.inner(), &id, definition, async {
            if let Some(key) = api_key
                .as_deref()
                .map(str::trim)
                .filter(|key| !key.is_empty())
            {
                secrets::set_api_key_async(&secret_id(&id), key)
                    .await
                    .map_err(|error| {
                        command_error(format!(
                            "Failed to persist speech provider API key: {error}"
                        ))
                    })?;
            }
            Ok(())
        })
        .await?;
        configured_speech_providers(config_manager.inner())
            .await?
            .into_iter()
            .find(|provider| provider.id == id)
            .ok_or_else(|| command_error("Le fournisseur vocal créé est introuvable."))
    })
    .await
}

async fn create_speech_provider(
    manager: &ConfigManager,
    id: &str,
    definition: Value,
    persist_secret: impl std::future::Future<Output = CommandResult<()>>,
) -> CommandResult<()> {
    patch_speech_provider(manager, id, Some(definition)).await?;
    if let Err(error) = persist_secret.await {
        if let Err(patch_error) = patch_speech_provider(manager, id, None).await {
            tracing::error!(
                "Failed to roll back speech provider {id} after API key persistence error: {patch_error:?}"
            );
        }
        return Err(error);
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct UpdateSpeechProviderParams {
    id: String,
    name: Option<String>,
    provider_type: Option<String>,
    base_url: Option<String>,
    model: Option<String>,
    api_key: Option<String>,
    is_local: Option<bool>,
    is_enabled: Option<bool>,
}

#[tauri::command]
pub async fn speech_update_provider_config(
    pool: State<'_, DbPool>,
    config_manager: State<'_, ConfigManager>,
    params: UpdateSpeechProviderParams,
) -> CommandResult<()> {
    if is_managed_provider(&params.id) {
        return Err(command_error(
            "The managed Andrologic speech provider cannot be edited.",
        ));
    }
    let _pool = get_pool(&pool).await?;
    let lock = provider_mutation_lock(&secret_id(&params.id));
    let _guard = lock.lock_owned().await;
    crate::secrets::blocking::with_guard(_guard, async {
        let previous = configured_speech_providers(config_manager.inner())
            .await?
            .into_iter()
            .find(|provider| provider.id == params.id)
            .ok_or_else(|| command_error(format!("Speech provider {} not found.", params.id)))?;
        let next_name = params.name.as_deref().unwrap_or(&previous.name);
        let next_type = params
            .provider_type
            .as_deref()
            .unwrap_or(&previous.provider_type);
        let next_base_url = params.base_url.as_deref().unwrap_or(&previous.base_url);
        let next_model = params.model.as_deref().unwrap_or(&previous.model);
        let next_is_local = params.is_local.unwrap_or(previous.is_local);
        validate_provider_fields(
            next_name,
            next_type,
            next_base_url,
            next_model,
            next_is_local,
        )?;
        let previous_api_key = if params.api_key.is_some() {
            secrets::get_api_key_async(&secret_id(&params.id))
                .await
                .map_err(|error| {
                    command_error(format!("Failed to access speech provider API key: {error}"))
                })?
        } else {
            None
        };
        if let Some(api_key) = params.api_key.as_deref() {
            if api_key.trim().is_empty() {
                secrets::delete_api_key_async(&secret_id(&params.id)).await
            } else {
                secrets::set_api_key_async(&secret_id(&params.id), api_key.trim()).await
            }
            .map_err(|error| command_error(format!("Failed to update speech secret: {error}")))?;
        }

        let definition = serde_json::json!({
            "providerType": next_type.trim(),
            "name": next_name.trim(),
            "baseUrl": next_base_url.trim(),
            "model": next_model.trim(),
            "enabled": params.is_enabled.unwrap_or(previous.is_enabled),
            "isLocal": next_is_local
        });
        if let Err(error) =
            patch_speech_provider(config_manager.inner(), &params.id, Some(definition)).await
        {
            if params.api_key.is_some() {
                let _ = match previous_api_key {
                    Some(previous) => {
                        secrets::set_api_key_async(&secret_id(&params.id), &previous).await
                    }
                    None => secrets::delete_api_key_async(&secret_id(&params.id)).await,
                };
            }
            return Err(error);
        }

        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{
        command_error, create_speech_provider, delete_speech_provider, is_managed_provider,
        patch_speech_provider, validate_provider_fields, ConfigDocumentKind, ConfigManager,
    };
    use crate::ai::macro_ai;

    #[tokio::test]
    async fn failed_speech_key_write_rolls_back_only_the_created_profile() {
        use tokio::sync::oneshot;

        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .unwrap();
        let document = manager
            .effective_user_document(ConfigDocumentKind::Providers)
            .await;
        let mut profile = document["speechProviders"]["openai-speech"].clone();
        patch_speech_provider(&manager, "speech-b", Some(profile.clone()))
            .await
            .unwrap();

        let (writing, started) = oneshot::channel();
        let (edited, resume) = oneshot::channel();
        let creation = create_speech_provider(&manager, "speech-a", profile.clone(), async move {
            writing.send(()).unwrap();
            resume.await.unwrap();
            Err(command_error("Simulated key write failure"))
        });
        let edit = async {
            started.await.unwrap();
            let document = manager
                .effective_user_document(ConfigDocumentKind::Providers)
                .await;
            assert_eq!(document["speechProviders"]["speech-a"], profile);
            profile["model"] = "updated-model".into();
            patch_speech_provider(&manager, "speech-b", Some(profile.clone()))
                .await
                .unwrap();
            edited.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(creation, edit);
        assert_eq!(result.unwrap_err().message, "Simulated key write failure");
        let document = manager
            .effective_user_document(ConfigDocumentKind::Providers)
            .await;
        assert!(document["speechProviders"].get("speech-a").is_none());
        assert_eq!(document["speechProviders"]["speech-b"], profile);
    }

    #[tokio::test]
    async fn deleting_speech_provider_preserves_concurrent_profile_edit() {
        use tokio::sync::Barrier;

        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .unwrap();
        let document = manager
            .effective_user_document(ConfigDocumentKind::Providers)
            .await;
        let mut profile = document["speechProviders"]["openai-speech"].clone();
        patch_speech_provider(&manager, "speech-a", Some(profile.clone()))
            .await
            .unwrap();
        patch_speech_provider(&manager, "speech-b", Some(profile.clone()))
            .await
            .unwrap();

        let barrier = Barrier::new(2);
        let deletion = delete_speech_provider(&manager, "speech-a", async {
            barrier.wait().await;
            barrier.wait().await;
            Ok(())
        });
        let edit = async {
            barrier.wait().await;
            profile["model"] = "updated-model".into();
            patch_speech_provider(&manager, "speech-b", Some(profile)).await?;
            barrier.wait().await;
            Ok(())
        };
        tokio::try_join!(deletion, edit).unwrap();

        let document = manager
            .effective_user_document(ConfigDocumentKind::Providers)
            .await;
        assert!(document["speechProviders"].get("speech-a").is_none());
        assert_eq!(
            document["speechProviders"]["speech-b"]["model"],
            "updated-model"
        );
    }

    #[test]
    fn rejects_plain_http_for_remote_speech_providers() {
        let error = validate_provider_fields(
            "Remote",
            "openai-compatible",
            "http://speech.example.com/v1",
            "whisper-1",
            false,
        )
        .expect_err("remote HTTP endpoint must fail");

        assert!(error.message.contains("local provider on a loopback host"));
    }

    #[test]
    fn permits_plain_http_for_explicit_local_speech_providers() {
        validate_provider_fields(
            "Local",
            "openai-compatible",
            "http://127.0.0.1:8080/v1",
            "whisper-1",
            true,
        )
        .expect("local HTTP endpoint should be supported");
    }

    #[test]
    fn rejects_remote_http_even_when_marked_local() {
        assert!(validate_provider_fields(
            "Remote",
            "openai-compatible",
            "http://example.test/v1",
            "whisper-1",
            true
        )
        .is_err());
    }

    #[test]
    fn rejects_credentials_embedded_in_speech_provider_urls() {
        let error = validate_provider_fields(
            "Provider",
            "openai-compatible",
            "https://user:password@speech.example.com/v1",
            "whisper-1",
            false,
        )
        .expect_err("URL credentials must fail");

        assert!(error.message.contains("credentials"));
    }

    #[test]
    fn recognizes_only_the_managed_andrologic_speech_provider() {
        assert!(is_managed_provider(macro_ai::SPEECH_PROVIDER_ID));
        assert!(!is_managed_provider(macro_ai::PROVIDER_ID));
        assert!(!is_managed_provider("openai-speech"));
    }
}

#[tauri::command]
pub async fn speech_delete_provider_config(
    pool: State<'_, DbPool>,
    config_manager: State<'_, ConfigManager>,
    id: String,
) -> CommandResult<()> {
    if id == "openai-speech" || is_managed_provider(&id) {
        return Err(command_error(
            "Default and managed speech providers cannot be deleted.",
        ));
    }
    let _pool = get_pool(&pool).await?;
    let lock = provider_mutation_lock(&secret_id(&id));
    let _guard = lock.lock_owned().await;
    crate::secrets::blocking::with_guard(_guard, async {
        let key = secret_id(&id);
        let mut removed_secret = None;
        let result = delete_speech_provider(config_manager.inner(), &id, async {
            let previous = secrets::get_api_key_async(&key).await.map_err(|error| {
                command_error(format!("Failed to access speech provider API key: {error}"))
            })?;
            secrets::delete_api_key_async(&key)
                .await
                .map_err(|error| command_error(format!("Failed to delete speech secret: {error}")))?;
            removed_secret = previous;
            Ok(())
        })
        .await;
        if result.is_err() {
            if let Some(previous) = removed_secret {
                if let Err(error) = secrets::set_api_key_async(&key, &previous).await {
                    tracing::error!(
                        "Failed to restore speech secret for {id} after failed config update: {error}"
                    );
                }
            }
        }
        result
    })
    .await
}

async fn delete_speech_provider(
    manager: &ConfigManager,
    id: &str,
    delete_secret: impl std::future::Future<Output = CommandResult<()>>,
) -> CommandResult<()> {
    let document = manager
        .effective_user_document(ConfigDocumentKind::Providers)
        .await;
    if document
        .get("speechProviders")
        .and_then(|providers| providers.get(id))
        .is_none()
    {
        return Err(command_error(format!("Speech provider {id} not found.")));
    }

    delete_secret.await?;
    patch_speech_provider(manager, id, None).await
}

#[tauri::command]
pub async fn speech_transcribe(
    pool: State<'_, DbPool>,
    config_manager: State<'_, ConfigManager>,
    request: Request<'_>,
) -> CommandResult<speech::TranscriptionResult> {
    let provider_id = header(&request, "x-macro-speech-provider-id")?;
    let mime_type = header(&request, "x-macro-speech-mime-type")?;
    let file_name = header(&request, "x-macro-speech-file-name")?;
    let language = request
        .headers()
        .get("x-macro-speech-language")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "auto")
        .map(str::to_string);
    let audio = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err(command_error(
                "Speech transcription requires a binary audio body.",
            ))
        }
    };

    let pool = get_pool(&pool).await?;
    let provider = configured_speech_providers(config_manager.inner())
        .await?
        .into_iter()
        .find(|provider| provider.id == provider_id)
        .ok_or_else(|| command_error(format!("Speech provider {provider_id} not found.")))?;
    let api_key = if is_managed_provider(&provider_id) {
        Some(
            macro_ai::ensure_access_token(&pool)
                .await
                .map_err(command_error)?,
        )
    } else {
        secrets::get_api_key_async(&secret_id(&provider_id))
            .await
            .map_err(|error| {
                command_error(format!("Failed to access speech provider API key: {error}"))
            })?
    };

    speech::transcribe(
        &provider,
        api_key.as_deref(),
        speech::TranscriptionRequest {
            audio,
            mime_type,
            file_name,
            language,
        },
    )
    .await
    .map_err(|error| command_error(error.to_string()))
}
