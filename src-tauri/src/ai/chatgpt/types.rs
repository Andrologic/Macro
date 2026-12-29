use crate::db::DbError;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{oneshot, Mutex};

pub(super) const CHATGPT_BROWSER_SOURCE: &str = "browser";
pub(super) const CHATGPT_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub(super) const CHATGPT_AUTHORIZE_URL: &str = "https://auth.openai.com/oauth/authorize";
pub(super) const CHATGPT_TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
pub(super) const CHATGPT_CALLBACK_PATH: &str = "/auth/callback";
pub(super) const CHATGPT_CANCEL_PATH: &str = "/cancel";
pub(super) const CHATGPT_CALLBACK_BIND_HOST: &str = "127.0.0.1";
pub(super) const CHATGPT_CALLBACK_PUBLIC_HOST: &str = "localhost";
pub(super) const CHATGPT_CALLBACK_PORT: u16 = 1455;
pub(super) const DEFAULT_ORIGINATOR: &str = "codex_cli_rs";
pub(super) const DEFAULT_CODEX_CLIENT_VERSION: &str = "0.166.0";
pub(super) const TOKEN_REFRESH_LEEWAY_SECONDS: i64 = 300;
pub(super) const AUTH_TIMEOUT_SECONDS: u64 = 180;
pub(super) const HTTP_REQUEST_TIMEOUT_SECONDS: u64 = 30;
const ERROR_BODY_TIMEOUT_SECONDS: u64 = 10;
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS: usize = 2_048;
pub(super) const CALLBACK_BIND_RETRY_ATTEMPTS: u32 = 10;
pub(super) const CALLBACK_BIND_RETRY_DELAY_MS: u64 = 200;

pub(super) fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(HTTP_REQUEST_TIMEOUT_SECONDS))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("Failed to build ChatGPT HTTP client: {error}"))
}

// Compatibility path for existing ChatGPT callers. Shared wire types live in ai::types.
pub use crate::ai::types::*;

#[derive(Debug, Deserialize)]
pub(super) struct ModelsCacheFile {
    pub(super) client_version: Option<String>,
}

