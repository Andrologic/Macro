use super::{command_error, get_pool, CommandError, CommandResult, DbPool};
use crate::ai::external_harness::{self, ExternalHarness, ExternalHarnessStatus};
use crate::ai::AiState;
use crate::ai::{chatgpt, copilot, macro_ai, openai_compatible, types::AiChatRequest};
use crate::db::repository;
use tauri::{AppHandle, State};

fn validate_request_id(request_id: &str) -> Result<(), CommandError> {
    copilot::validate_request_id(request_id).map_err(command_error)
}

async fn get_provider_type(
    pool: &sqlx::SqlitePool,
    provider_id: &str,
) -> Result<String, CommandError> {
    repository::get_provider_config(pool, provider_id)
        .await
        .map_err(CommandError::from)?
        .map(|provider| provider.provider_type)
        .ok_or_else(|| command_error(format!("Provider {} not found", provider_id)))
}

#[tauri::command]
pub async fn ai_external_harness_status(harness: ExternalHarness) -> ExternalHarnessStatus {
    external_harness::probe(harness).await
}

#[tauri::command]
pub async fn ai_provision_macro_ai(
    pool: State<'_, DbPool>,
) -> CommandResult<macro_ai::MacroAiProvisioningStatus> {
    let pool = get_pool(&pool).await?;
    macro_ai::provision(&pool).await.map_err(command_error)
}

#[tauri::command]
pub async fn ai_start_chatgpt_auth(
    app_handle: AppHandle,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    request_id: String,
    provider_id: Option<String>,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    let pool = get_pool(&pool).await?;
    let provider_id = provider_id.unwrap_or_else(|| "chatgpt".to_string());
    chatgpt::start_browser_auth(
        app_handle,
        pool,
        ai_state.inner().clone(),
        request_id,
        provider_id,
    )
    .await
    .map_err(command_error)
}

#[tauri::command]
pub async fn ai_get_copilot_status(
    app_handle: AppHandle,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    provider_id: Option<String>,
) -> CommandResult<copilot::CopilotStatus> {
    let pool = get_pool(&pool).await?;
    let provider_id = provider_id.unwrap_or_else(|| "copilot".to_string());
    match get_provider_type(&pool, &provider_id).await?.as_str() {
        "copilot" => {}
        provider_type => {
            return Err(command_error(format!(
                "Copilot status is not supported for {}.",
                provider_type
            )))
        }
    }
    copilot::get_status(&app_handle, &pool, ai_state.inner(), &provider_id)
        .await
        .map_err(command_error)
}

#[tauri::command]
pub async fn ai_download_copilot_runtime(
    app_handle: AppHandle,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    request_id: String,
    provider_id: Option<String>,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    let pool = get_pool(&pool).await?;
    let provider_id = provider_id.unwrap_or_else(|| "copilot".to_string());
    match get_provider_type(&pool, &provider_id).await?.as_str() {
        "copilot" => {}
        provider_type => {
            return Err(command_error(format!(
                "Copilot runtime download is not supported for {}.",
                provider_type
            )))
        }
    }
    copilot::start_runtime_download(
        app_handle,
        pool,
        ai_state.inner().clone(),
        request_id,
        provider_id,
    )
    .await
    .map_err(command_error)
}

#[tauri::command]
pub async fn ai_cancel_copilot_runtime_download(
    app_handle: AppHandle,
    ai_state: State<'_, AiState>,
    request_id: String,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    copilot::cancel_runtime_download(&app_handle, ai_state.inner(), &request_id)
        .await
        .map_err(command_error)
}

#[tauri::command]
pub async fn ai_start_copilot_auth(
    app_handle: AppHandle,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    request_id: String,
    provider_id: Option<String>,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    let pool = get_pool(&pool).await?;
    let provider_id = provider_id.unwrap_or_else(|| "copilot".to_string());
    match get_provider_type(&pool, &provider_id).await?.as_str() {
        "copilot" => {}
        provider_type => {
            return Err(command_error(format!(
                "Copilot auth is not supported for {}.",
                provider_type
            )))
        }
    }
    copilot::start_auth(
        app_handle,
        pool,
        ai_state.inner().clone(),
        request_id,
        provider_id,
    )
    .await
    .map_err(command_error)
}

#[tauri::command]
pub async fn ai_cancel_copilot_auth(
    app_handle: AppHandle,
    ai_state: State<'_, AiState>,
    request_id: String,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    copilot::cancel_auth(&app_handle, ai_state.inner(), &request_id)
        .await
        .map_err(command_error)
}

#[tauri::command]
pub async fn ai_cancel_chatgpt_auth(
    app_handle: AppHandle,
    ai_state: State<'_, AiState>,
    request_id: String,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    chatgpt::cancel_auth(app_handle, ai_state.inner(), &request_id)
        .await
        .map_err(command_error)
}

