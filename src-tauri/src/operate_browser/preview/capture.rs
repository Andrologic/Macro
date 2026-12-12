//! Capture only the child webview's visible pixels. Never use a desktop,
//! application-window or screen-recording API.
use tauri::{webview::PlatformWebview, Webview};
use tokio::sync::mpsc;

const LIMIT: usize = 12 * 1024 * 1024;
type Reply = mpsc::Sender<Option<Vec<u8>>>;

pub(super) async fn png(view: &Webview) -> Result<Vec<u8>, String> {
    let (tx, mut rx) = mpsc::channel(1);
    view.with_webview(move |native| start(native, tx))
        .map_err(|e| e.to_string())?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await;
    result
        .ok()
        .flatten()
        .flatten()
        .filter(|data| data.len() <= LIMIT && data.starts_with(b"\x89PNG\r\n\x1a\n"))
        .ok_or_else(|| "Preview capture unavailable".into())
}

#[cfg(target_os = "linux")]
fn start(native: PlatformWebview, tx: Reply) {
    use webkit2gtk::{gio, SnapshotOptions, SnapshotRegion, WebViewExt};
    native.inner().snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::NONE,
        None::<&gio::Cancellable>,
        move |result| {
            let _ = tx.try_send(result.ok().and_then(|surface| {
                let mut bytes = Vec::new();
                surface.write_to_png(&mut bytes).ok()?;
                Some(bytes)
            }));
        },
    );
}

#[cfg(target_os = "macos")]
fn start(native: PlatformWebview, tx: Reply) {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    // SAFETY: Tauri calls this on the UI thread. The completion block copies
    // the encoded bytes while WebKit still owns its image and error objects.
    unsafe {
        let view = &*native.inner().cast::<objc2_web_kit::WKWebView>();
        let complete = block2::RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            let _ = tx.try_send(image.as_ref().and_then(|image| {
                let tiff = image.TIFFRepresentation()?;
                let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)?;
                Some(
                    bitmap
                        .representationUsingType_properties(
                            NSBitmapImageFileType::PNG,
                            &NSDictionary::new(),
                        )?
                        .to_vec(),
                )
            }));
        });
        view.takeSnapshotWithConfiguration_completionHandler(None, &complete);
    }
}

#[cfg(windows)]
fn start(native: PlatformWebview, tx: Reply) {
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::UI::Shell::{IStream_Read, IStream_Reset, IStream_Size, SHCreateMemStream};
    // SAFETY: WebView2 owns the callback on its UI thread. The cloned stream
    // remains live until completion and the buffer is sized before the read.
    unsafe {
        let Ok(view) = native.controller().CoreWebView2() else {
            return;
        };
        let Some(stream) = SHCreateMemStream(None) else {
            return;
        };
        let result = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            let png = (|| {
                status.ok()?;
                let size = IStream_Size(&result).ok()?;
                if size > LIMIT as u64 {
                    return None;
                }
                let mut bytes = vec![0u8; size as usize];
                IStream_Reset(&result).ok()?;
                IStream_Read(&result, bytes.as_mut_ptr().cast(), size as u32).ok()?;
                Some(bytes)
            })();
            let _ = tx.try_send(png);
            Ok(())
        }));
        let _ = view.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        );
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn start(_: PlatformWebview, _: Reply) {}
