//! Real WebKit regression check. MockRuntime cannot reproduce native child
//! allocation, window reparenting, or binary IPC responses.
use super::{gtk_layout, preview, profiles};
use std::{sync::mpsc, time::Duration};
use tauri::{test, State, WebviewUrl, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FIXTURE: &str = concat!(
    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n",
    "<!doctype html><h1>Preview</h1>",
    "<button type=button onclick=\"this.innerText='Updated'\">Change</button>"
);

#[tauri::command]
fn finish_browser_test(sender: State<'_, mpsc::Sender<String>>, failure: String) {
    let _ = sender.send(failure);
}

#[test]
#[ignore = "Requires an isolated display and WebKitGTK. See DEVELOPMENT.md."]
fn webkit_operate_round_trip() {
    // Serve only the fixture. The shell uses localhost and the page uses
    // 127.0.0.1 so they have distinct origins even on a single port.
    let listener =
        tauri::async_runtime::block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tauri::async_runtime::spawn(async move {
        while let Ok((mut peer, _)) = listener.accept().await {
            tauri::async_runtime::spawn(async move {
                let mut buf = [0; 2048];
                let _ = tokio::time::timeout(Duration::from_secs(2), peer.read(&mut buf)).await;
                let _ = peer.write_all(FIXTURE.as_bytes()).await;
            });
        }
    });
    let shell = format!("http://localhost:{port}/")
        .parse::<tauri::Url>()
        .unwrap();
    let mut context = test::mock_context(test::noop_assets());
    context.config_mut().identifier = "com.macro.operate.test".into();
    context.config_mut().build.dev_url = Some(shell.clone());
    let (sender, receiver) = mpsc::channel::<String>();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(sender)
        .manage(preview::Previews::default())
        .manage(preview::recording::Review::default())
        .manage(profiles::Profiles::default())
        .on_page_load(|view, payload| super::on_page_load(view, payload.event()))
        .invoke_handler(crate::local_backup::guard_profile_commands(
            tauri::generate_handler![
                crate::window_scale_factor,
                super::operate_browser_sync,
                super::operate_browser_close,
                super::detached::operate_browser_focus,
                preview::operate_browser_capture,
                preview::access::operate_browser_grant,
                preview::access::operate_browser_observe,
                preview::access::operate_browser_act,
                preview::access::operate_browser_revoke,
                preview::recording::operate_browser_record,
                preview::recording::operate_browser_finish_recording,
                finish_browser_test,
            ],
        ))
        .setup(move |app| {
            gtk_layout::check_allocations();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(shell.clone()))
                .incognito(true)
                .inner_size(800., 600.)
                .on_page_load(move |view, event| {
                    if event.event() == tauri::webview::PageLoadEvent::Finished
                        && event.url() == &shell
                    {
                        view.eval(include_str!("desktop_test.js")).unwrap();
                    }
                })
                .build()?;
            Ok(())
        })
        .build(context)
        .unwrap();
    let handle = app.handle().clone();
    let verifier = std::thread::spawn(move || {
        let result = receiver.recv_timeout(Duration::from_secs(30));
        handle.exit(0);
        result
    });
    app.run_return(|_, _| {});
    server.abort();
    let failure = verifier
        .join()
        .unwrap()
        .expect("WebKit did not report a result");
    assert!(failure.is_empty(), "{failure}");
}