#[tauri::command]
pub async fn ai_disconnect_provider_auth(
    _app_handle: AppHandle,
    pool: State<'_, DbPool>,
    provider_id: String,
) -> CommandResult<crate::db::models::ProviderConfig> {
    let pool = get_pool(&pool).await?;
    match get_provider_type(&pool, &provider_id).await?.as_str() {
        "chatgpt" => chatgpt::disconnect_auth(&pool, &provider_id)
            .await
            .map_err(command_error),
        "copilot" => Err(command_error("GitHub Copilot account switching is not available in Macro yet. Use Copilot CLI to switch accounts.".to_string())),
        provider_type => Err(command_error(format!(
                "Provider auth disconnect is not supported for {}.",
                provider_type
            ))),
    }
}

#[tauri::command]
pub async fn ai_sync_provider_models(
    app_handle: AppHandle,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    provider_id: String,
) -> CommandResult<Vec<crate::db::models::AiModel>> {
    let pool = get_pool(&pool).await?;
    match get_provider_type(&pool, &provider_id).await?.as_str() {
        "chatgpt" => chatgpt::sync_models(&pool, &provider_id)
            .await
            .map_err(command_error),
        "copilot" => copilot::sync_models(&app_handle, &pool, ai_state.inner(), &provider_id)
            .await
            .map_err(command_error),
        provider_type => Err(command_error(format!(
            "Model sync is not supported for {}.",
            provider_type
        ))),
    }
}

#[tauri::command]
pub(crate) async fn ai_stream_chat(
    app_handle: AppHandle,
    webview: tauri::Webview,
    admission_runtime: State<'_, crate::db::chat_admission::runtime::ChatAdmissionRuntime>,
    admission: crate::ai::provider_work::ProviderAdmission,
    pool: State<'_, DbPool>,
    ai_state: State<'_, AiState>,
    request: AiChatRequest,
) -> CommandResult<()> {
    validate_request_id(&request.request_id)?;
    let reservation = ai_state
        .reserve_stream(request.request_id.clone())
        .map_err(command_error)?;
    let pool = get_pool(&pool).await?;
    let work = std::sync::Arc::new(
        crate::ai::provider_work::ProviderWork::admit(
            &pool,
            admission_runtime.inner(),
            webview.label(),
            admission,
            request.conversation_id.as_deref(),
            &request.request_id,
        )
        .await
        .map_err(command_error)?,
    );
    let provider_type = match get_provider_type(&pool, &request.provider_id).await {
        Ok(provider_type) => provider_type,
        Err(error) => {
            work.settle(&Err(error.message.clone()))
                .await
                .map_err(command_error)?;
            return Err(error);
        }
    };
    match provider_type.as_str() {
        "chatgpt" => chatgpt::stream_chat(app_handle, pool, request, reservation, work)
            .await
            .map_err(command_error),
        "copilot" => copilot::stream_chat(
            app_handle,
            pool,
            ai_state.inner().clone(),
            request,
            reservation,
            work,
        )
        .await
        .map_err(command_error),
        "openai" | "openrouter" | "ollama" | "lmstudio" => {
            openai_compatible::stream_chat(app_handle, pool, request, reservation, work)
                .await
                .map_err(command_error)
        }
        provider_type => {
            let message = format!("Native streaming is not supported for {}.", provider_type);
            work.settle(&Err(message.clone()))
                .await
                .map_err(command_error)?;
            Err(command_error(message))
        }
    }
}

#[tauri::command]
pub async fn ai_cancel_stream(
    ai_state: State<'_, AiState>,
    request_id: String,
) -> CommandResult<()> {
    validate_request_id(&request_id)?;
    copilot::cancel_stream(ai_state.inner(), &request_id)
        .await
        .map_err(command_error)
}

#[tauri::command]
pub async fn ai_submit_tool_result(
    ai_state: State<'_, AiState>,
    request: copilot::CopilotToolResultRequest,
) -> CommandResult<()> {
    validate_request_id(&request.request_id)?;
    copilot::submit_tool_result(ai_state.inner(), request)
        .await
        .map_err(command_error)
}

#[cfg(test)]
mod tests {
    use super::validate_request_id;

    #[test]
    fn request_id_validation_allows_generated_ids_and_rejects_path_segments() {
        assert!(validate_request_id("550e8400-e29b-41d4-a716-446655440000").is_ok());
        assert!(validate_request_id("req_123.v1").is_ok());
        assert!(validate_request_id("../outside").is_err());
        assert!(validate_request_id("nested/request").is_err());
        assert!(validate_request_id("\\\\outside").is_err());
        assert!(validate_request_id("").is_err());
    }
}
