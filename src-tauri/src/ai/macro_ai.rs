use crate::db::models::{ProviderModelInput, UpdateProviderConfigInput};
use crate::db::repository;
use crate::secrets;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::Mutex;

pub const PROVIDER_ID: &str = "macro-ai";
pub const PROVIDER_NAME: &str = "Andrologic";
pub const PROVIDER_BASE_URL: &str = "https://lmstudio.andrologic.ai/v1";
pub const DEFAULT_MODEL_ID: &str = "macro-ai";
pub const FAST_MODEL_NAME: &str = "Macro AI Fast";
pub const DEEP_MODEL_ID: &str = "macro-ai-deep";
pub const DEEP_MODEL_NAME: &str = "Macro AI Deep";
pub const SPEECH_PROVIDER_ID: &str = "andrologic-speech";
pub const SPEECH_MODEL_ID: &str = "macro-transcription";
const INSTALLATION_IDENTITY_SECRET_ID: &str = "__macro_ai_installation_identity";
const BOOTSTRAP_URL: &str = "https://lmstudio.andrologic.ai/macro/v1/instances/bootstrap";
const CONTEXT_WINDOW_TOKENS: i32 = 200_000;
const OUTPUT_LIMIT_TOKENS: i32 = 16_384;
// Macro subtracts the output reserve when it computes the usable prompt budget.
// Keep the provider input ceiling at the full context window to avoid reserving
// OUTPUT_LIMIT_TOKENS twice.
const INPUT_LIMIT_TOKENS: i32 = CONTEXT_WINDOW_TOKENS;

fn provisioning_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn bootstrap_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| format!("Failed to prepare Macro AI activation: {error}"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InstallationIdentity {
    installation_id: String,
    installation_proof: String,
}

#[derive(Debug, Serialize)]
struct BootstrapRequest<'a> {
    installation_id: &'a str,
    installation_proof: &'a str,
    client_version: &'a str,
    platform: &'a str,
}

#[derive(Debug, Deserialize)]
struct BootstrapResponse {
    access_token: String,
    model: String,
    context_window_tokens: i32,
}

impl BootstrapResponse {
    fn supports_client(&self) -> bool {
        // The gateway may offer more context than the client budgets locally.
        !self.access_token.trim().is_empty()
            && self.model == DEFAULT_MODEL_ID
            && self.context_window_tokens >= CONTEXT_WINDOW_TOKENS
    }
}

#[derive(Debug, Deserialize)]
struct BootstrapError {
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(ts_rs::TS)]
pub struct MacroAiProvisioningStatus {
    pub provider_id: String,
    pub model_id: String,
    pub context_window_tokens: i32,
    pub activated_now: bool,
}

fn managed_models() -> Vec<ProviderModelInput> {
    let updated_at = chrono::Utc::now().to_rfc3339();

    [
        (DEFAULT_MODEL_ID, FAST_MODEL_NAME, "Qwen3.8-Flash-Next"),
        (DEEP_MODEL_ID, DEEP_MODEL_NAME, "Qwen3.8-Flash-Next"),
    ]
    .into_iter()
    .map(|(model_id, name, description)| ProviderModelInput {
        model_id: model_id.to_string(),
        name: name.to_string(),
        description: Some(description.to_string()),
        owned_by: Some(PROVIDER_NAME.to_string()),
        pricing_prompt: Some("0".to_string()),
        pricing_completion: Some("0".to_string()),
        pricing_request: Some("0".to_string()),
        reasoning_efforts: Some(vec![
            "none".into(),
            "low".into(),
            "medium".into(),
            "xhigh".into(),
        ]),
        default_reasoning_effort: Some("medium".into()),
        context_window_tokens: Some(CONTEXT_WINDOW_TOKENS),
        input_limit_tokens: Some(INPUT_LIMIT_TOKENS),
        output_limit_tokens: Some(OUTPUT_LIMIT_TOKENS),
        context_window_source: Some("provider_metadata".to_string()),
        context_limits_updated_at: Some(updated_at.clone()),
    })
    .collect()
}

fn new_installation_identity() -> InstallationIdentity {
    InstallationIdentity {
        installation_id: format!("macro_{}", uuid::Uuid::new_v4().simple()),
        installation_proof: format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        ),
    }
}

