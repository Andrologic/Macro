//! One human-approved Chrome tab at a time. This channel has no browser
//! automation, input, cookie, storage, screenshot or arbitrary script commands.
pub(crate) mod host;
pub(crate) mod install;

use super::{allowed_url, check_caller};
use serde::{Deserialize, Serialize};
use std::{io, sync::Mutex, time::Duration};
use tauri::{Emitter, Manager, State, Url, Webview};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
    time::timeout,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const PAIR_TIME: Duration = Duration::from_secs(120);
const LINK_TIME: Duration = Duration::from_secs(30 * 60);

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Connect {
        version: u8,
        code: String,
        origin: String,
    },
    Selection {
        tag: String,
        text: String,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum LinkEvent {
    Proposed { origin: String },
    Connected,
    Selection { tag: String, text: String },
    Closed,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Control {
    Confirm,
    Focus,
    Disconnect,
}

struct Pending {
    id: Uuid,
    task: String,
    label: String,
    cancel: CancellationToken,
    commands: mpsc::Sender<Control>,
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[derive(Default)]
pub(crate) struct ChromeLink(Mutex<Option<Pending>>);

impl ChromeLink {
    pub(crate) fn disconnect(&self) {
        if let Ok(mut link) = self.0.lock() {
            *link = None;
        }
    }

    fn finish(&self, id: Uuid) {
        if let Ok(mut link) = self.0.lock() {
            if link.as_ref().is_some_and(|active| active.id == id) {
                *link = None;
            }
        }
    }

    fn control(&self, id: Uuid, task: &str, label: &str, action: Control) -> Result<(), String> {
        let mut link = self.0.lock().map_err(|_| "Chrome unavailable")?;
        let Some(active) = link
            .as_ref()
            .filter(|link| link.id == id && link.task == task && link.label == label)
        else {
            return Err("Chrome link expired".into());
        };
        if matches!(action, Control::Disconnect) {
            *link = None;
        } else {
            active
                .commands
                .try_send(action)
                .map_err(|_| "Chrome unavailable")?;
        }
        Ok(())
    }
}

async fn message(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Request> {
    Ok(serde_json::from_slice(&host::read(reader).await?)?)
}

async fn exchange(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    code: &str,
    app_url: Option<Url>,
    dev_url: Option<Url>,
    mut controls: mpsc::Receiver<Control>,
    notify: impl Fn(LinkEvent),
) -> io::Result<()> {
    let (mut reader, mut writer) = tokio::io::split(stream);
    let invalid = io::ErrorKind::InvalidData;
    let Request::Connect {
        version: 1,
        code: received,
        origin,
    } = timeout(PAIR_TIME, message(&mut reader))
        .await
        .map_err(|_| invalid)??
    else {
        return Err(invalid.into());
    };
    let url = Url::parse(&origin).map_err(|_| invalid)?;
    if received != code
        || url.origin().ascii_serialization() != origin
        || !allowed_url(&url, app_url.as_ref())
        || !allowed_url(&url, dev_url.as_ref())
    {
        return Err(invalid.into());
    }

    notify(LinkEvent::Proposed { origin });
    // Before confirmation even a single byte of page content ends the link.
    let mut early = [0];
    tokio::select! {
        biased;
        _ = tokio::io::AsyncReadExt::read(&mut reader, &mut early) => return Err(invalid.into()),
        _ = tokio::time::sleep(PAIR_TIME) => return Ok(()),
        action = controls.recv() => if !matches!(action, Some(Control::Confirm)) { return Ok(()); },
    }
    host::write(&mut writer, br#"{"kind":"connected","version":1}"#).await?;
    notify(LinkEvent::Connected);
    let inbound = async {
        loop {
            let Request::Selection { tag, text } = message(&mut reader).await? else {
                return Err(invalid.into());
            };
            if tag.is_empty()
                || tag.len() > 32
                || !tag
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
                || text.chars().count() > 300
                || text.chars().any(|c| {
                    c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                })
            {
                return Err(invalid.into());
            }
            notify(LinkEvent::Selection { tag, text });
        }
    };
    let outbound = async {
        while let Some(action) = controls.recv().await {
            if matches!(action, Control::Focus) {
                host::write(&mut writer, br#"{"kind":"focus"}"#).await?;
            }
        }
        Ok(())
    };
    // A focus request must never cancel a partially read frame.
    tokio::select! { result = inbound => result, result = outbound => result }
}

#[tauri::command]
pub(crate) async fn operate_chrome_pair(
    caller: Webview,
    link: State<'_, ChromeLink>,
    id: Uuid,
    task: String,
    label: String,
) -> Result<String, String> {
    check_caller(&caller, &label)?;
    if task.is_empty() || task.len() > 2048 {
        return Err("Invalid task".into());
    }
    let code = Uuid::new_v4().simple().to_string()[..12].to_owned();
    let listener = host::Listener::bind(&code).map_err(|_| "Cannot open the local Chrome link")?;
    let (commands, controls) = mpsc::channel(4);
    let cancel = CancellationToken::new();
    *link.0.lock().map_err(|_| "Chrome unavailable")? = Some(Pending {
        id,
        task,
        label,
        commands,
        cancel: cancel.clone(),
    });
    let matching = code.clone();
    tauri::async_runtime::spawn(async move {
        let topic = format!("operate-chrome-{id}");
        let notify = |event| {
            let _ = caller.emit_to("main", &topic, event);
        };
        let session = async {
            let Ok(Ok(stream)) = timeout(PAIR_TIME, listener.accept()).await else {
                return;
            };
            let _ = timeout(
                LINK_TIME,
                exchange(
                    stream,
                    &matching,
                    caller.url().ok(),
                    caller.config().build.dev_url.clone(),
                    controls,
                    notify,
                ),
            )
            .await;
        };
        tokio::select! { _ = cancel.cancelled() => {}, _ = session => {} }
        caller.state::<ChromeLink>().finish(id);
        notify(LinkEvent::Closed);
    });
    Ok(code)
}

#[tauri::command]
pub(crate) async fn operate_chrome_control(
    caller: Webview,
    link: State<'_, ChromeLink>,
    id: Uuid,
    task: String,
    label: String,
    action: Control,
) -> Result<(), String> {
    check_caller(&caller, &label)?;
    link.control(id, &task, &label, action)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CODE: &str = "123456abcdef";
    const CONNECT: &[u8] =
        br#"{"kind":"connect","version":1,"code":"123456abcdef","origin":"https://example.test"}"#;
    const SELECTION: &[u8] = br#"{"kind":"selection","tag":"h2","text":"Settings"}"#;

    #[test]
    fn only_the_owning_task_and_tab_can_confirm_or_revoke_a_link() {
        let link = ChromeLink::default();
        let id = Uuid::new_v4();
        let cancel = CancellationToken::new();
        let (commands, mut controls) = mpsc::channel(1);
        *link.0.lock().unwrap() = Some(Pending {
            id,
            task: "task".into(),
            label: "tab".into(),
            cancel: cancel.clone(),
            commands,
        });
        assert!(link.control(id, "other", "tab", Control::Confirm).is_err());
        assert!(link
            .control(id, "task", "other", Control::Disconnect)
            .is_err());
        link.finish(Uuid::new_v4());
        assert!(!cancel.is_cancelled());
        link.control(id, "task", "tab", Control::Confirm).unwrap();
        assert!(matches!(controls.try_recv(), Ok(Control::Confirm)));
        link.control(id, "task", "tab", Control::Disconnect)
            .unwrap();
        assert!(cancel.is_cancelled());
        assert!(link.control(id, "task", "tab", Control::Focus).is_err());
    }

    #[tokio::test]
    async fn rejects_urls_extra_fields_and_content_before_confirmation() {
        for hello in [
            json!({"kind":"connect","version":2,"code":CODE,"origin":"https://example.test"}),
            json!({"kind":"connect","version":1,"code":"wrong","origin":"https://example.test"}),
            json!({"kind":"connect","version":1,"code":CODE,"origin":"https://example.test/path?example=1"}),
            json!({"kind":"connect","version":1,"code":CODE,"origin":"https://example.test","title":"extra"}),
            json!({"kind":"connect","version":1,"code":CODE,"origin":"file:///tmp"}),
        ] {
            let (mut client, stream) = tokio::io::duplex(8192);
            let (_tx, rx) = mpsc::channel(1);
            host::write(&mut client, hello.to_string().as_bytes())
                .await
                .unwrap();
            assert!(
                exchange(stream, CODE, None, None, rx, |_| panic!("unexpected event"))
                    .await
                    .is_err()
            );
        }
        let (mut client, stream) = tokio::io::duplex(8192);
        let (_tx, rx) = mpsc::channel(1);
        host::write(&mut client, CONNECT).await.unwrap();
        host::write(&mut client, SELECTION).await.unwrap();
        assert!(exchange(stream, CODE, None, None, rx, |event| {
            assert!(matches!(event, LinkEvent::Proposed { .. }));
        })
        .await
        .is_err());
    }

    #[tokio::test]
    async fn accepts_a_reviewed_excerpt_and_can_focus_the_confirmed_tab() {
        let (mut client, stream) = tokio::io::duplex(8192);
        let (tx, rx) = mpsc::channel(2);
        let (notify, mut events) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move {
            exchange(stream, CODE, None, None, rx, |event| {
                notify.send(event).unwrap()
            })
            .await
        });
        host::write(&mut client, CONNECT).await.unwrap();
        assert!(matches!(
            events.recv().await,
            Some(LinkEvent::Proposed { .. })
        ));
        tx.send(Control::Confirm).await.unwrap();
        assert!(matches!(events.recv().await, Some(LinkEvent::Connected)));
        assert_eq!(
            host::read(&mut client).await.unwrap(),
            br#"{"kind":"connected","version":1}"#
        );
        tx.send(Control::Focus).await.unwrap();
        assert_eq!(
            host::read(&mut client).await.unwrap(),
            br#"{"kind":"focus"}"#
        );
        host::write(&mut client, SELECTION).await.unwrap();
        assert!(
            matches!(events.recv().await, Some(LinkEvent::Selection{tag, text}) if tag=="h2" && text=="Settings")
        );
        drop(tx);
        worker.await.unwrap().unwrap();
    }
}
