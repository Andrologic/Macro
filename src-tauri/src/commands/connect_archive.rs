//! Local archive reads only. No F decision or transfer admission is exposed.
use super::{CommandResult, DbPool};
use crate::{
    config::ConfigManager,
    db::{
        chat_admission::runtime::ChatAdmissionRuntime,
        connect_transfer::{
            reader_runtime::{ArchiveReaderRuntime, RetainedReply},
            reader_types::*,
        },
    },
};
use tauri::{State, Webview};

#[tauri::command]
pub(crate) async fn connect_archive_open(
    pool: State<'_, DbPool>,
    manager: State<'_, ConfigManager>,
    reader: State<'_, ArchiveReaderRuntime>,
    admission: State<'_, ChatAdmissionRuntime>,
    webview: Webview,
    input: ArchiveOpenInput,
) -> CommandResult<ArchiveReadHandle> {
    let page = admission.current_page(webview.label());
    reader
        .open(&pool, &manager, webview.label(), &page, input)
        .await
        .map_err(Into::into)
}
#[tauri::command]
pub(crate) async fn connect_archive_page(
    reader: State<'_, ArchiveReaderRuntime>,
    admission: State<'_, ChatAdmissionRuntime>,
    webview: Webview,
    input: ArchivePageInput,
) -> CommandResult<RetainedReply<ArchivePage>> {
    reader
        .page(
            webview.label(),
            &admission.current_page(webview.label()),
            input,
        )
        .await
        .map_err(Into::into)
}
#[tauri::command]
pub(crate) async fn connect_archive_materialize(
    reader: State<'_, ArchiveReaderRuntime>,
    admission: State<'_, ChatAdmissionRuntime>,
    webview: Webview,
    input: ArchiveMaterializeInput,
) -> CommandResult<RetainedReply<ArchiveBacking>> {
    reader
        .materialize(
            webview.label(),
            &admission.current_page(webview.label()),
            input,
        )
        .await
        .map_err(Into::into)
}
#[tauri::command]
pub(crate) fn connect_archive_release(
    reader: State<'_, ArchiveReaderRuntime>,
    admission: State<'_, ChatAdmissionRuntime>,
    webview: Webview,
    input: ArchiveReleaseInput,
) -> CommandResult<()> {
    reader
        .release(
            webview.label(),
            &admission.current_page(webview.label()),
            input,
        )
        .map_err(Into::into)
}