fn load_or_create_installation_identity() -> Result<InstallationIdentity, String> {
    if let Some(serialized) = secrets::get_api_key(INSTALLATION_IDENTITY_SECRET_ID)
        .map_err(|error| format!("Failed to read the Macro AI installation identity: {error}"))?
    {
        return serde_json::from_str(&serialized).map_err(|error| {
            format!("Failed to parse the Macro AI installation identity: {error}")
        });
    }

    let identity = new_installation_identity();
    let serialized = serde_json::to_string(&identity).map_err(|error| {
        format!("Failed to serialize the Macro AI installation identity: {error}")
    })?;
    secrets::set_api_key(INSTALLATION_IDENTITY_SECRET_ID, &serialized)
        .map_err(|error| format!("Failed to store the Macro AI installation identity: {error}"))?;
    Ok(identity)
}

async fn ensure_managed_provider_and_model(pool: &SqlitePool) -> Result<(), String> {
    repository::update_provider_config(
        pool,
        UpdateProviderConfigInput {
            id: PROVIDER_ID.to_string(),
            name: Some(PROVIDER_NAME.to_string()),
            provider_type: Some("openai".to_string()),
            base_url: Some(PROVIDER_BASE_URL.to_string()),
            api_key: None,
            is_local: Some(false),
            is_enabled: Some(true),
        },
    )
    .await
    .map_err(|error| format!("Failed to configure the Macro AI provider: {error}"))?;

    repository::upsert_provider_models(pool, PROVIDER_ID, &managed_models())
        .await
        .map_err(|error| format!("Failed to configure the Macro AI model: {error}"))?;
    Ok(())
}

pub fn access_token() -> Result<Option<String>, String> {
    secrets::get_api_key(PROVIDER_ID)
        .map_err(|error| format!("Failed to read the Macro AI access token: {error}"))
}

pub async fn access_token_async() -> Result<Option<String>, String> {
    secrets::blocking::run(access_token)
        .await
        .map_err(|error| error.to_string())?
}

pub async fn ensure_access_token(pool: &SqlitePool) -> Result<String, String> {
    if let Some(token) = access_token_async().await? {
        return Ok(token);
    }
    provision(pool).await?;
    access_token_async()
        .await?
        .ok_or_else(|| "Macro AI activation returned no access token.".to_string())
}

