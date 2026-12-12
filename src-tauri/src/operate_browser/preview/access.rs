//! A grant belongs to one visible, local document and one Operate task. Neither
//! the page nor the model receives the native grant id. The page has a separate
//! short-lived marker for trusted user input and DOM node identity.
use super::{browser_view, Element, Previews, Snapshot, Target, UNAVAILABLE};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tauri::{Manager, Url, Webview};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    Read,
    Interact,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope {
    label: String,
    task: String,
    id: Uuid,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Click { reference: Uuid },
    ScrollUp {},
    ScrollDown {},
}

pub(super) struct Grant {
    task: String,
    id: Uuid,
    url: Url,
    mode: Mode,
    until: Instant,
    marker: Uuid,
    controls: HashMap<Uuid, Element>,
}

#[derive(Serialize)]
pub(crate) struct Observation {
    origin: String,
    width: u32,
    height: u32,
    elements: Vec<Item>,
}

#[derive(Serialize)]
struct Item {
    #[serde(flatten)]
    element: Element,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference: Option<Uuid>,
}

impl Grant {
    fn new(task: String, url: Url, mode: Mode) -> Self {
        Self {
            task,
            url,
            mode,
            id: Uuid::new_v4(),
            marker: Uuid::new_v4(),
            until: Instant::now() + TTL,
            controls: HashMap::new(),
        }
    }

    fn matches(&self, scope: &Scope) -> bool {
        self.id == scope.id && self.task == scope.task
    }

    fn observed(&mut self, snapshot: Snapshot) -> Observation {
        self.controls.clear();
        let elements = snapshot
            .elements
            .into_iter()
            .map(|element| {
                let reference = if self.mode == Mode::Interact
                    && element.control.is_some()
                    && matches!(element.tag.as_str(), "button" | "summary" | "a")
                    && !element.text.is_empty()
                {
                    let key = Uuid::new_v4();
                    self.controls.insert(key, element.clone());
                    Some(key)
                } else {
                    None
                };
                Item { element, reference }
            })
            .collect();
        Observation {
            origin: self.url.origin().ascii_serialization(),
            width: snapshot.width,
            height: snapshot.height,
            elements,
        }
    }

    fn take_action(&mut self, action: Action) -> Result<serde_json::Value, String> {
        if self.mode != Mode::Interact {
            return Err(UNAVAILABLE.into());
        }
        let mut controls = std::mem::take(&mut self.controls);
        let mut args = json!({ "marker": self.marker });
        match action {
            Action::Click { reference } => {
                let element = controls.remove(&reference).ok_or(UNAVAILABLE)?;
                args["click"] = json!({ "index": element.control, "element": element });
            }
            Action::ScrollUp {} => args["scroll"] = json!(-1),
            Action::ScrollDown {} => args["scroll"] = json!(1),
        };
        Ok(args)
    }
}

impl Previews {
    fn set_grant(&self, label: &str, document: Uuid, grant: Grant) -> Result<(), String> {
        let mut pages = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let page = pages
            .get_mut(label)
            .filter(|page| page.id == document && page.recording.is_none())
            .ok_or(UNAVAILABLE)?;
        page.grant = Some(grant);
        Ok(())
    }

    fn with_grant<T>(&self, scope: &Scope, f: impl FnOnce(&mut Grant) -> T) -> Result<T, String> {
        let mut pages = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let grant = pages
            .get_mut(&scope.label)
            .and_then(|page| page.grant.as_mut())
            .filter(|grant| grant.matches(scope) && Instant::now() < grant.until)
            .ok_or(UNAVAILABLE)?;
        Ok(f(grant))
    }

    fn revoke(&self, scope: &Scope) -> Option<Uuid> {
        let mut pages = self.0.lock().ok()?;
        let page = pages.get_mut(&scope.label)?;
        if !page.grant.as_ref()?.matches(scope) {
            return None;
        }
        page.grant.take().map(|grant| grant.marker)
    }
}

fn stop(view: &Webview, scope: &Scope) {
    if let Some(marker) = view.state::<Previews>().revoke(scope) {
        let _ = view.eval(format!("window.__macroPreview?.stop?.('{marker}')"));
    }
}

#[tauri::command]
pub(crate) async fn operate_browser_grant(
    caller: Webview,
    label: String,
    task: String,
    url: Url,
    mode: Mode,
) -> Result<Uuid, String> {
    if task.trim().is_empty() || task.len() > 256 {
        return Err(UNAVAILABLE.into());
    }
    let target = Target::open(&caller, &label, url)?;
    let grant = Grant::new(task.clone(), target.url.clone(), mode);
    let scope = Scope {
        id: grant.id,
        task,
        label,
    };
    let args = json!({ "start": grant.marker, "ttl": TTL.as_millis() });
    let pages = target.view.state::<Previews>();
    pages.set_grant(&scope.label, target.document, grant)?;
    if target.run(args).await.as_deref() != Ok("true") || pages.with_grant(&scope, |_| ()).is_err()
    {
        stop(&target.view, &scope);
        return Err(UNAVAILABLE.into());
    }
    Ok(scope.id)
}

