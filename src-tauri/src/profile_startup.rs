//! Open the desktop profile or keep the shell available to report a startup failure.
use serde::Serialize;
use std::{fs, io, path::Path};
use tauri::Manager;

/// A legacy journal means a previous version may have replaced only part of
/// the profile. Never open it for writing or attempt to replay the journal.
/// A scheduled request alone has not changed the profile and is inert.
pub(crate) fn interrupted_restore(data: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(data.join("local-backup/restoring.json")) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

pub(crate) fn prepare(data: &Path) -> Result<(), String> {
    if interrupted_restore(data).map_err(|error| error.to_string())? {
        return Err("A previous version interrupted a profile restore. The profile was left untouched. Keep the profile and its recovery files together for recovery with a compatible version.".into());
    }
    crate::fs::profile::create_private_root(data).map_err(|error| error.to_string())?;
    let data = data.canonicalize().map_err(|error| error.to_string())?;
    crate::secrets::init(&data).map_err(|error| error.to_string())?;
    if let Err(error) =
        crate::architect_library::storage::Storage::new(&data).reclaim_inspection_staging()
    {
        tracing::warn!(%error, "Could not reclaim Architect inspection staging");
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRecovery {
    pub(crate) diagnostics: String,
}

impl ProfileRecovery {
    pub(crate) fn startup_step<T>(
        context: &str,
        result: std::result::Result<T, impl std::fmt::Display>,
    ) -> std::result::Result<T, Self> {
        result.map_err(|error| {
            let diagnostics = format!("{context}: {error}");
            tracing::error!(%diagnostics, "Profile startup failed");
            Self { diagnostics }
        })
    }
}

#[derive(Default)]
pub(crate) struct StartupRecovery(pub(crate) Option<ProfileRecovery>);

pub(crate) fn guard_profile_commands<R: tauri::Runtime>(
    dispatch: impl Fn(tauri::ipc::Invoke<R>) -> bool,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool {
    move |invoke| {
        let webview = invoke.message.webview();
        if crate::operate_browser::is_browser_view(webview.label()) {
            invoke
                .resolver
                .reject("Operate browser views have no Macro IPC access");
            return true;
        }
        if webview
            .try_state::<StartupRecovery>()
            .is_some_and(|state| state.0.is_some())
            && !matches!(
                invoke.message.command(),
                "profile_startup_recovery"
                    | "profile_recovery_retry"
                    | "show_main_window"
                    | "window_close"
                    | "window_minimize"
            )
        {
            invoke.resolver.reject("Profile recovery is required");
            return true;
        }
        dispatch(invoke)
    }
}

#[tauri::command]
pub(crate) fn profile_startup_recovery(
    state: tauri::State<'_, StartupRecovery>,
) -> Option<ProfileRecovery> {
    state.0.clone()
}

#[tauri::command]
pub(crate) fn profile_recovery_retry(
    app: tauri::AppHandle,
    state: tauri::State<'_, StartupRecovery>,
) -> Result<(), String> {
    if state.0.is_none() {
        return Err("Profile recovery is not active".into());
    }
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_operations_do_not_block_the_profile_or_updater() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().join("local-backup");
        fs::create_dir(&dir).unwrap();
        for operation in ["export", "restore"] {
            let request =
                serde_json::json!({"operation": operation, "path": "archive.json", "browser": {}})
                    .to_string();
            fs::write(dir.join("request.json"), &request).unwrap();
            assert!(!interrupted_restore(data.path()).unwrap());
            assert!(crate::app_updates::target_matches_persisted_channel(
                data.path(),
                "stable-linux-x86_64",
                "linux-x86_64"
            )
            .unwrap());
            assert_eq!(
                fs::read_to_string(dir.join("request.json")).unwrap(),
                request
            );
        }
    }

    #[test]
    fn interrupted_legacy_restore_blocks_writes_even_with_an_unreadable_journal() {
        let data = tempfile::tempdir().unwrap();
        let dir = data.path().join("local-backup");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("restoring.json"), b"unfinished").unwrap();
        fs::write(data.path().join("macro.db"), b"original").unwrap();
        assert!(prepare(data.path()).is_err());
        assert!(!crate::app_updates::target_matches_persisted_channel(
            data.path(),
            "stable-linux-x86_64",
            "linux-x86_64"
        )
        .unwrap());
        assert_eq!(fs::read(dir.join("restoring.json")).unwrap(), b"unfinished");
        assert_eq!(fs::read(data.path().join("macro.db")).unwrap(), b"original");
        assert_eq!(fs::read_dir(data.path()).unwrap().count(), 2);
    }
}