// Macro owns this provenance record. Codex cache timestamps or private account hashes
// cannot establish which authenticated session collected our persisted catalog.
#[derive(Debug, Deserialize, Serialize)]
pub(super) struct VerifiedModelsCatalog {
    pub(super) account_id: String,
    pub(super) base_url: String,
    pub(super) plan_type: Option<String>,
    pub(super) collected_at: DateTime<Utc>,
    pub(super) model_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct ModelsCacheEntry {
    pub(super) slug: String,
    pub(super) display_name: Option<String>,
    pub(super) description: Option<String>,
    pub(super) default_reasoning_level: Option<String>,
    pub(super) supported_reasoning_levels: Option<Vec<ModelsCacheReasoningLevel>>,
    pub(super) visibility: Option<String>,
    pub(super) available_in_plans: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct ModelsCacheReasoningLevel {
    pub(super) effort: String,
    #[allow(dead_code)]
    pub(super) description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct CodexVersionFile {
    pub(super) latest_version: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct RemoteModelsResponse {
    pub(super) models: Vec<ModelsCacheEntry>,
}

#[derive(Debug, Deserialize)]
pub(super) struct TokenResponse {
    pub(super) access_token: Option<String>,
    pub(super) refresh_token: Option<String>,
    pub(super) id_token: Option<String>,
    pub(super) expires_in: Option<i64>,
}

#[derive(Debug, Serialize)]
pub(super) struct ChatGptResponsesRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) max_output_tokens: Option<u32>,
    pub(super) model: String,
    pub(super) instructions: String,
    pub(super) input: Vec<Value>,
    pub(super) tools: Vec<Value>,
    pub(super) tool_choice: String,
    pub(super) parallel_tool_calls: bool,
    pub(super) reasoning: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) prompt_cache_key: Option<String>,
    pub(super) store: bool,
    pub(super) stream: bool,
    pub(super) include: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ResponsesMessageItem {
    Message {
        role: String,
        content: Vec<ResponsesContentItem>,
    },
    FunctionCall {
        call_id: String,
        name: String,
        arguments: String,
    },
    FunctionCallOutput {
        call_id: String,
        output: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ResponsesContentItem {
    InputText { text: String },
    InputImage { image_url: String },
    OutputText { text: String },
}

#[derive(Clone)]
pub(super) struct BrowserAuthServerState {
    pub(super) expected_state: String,
    pub(super) result_sender: BrowserAuthResultSender,
    pub(super) shutdown_sender: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

type BrowserAuthResult = Result<String, AuthFlowError>;
type BrowserAuthResultSender = Arc<Mutex<Option<oneshot::Sender<BrowserAuthResult>>>>;

#[derive(Debug, Deserialize)]
pub(super) struct BrowserAuthCallbackQuery {
    pub(super) code: Option<String>,
    pub(super) state: Option<String>,
    pub(super) error: Option<String>,
    pub(super) error_description: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct AuthFlowError {
    pub(super) code: String,
    pub(super) message: String,
}

impl AuthFlowError {
    pub(super) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

fn auth_copy(
    language: &str,
) -> (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
) {
    match language {
        "fr" => (
            "Macro - Autorisation ChatGPT réussie",
            "Autorisation réussie",
            "Vous pouvez fermer cette fenêtre et revenir dans Macro.",
            "Macro - Autorisation ChatGPT annulée",
            "Autorisation annulée",
            "Macro - Autorisation ChatGPT échouée",
        ),
        "es" => (
            "Macro - Autorización de ChatGPT correcta",
            "Autorización completada",
            "Puedes cerrar esta ventana y volver a Macro.",
            "Macro - Autorización de ChatGPT cancelada",
            "Autorización cancelada",
            "Macro - Error de autorización de ChatGPT",
        ),
        "de" => (
            "Macro - ChatGPT-Autorisierung erfolgreich",
            "Autorisierung erfolgreich",
            "Du kannst dieses Fenster schließen und zu Macro zurückkehren.",
            "Macro - ChatGPT-Autorisierung abgebrochen",
            "Autorisierung abgebrochen",
            "Macro - ChatGPT-Autorisierung fehlgeschlagen",
        ),
        "ja" => (
            "Macro - ChatGPT 認証に成功しました",
            "認証に成功しました",
            "このウィンドウを閉じて Macro に戻ってください。",
            "Macro - ChatGPT 認証がキャンセルされました",
            "認証がキャンセルされました",
            "Macro - ChatGPT 認証に失敗しました",
        ),
        "ko" => (
            "Macro - ChatGPT 인증 성공",
            "인증이 완료되었습니다",
            "이 창을 닫고 Macro로 돌아가세요.",
            "Macro - ChatGPT 인증 취소됨",
            "인증이 취소되었습니다",
            "Macro - ChatGPT 인증 실패",
        ),
        _ => (
            "Macro - ChatGPT Authorization Successful",
            "Authorization successful",
            "You can close this window and return to Macro.",
            "Macro - ChatGPT Authorization Cancelled",
            "Authorization cancelled",
            "Macro - ChatGPT Authorization Failed",
        ),
    }
}

pub(super) fn resolve_browser_language(accept_language: Option<&str>) -> &'static str {
    let Some(value) = accept_language else {
        return "en";
    };

    let normalized = value
        .split(',')
        .find_map(|entry| entry.split(';').next())
        .map(str::trim)
        .unwrap_or("en")
        .to_ascii_lowercase();

    match normalized.as_str() {
        value if value.starts_with("fr") => "fr",
        value if value.starts_with("es") => "es",
        value if value.starts_with("de") => "de",
        value if value.starts_with("ja") => "ja",
        value if value.starts_with("ko") => "ko",
        _ => "en",
    }
}

pub(super) fn build_auth_success_html(language: &str) -> String {
    let (title, heading, body, _, _, _) = auth_copy(language);
    format!(
        "<!doctype html><html lang=\"{language}\"><head><meta charset=\"utf-8\" /><title>{title}</title></head><body><h1>{heading}</h1><p>{body}</p></body></html>"
    )
}

pub(super) fn build_auth_cancelled_html(language: &str) -> String {
    let (_, _, body, title, heading, _) = auth_copy(language);
    format!(
        "<!doctype html><html lang=\"{language}\"><head><meta charset=\"utf-8\" /><title>{title}</title></head><body><h1>{heading}</h1><p>{body}</p></body></html>"
    )
}

pub(super) fn build_auth_failure_html(language: &str, message: &str) -> String {
    let (_, _, _, _, _, title) = auth_copy(language);
    let heading = match language {
        "fr" => "Échec de l'autorisation",
        "es" => "La autorización ha fallado",
        "de" => "Autorisierung fehlgeschlagen",
        "ja" => "認証に失敗しました",
        "ko" => "인증에 실패했습니다",
        _ => "Authorization failed",
    };

    format!(
        "<!doctype html><html lang=\"{language}\"><head><meta charset=\"utf-8\" /><title>{title}</title></head><body><h1>{heading}</h1><p>{}</p></body></html>",
        html_escape(message)
    )
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[derive(Debug, Clone)]
pub(super) enum PersistChatGptSessionError {
    Secret(String),
    Metadata(String),
}

impl PersistChatGptSessionError {
    pub(super) fn code(&self) -> &'static str {
        match self {
            Self::Secret(_) => "secret_persist_failed",
            Self::Metadata(_) => "token_exchange_failed",
        }
    }

    pub(super) fn message(self) -> String {
        match self {
            Self::Secret(message) | Self::Metadata(message) => message,
        }
    }
}

pub(super) fn auth_flow_error_from_persist(error: PersistChatGptSessionError) -> AuthFlowError {
    AuthFlowError::new(error.code(), error.message())
}

#[derive(Debug, Clone)]
pub(super) struct TokenClaims {
    pub(super) expires_at: Option<DateTime<Utc>>,
    pub(super) plan_type: Option<String>,
    pub(super) account_id: Option<String>,
    pub(super) email: Option<String>,
}

pub(super) struct PkceCodes {
    pub(super) verifier: String,
    pub(super) challenge: String,
}

pub(super) fn extract_response_error(status: u16, body: &str) -> String {
    if body.trim().is_empty() {
        return format!("ChatGPT request failed with status {}.", status);
    }

    if let Ok(value) = serde_json::from_str::<Value>(body) {
        if let Some(message) = value
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
        {
            return bounded_error_message(message);
        }

        if let Some(message) = value.get("message").and_then(Value::as_str) {
            return bounded_error_message(message);
        }
    }

    format!(
        "ChatGPT request failed with status {}: {}",
        status,
        bounded_error_message(body)
    )
}

pub(super) async fn read_error_response(mut response: reqwest::Response) -> Result<String, String> {
    let read = async {
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
            let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(body.len());
            body.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
            if chunk.len() >= remaining {
                break;
            }
        }
        Ok::<_, String>(String::from_utf8_lossy(&body).into_owned())
    };
    tokio::time::timeout(Duration::from_secs(ERROR_BODY_TIMEOUT_SECONDS), read)
        .await
        .map_err(|_| "ChatGPT error response body timed out.".to_string())?
}

pub(super) fn bounded_error_message(message: &str) -> String {
    let mut chars = message.chars();
    let prefix: String = chars.by_ref().take(MAX_ERROR_MESSAGE_CHARS).collect();
    if chars.next().is_some() {
        format!("{prefix} [truncated]")
    } else {
        prefix
    }
}

pub(super) fn db_error_to_string(error: DbError) -> String {
    error.to_string()
}

#[cfg(test)]
mod security_tests {
    use super::extract_response_error;

    #[test]
    fn bounds_chatgpt_error_messages_before_display() {
        let body = serde_json::json!({"error": {"message": "x".repeat(32_768)}}).to_string();
        let displayed = extract_response_error(500, &body);
        assert!(displayed.len() <= 2_064);
        assert!(displayed.ends_with("[truncated]"));
    }
}
