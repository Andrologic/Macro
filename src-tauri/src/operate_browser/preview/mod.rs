pub(crate) mod access;
mod capture;
pub(crate) mod diagnostics;
pub(crate) mod recording;

use super::{allowed_url, browser_view, evaluate, local_preview};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};
use tauri::{Manager, Url, Webview};
use uuid::Uuid;

const PAGE_SCRIPT: &str = include_str!("page.js");
const UNAVAILABLE: &str = "Local preview is unavailable or private";

/// The document id is rotated even for a reload to the exact same URL.
#[derive(Default)]
pub(crate) struct Previews(Mutex<HashMap<String, Page>>);

struct Page {
    id: Uuid,
    grant: Option<access::Grant>,
    recording: Option<recording::Take>,
}

impl Page {
    fn new() -> Self {
        Self {
            id: Uuid::new_v4(),
            grant: None,
            recording: None,
        }
    }
}

impl Previews {
    pub(super) fn show(&self, label: &str) {
        if let Ok(mut pages) = self.0.lock() {
            pages.entry(label.to_owned()).or_insert_with(Page::new);
        }
    }

    pub(super) fn navigate(&self, label: &str) {
        if let Ok(mut pages) = self.0.lock() {
            if let Some(page) = pages.get_mut(label) {
                *page = Page::new();
            }
        }
    }

    pub(super) fn hide(&self, label: &str) {
        if let Ok(mut pages) = self.0.lock() {
            pages.remove(label);
        }
    }

    fn document(&self, label: &str) -> Result<Uuid, String> {
        self.0
            .lock()
            .ok()
            .and_then(|pages| pages.get(label).map(|p| p.id))
            .ok_or_else(|| UNAVAILABLE.into())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Element {
    #[serde(default, skip_serializing)]
    control: Option<u32>,
    tag: String,
    text: String,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    width: u32,
    height: u32,
    elements: Vec<Element>,
}

impl Snapshot {
    fn parse(value: &str) -> Result<Self, String> {
        let value: Self = serde_json::from_str(value).map_err(|_| UNAVAILABLE)?;
        if !value.valid() {
            return Err(UNAVAILABLE.into());
        }
        Ok(value)
    }

    fn valid(&self) -> bool {
        (1..=32768).contains(&self.width)
            && (1..=32768).contains(&self.height)
            && self.elements.len() <= 100
            && self.elements.iter().all(|e| {
                e.w > 0
                    && e.h > 0
                    && e.x.saturating_add(e.w) <= self.width
                    && e.y.saturating_add(e.h) <= self.height
                    && !e.tag.is_empty()
                    && e.tag.len() <= 32
                    && e.tag
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    && e.text.chars().count() <= 180
                    && !e.text.chars().any(char::is_control)
            })
    }
}

#[derive(Serialize)]
pub(crate) struct Capture {
    origin: String,
    png: String,
    snapshot: Snapshot,
}

struct Target {
    view: Webview,
    url: Url,
    document: Uuid,
}

impl Target {
    fn open(caller: &Webview, label: &str, url: Url) -> Result<Self, String> {
        let view = browser_view(caller, label)?;
        view.state::<super::profiles::Profiles>()
            .check(label, None)?;
        if !local_preview(&url)
            || !allowed_url(&url, caller.url().ok().as_ref())
            || !allowed_url(&url, caller.config().build.dev_url.as_ref())
        {
            return Err(UNAVAILABLE.into());
        }
        let document = view.state::<Previews>().document(label)?;
        let target = Self {
            view,
            url,
            document,
        };
        target.verify()?;
        Ok(target)
    }

    fn verify(&self) -> Result<(), String> {
        if self.view.state::<Previews>().document(self.view.label())? != self.document
            || self.view.url().ok().as_ref() != Some(&self.url)
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    async fn run(&self, mut args: serde_json::Value) -> Result<String, String> {
        self.verify()?;
        args["location"] = serde_json::json!(self.url);
        let result = evaluate(&self.view, format!("{PAGE_SCRIPT}({args})")).await?;
        self.verify()?;
        if result.len() > 128 * 1024 || result == "null" {
            return Err(UNAVAILABLE.into());
        }
        Ok(result)
    }

    async fn snapshot(&self) -> Result<Snapshot, String> {
        Snapshot::parse(&self.run(serde_json::json!({})).await?)
    }
}

#[tauri::command]
pub(crate) async fn operate_browser_capture(
    caller: Webview,
    label: String,
    url: Url,
) -> Result<Capture, String> {
    let target = Target::open(&caller, &label, url)?;
    let snapshot = target.snapshot().await?;
    let png = capture::png(&target.view).await?;
    if target.run(serde_json::json!({ "check": true })).await? != "true" {
        return Err(UNAVAILABLE.into());
    }
    Ok(Capture {
        origin: target.url.origin().ascii_serialization(),
        png: STANDARD.encode(png),
        snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_visible_loopback_document_can_be_captured() {
        for (address, eligible) in [
            ("https://example.test", false),
            ("https://127.0.0.1.example.test", false),
            ("http://localhost:3000", true),
            ("http://[::1]:4000", true),
            ("https://127.1.2.3", true),
        ] {
            assert_eq!(local_preview(&address.parse().unwrap()), eligible);
        }
        let pages = Previews::default();
        assert!(pages.document("tab").is_err());
        pages.show("tab");
        let first = pages.document("tab").unwrap();
        pages.show("tab");
        assert_eq!(pages.document("tab").unwrap(), first);
        pages.navigate("tab");
        assert_ne!(pages.document("tab").unwrap(), first);
        pages.hide("tab");
        assert!(pages.document("tab").is_err());
    }
}
