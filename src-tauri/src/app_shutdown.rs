//! Guarded native shutdown and payload-free lifecycle diagnostics.
use crate::{
    agsdl_host::HostState,
    ai::AiState,
    core::db_state::{DbPool, ShutdownStep},
};
use std::time::{Duration, Instant};
use tauri::{Manager, Webview};

static PREPARE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShutdownFailure {
    pub(crate) code: String,
    pub(crate) shutdown_started: bool,
}

pub(crate) struct Phase {
    name: &'static str,
    started: Instant,
    finished: bool,
}
impl Phase {
    pub(crate) fn begin(name: &'static str) -> Self {
        tracing::info!(event = "app_shutdown_phase", phase = name, state = "begin");
        Self {
            name,
            started: Instant::now(),
            finished: false,
        }
    }
    pub(crate) fn finish(mut self, succeeded: bool) {
        self.finished = true;
        tracing::info!(
            event = "app_shutdown_phase",
            phase = self.name,
            state = if succeeded { "returned" } else { "incomplete" },
            elapsed_ms = self.started.elapsed().as_millis() as u64
        );
    }
}

/// Returning from a phase is an ordering observation, not a physical receipt.
pub(crate) fn run_phase<T>(name: &'static str, operation: impl FnOnce() -> T) -> T {
    let phase = Phase::begin(name);
    let result = operation();
    phase.finish(true);
    result
}
impl Drop for Phase {
    fn drop(&mut self) {
        if !self.finished {
            tracing::warn!(
                event = "app_shutdown_phase",
                phase = self.name,
                state = "abandoned",
                elapsed_ms = self.started.elapsed().as_millis() as u64
            );
        }
    }
}

fn require_main(webview: &Webview) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("APP_SHUTDOWN_UNAVAILABLE".into())
    }
}

#[tauri::command]
pub(crate) async fn app_shutdown_active_runs(webview: Webview) -> Result<Vec<String>, String> {
    require_main(&webview)?;
    let phase = Phase::begin("activity_snapshot");
    let result = active_runs(&webview.state::<DbPool>(), &webview.state::<HostState>()).await;
    phase.finish(result.is_ok());
    result
}

async fn active_runs(db: &DbPool, host: &HostState) -> Result<Vec<String>, String> {
    match db.wait_until_ready().await {
        Ok(pool) => host
            .shutdown_active_runs(&pool)
            .await
            .map_err(|_| "APP_SHUTDOWN_UNAVAILABLE".into()),
        Err(_) if db.allow_shutdown_before_recovery(ShutdownStep::Snapshot) => Ok(Vec::new()),
        Err(_) => Err("APP_SHUTDOWN_UNAVAILABLE".into()),
    }
}

#[tauri::command]
pub(crate) async fn app_shutdown_prepare(
    webview: Webview,
    approved_runs: Vec<String>,
) -> Result<(), ShutdownFailure> {
    let host = webview.state::<HostState>();
    require_main(&webview).map_err(|code| ShutdownFailure {
        code,
        shutdown_started: host.shutdown_started(),
    })?;
    let _prepare = PREPARE.lock().await;
    let phase = Phase::begin("native_execution_retirement");
    let result = prepare(
        &webview.state::<DbPool>(),
        &host,
        &webview.state::<AiState>(),
        &approved_runs,
    )
    .await;
    phase.finish(result.is_ok());
    result.map_err(|code| ShutdownFailure {
        code,
        shutdown_started: host.shutdown_started(),
    })
}

async fn prepare(
    db: &DbPool,
    host: &HostState,
    ai: &AiState,
    approved_runs: &[String],
) -> Result<(), String> {
    let pool = match db.wait_until_ready().await {
        Ok(pool) => pool,
        Err(_) if db.allow_shutdown_before_recovery(ShutdownStep::Prepare) => return Ok(()),
        Err(_) => return Err("APP_SHUTDOWN_UNAVAILABLE".into()),
    };
    // The deadline bounds the caller only. Supervisors and physical owners
    // remain retained; an incomplete attempt can be retried through Quit.
    tokio::time::timeout(
        Duration::from_secs(10),
        host.prepare_shutdown(&pool, &ai.stream_tasks, approved_runs),
    )
    .await
    .map_err(|_| "APP_SHUTDOWN_PENDING".to_string())?
    .map_err(|error| error.code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn failed_open_allows_idle_shutdown_and_fences_database_retries() {
        let db = DbPool::default();
        let host = HostState::default();
        let ai = AiState::default();
        assert!(!db.begin_retry().await.unwrap());
        db.set_open_failed("storage unavailable").await;
        assert!(active_runs(&db, &host).await.unwrap().is_empty());

        // A snapshot does not commit shutdown. Another opening may still win.
        assert!(db.begin_retry().await.unwrap());
        assert!(!db.allow_shutdown_before_recovery(ShutdownStep::Prepare));
        db.set_open_failed("storage still unavailable").await;
        assert!(active_runs(&db, &host).await.unwrap().is_empty());
        prepare(&db, &host, &ai, &[]).await.unwrap();
        assert!(db.clone().begin_retry().await.is_err());
        assert!(db.wait_until_ready().await.is_err());
        prepare(&db, &host, &ai, &[]).await.unwrap();
    }

    #[tokio::test]
    async fn unknown_recovery_activity_blocks_shutdown_even_after_failed_retry() {
        let db = DbPool::default();
        let host = HostState::default();
        let ai = AiState::default();
        db.set_failed("recovery failed").await;
        assert_eq!(
            active_runs(&db, &host).await.unwrap_err(),
            "APP_SHUTDOWN_UNAVAILABLE"
        );
        assert!(db.begin_retry().await.unwrap());
        db.set_open_failed("storage unavailable").await;
        assert!(active_runs(&db, &host).await.is_err());
        assert_eq!(
            prepare(&db, &host, &ai, &[]).await.unwrap_err(),
            "APP_SHUTDOWN_UNAVAILABLE"
        );
        assert!(!host.shutdown_started());
        assert!(db.begin_retry().await.unwrap());
    }

    #[tokio::test]
    async fn unreadable_published_pool_cannot_reuse_an_idle_snapshot() {
        let db = DbPool::default();
        let host = HostState::default();
        db.set_open_failed("storage unavailable").await;
        assert!(active_runs(&db, &host).await.unwrap().is_empty());
        assert!(db.begin_retry().await.unwrap());
        let directory = tempfile::tempdir().unwrap();
        let pool = crate::db::create_pool(&directory.path().join("shutdown.db"))
            .await
            .unwrap();
        db.set_ready(pool.clone()).await.unwrap();
        pool.close().await;
        assert!(active_runs(&db, &host).await.is_err());
        assert!(prepare(&db, &host, &AiState::default(), &[]).await.is_err());
        assert!(!host.shutdown_started());
    }
}