#[tauri::command]
pub(crate) fn operate_browser_revoke(caller: Webview, scope: Scope) -> Result<(), String> {
    super::super::check_caller(&caller, &scope.label)?;
    if let Some(view) = caller.get_webview(&scope.label) {
        stop(&view, &scope);
    }
    Ok(())
}

impl Target {
    fn granted(caller: &Webview, scope: &Scope) -> Result<Self, String> {
        let view = browser_view(caller, &scope.label)?;
        let url = view
            .state::<Previews>()
            .with_grant(scope, |g| g.url.clone())?;
        let target = Self::open(caller, &scope.label, url);
        if target.is_err() {
            stop(&view, scope);
        }
        target
    }

    async fn guarded(&self, scope: &Scope, args: serde_json::Value) -> Result<String, String> {
        let pages = self.view.state::<Previews>();
        pages.with_grant(scope, |_| ())?;
        let result = self.run(args).await;
        if result.is_err() {
            stop(&self.view, scope);
        }
        pages.with_grant(scope, |_| ())?;
        result
    }
}

#[tauri::command]
pub(crate) async fn operate_browser_agent_check(
    caller: Webview,
    scope: Scope,
) -> Result<(), String> {
    let target = Target::granted(&caller, &scope)?;
    let marker = target
        .view
        .state::<Previews>()
        .with_grant(&scope, |g| g.marker)?;
    if target
        .guarded(&scope, json!({ "marker": marker, "check": true }))
        .await?
        != "true"
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn operate_browser_observe(
    caller: Webview,
    scope: Scope,
) -> Result<Observation, String> {
    let target = Target::granted(&caller, &scope)?;
    let pages = target.view.state::<Previews>();
    let marker = pages.with_grant(&scope, |g| g.marker)?;
    let value = target.guarded(&scope, json!({ "marker": marker })).await?;
    let snapshot = Snapshot::parse(&value)?;
    pages.with_grant(&scope, |g| g.observed(snapshot))
}

#[tauri::command]
pub(crate) async fn operate_browser_act(
    caller: Webview,
    scope: Scope,
    action: Action,
) -> Result<(), String> {
    let target = Target::granted(&caller, &scope)?;
    let args = target
        .view
        .state::<Previews>()
        .with_grant(&scope, |g| g.take_action(action))??;
    if target.guarded(&scope, args).await? != "true" {
        return Err("The control changed. Observe the page again.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grant(mode: Mode) -> Grant {
        Grant::new(
            "one".into(),
            "http://localhost:3000/page?q=value".parse().unwrap(),
            mode,
        )
    }

    fn snapshot() -> Snapshot {
        Snapshot::parse(r#"{"width":400,"height":300,"elements":[{"tag":"button","text":"More","x":10,"y":12,"w":100,"h":50,"control":1}]}"#).unwrap()
    }

    #[test]
    fn a_grant_is_scoped_to_the_current_visible_document_task_and_time() {
        let pages = Previews::default();
        let label = "tab";
        pages.show(label);
        let doc = pages.document(label).unwrap();
        let initial = grant(Mode::Read);
        let mut scope = Scope {
            label: label.into(),
            task: "two".into(),
            id: initial.id,
        };
        pages.set_grant(label, doc, initial).unwrap();
        assert!(pages.with_grant(&scope, |_| ()).is_err());
        assert!(pages.revoke(&scope).is_none());
        scope.task = "one".into();
        pages
            .with_grant(&scope, |g| g.until = Instant::now())
            .unwrap();
        assert!(pages.with_grant(&scope, |_| ()).is_err());
        pages.navigate(label);
        assert!(pages.revoke(&scope).is_none());
        assert!(pages.set_grant(label, doc, grant(Mode::Read)).is_err());
        pages.hide(label);
        assert!(pages.with_grant(&scope, |_| ()).is_err());
    }

    #[test]
    fn only_interactive_observations_issue_one_use_references() {
        let mut read = grant(Mode::Read);
        assert!(read.observed(snapshot()).elements[0].reference.is_none());
        assert!(read.take_action(Action::ScrollUp {}).is_err());
        let mut interactive = grant(Mode::Interact);
        let old = interactive.observed(snapshot()).elements[0]
            .reference
            .unwrap();
        let observation = interactive.observed(snapshot());
        let serialized = serde_json::to_string(&observation).unwrap();
        for field in ["q=value", "control", "marker", "task"] {
            assert!(!serialized.contains(field));
        }
        assert!(interactive
            .take_action(Action::Click { reference: old })
            .is_err());
        let reference = interactive.observed(snapshot()).elements[0]
            .reference
            .unwrap();
        assert!(interactive.take_action(Action::Click { reference }).is_ok());
        assert!(interactive
            .take_action(Action::Click { reference })
            .is_err());
    }

    #[test]
    fn rejects_other_actions_and_malformed_snapshot_data() {
        for action in [
            json!({"kind":"click","selector":"button"}),
            json!({"kind":"scroll_up","script":"unexpected"}),
            json!({"kind":"type","text":"unexpected"}),
        ] {
            assert!(serde_json::from_value::<Action>(action).is_err());
        }
        let mut value = snapshot();
        value.elements[0].x = u32::MAX;
        assert!(!value.valid());
        value.elements[0].x = 0;
        value.elements[0].text = "a".repeat(181);
        assert!(!value.valid());
    }
}