pub async fn provision(pool: &SqlitePool) -> Result<MacroAiProvisioningStatus, String> {
    let _guard = provisioning_lock().lock().await;
    crate::secrets::blocking::with_guard(_guard, async {
        ensure_managed_provider_and_model(pool).await?;

        if access_token_async().await?.is_some() {
            repository::set_provider_has_stored_api_key(pool, PROVIDER_ID, true)
                .await
                .map_err(|error| error.to_string())?;
            return Ok(MacroAiProvisioningStatus {
                provider_id: PROVIDER_ID.to_string(),
                model_id: DEFAULT_MODEL_ID.to_string(),
                context_window_tokens: CONTEXT_WINDOW_TOKENS,
                activated_now: false,
            });
        }

        let identity = secrets::blocking::run(load_or_create_installation_identity)
            .await
            .map_err(|error| error.to_string())??;
        let client = bootstrap_client()?;
        let response = client
            .post(BOOTSTRAP_URL)
            .json(&BootstrapRequest {
                installation_id: &identity.installation_id,
                installation_proof: &identity.installation_proof,
                client_version: env!("CARGO_PKG_VERSION"),
                platform: std::env::consts::OS,
            })
            .send()
            .await
            .map_err(|error| format!("Macro AI activation is currently unavailable: {error}"))?;

        if !response.status().is_success() {
            let status = response.status();
            let error = response
                .json::<BootstrapError>()
                .await
                .ok()
                .and_then(|payload| payload.error)
                .unwrap_or_else(|| "the activation service returned an error".to_string());
            return Err(format!("Macro AI activation failed ({status}): {error}"));
        }

        let payload = response
            .json::<BootstrapResponse>()
            .await
            .map_err(|error| {
                format!("Macro AI returned an invalid activation response: {error}")
            })?;
        if !payload.supports_client() {
            return Err("Macro AI returned inconsistent activation metadata.".to_string());
        }

        secrets::set_api_key_async(PROVIDER_ID, payload.access_token.trim())
            .await
            .map_err(|error| format!("Failed to store the Macro AI access token: {error}"))?;
        repository::set_provider_has_stored_api_key(pool, PROVIDER_ID, true)
            .await
            .map_err(|error| error.to_string())?;

        Ok(MacroAiProvisioningStatus {
            provider_id: PROVIDER_ID.to_string(),
            model_id: DEFAULT_MODEL_ID.to_string(),
            context_window_tokens: CONTEXT_WINDOW_TOKENS,
            activated_now: true,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activation_accepts_larger_windows_without_changing_the_client_budget() {
        let mut response = BootstrapResponse {
            access_token: "test-token".into(),
            model: DEFAULT_MODEL_ID.into(),
            context_window_tokens: 200_000,
        };
        assert!(response.supports_client());
        response.context_window_tokens = 262_144;
        assert!(response.supports_client());
        assert!(managed_models()
            .iter()
            .all(|m| m.context_window_tokens == Some(200_000)));
        response.context_window_tokens = 199_999;
        assert!(!response.supports_client());
        response.context_window_tokens = 262_144;
        response.model = "other".into();
        assert!(!response.supports_client());
        response.model = DEFAULT_MODEL_ID.into();
        response.access_token = "   ".into();
        assert!(!response.supports_client());
    }

    #[tokio::test]
    async fn bootstrap_client_does_not_forward_installation_proof_on_redirect() {
        use axum::{
            http::{header, StatusCode},
            routing::any,
            Router,
        };
        use std::sync::atomic::{AtomicBool, Ordering};

        let followed = std::sync::Arc::new(AtomicBool::new(false));
        let leak_flag = followed.clone();
        let app = Router::new()
            .route(
                "/start",
                any(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(header::LOCATION, "/leak")],
                    )
                }),
            )
            .route(
                "/leak",
                any(move || {
                    let flag = leak_flag.clone();
                    async move {
                        flag.store(true, Ordering::SeqCst);
                        StatusCode::OK
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let response = bootstrap_client()
            .unwrap()
            .post(format!("http://{address}/start"))
            .json(&serde_json::json!({ "installation_proof": "test-proof" }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert!(!followed.load(Ordering::SeqCst));
        server.abort();
    }

    #[test]
    fn installation_identity_has_stable_safe_shapes() {
        let identity = new_installation_identity();
        assert!(identity.installation_id.starts_with("macro_"));
        assert_eq!(identity.installation_id.len(), 38);
        assert_eq!(identity.installation_proof.len(), 64);
        assert!(identity
            .installation_proof
            .chars()
            .all(|character| character.is_ascii_hexdigit()));
    }

    #[test]
    fn managed_catalog_exposes_fast_and_deep_models_with_the_same_context() {
        let models = managed_models();

        assert_eq!(PROVIDER_NAME, "Andrologic");
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].model_id, DEFAULT_MODEL_ID);
        assert_eq!(models[0].name, FAST_MODEL_NAME);
        assert_eq!(models[0].description.as_deref(), Some("Qwen3.8-Flash-Next"));
        assert_eq!(models[1].model_id, DEEP_MODEL_ID);
        assert_eq!(models[1].name, DEEP_MODEL_NAME);
        assert_eq!(models[1].description.as_deref(), Some("Qwen3.8-Flash-Next"));
        assert_eq!(INPUT_LIMIT_TOKENS, CONTEXT_WINDOW_TOKENS);
        assert!(models.iter().all(|model| {
            model.reasoning_efforts.as_deref()
                == Some(&["none".into(), "low".into(), "medium".into(), "xhigh".into()][..])
                && model.default_reasoning_effort.as_deref() == Some("medium")
                && model.context_window_tokens == Some(CONTEXT_WINDOW_TOKENS)
                && model.input_limit_tokens == Some(INPUT_LIMIT_TOKENS)
                && model.output_limit_tokens == Some(OUTPUT_LIMIT_TOKENS)
        }));
    }
}
