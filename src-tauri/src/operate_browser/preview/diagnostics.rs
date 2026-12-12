use super::{browser_view, evaluate, Target, PAGE_SCRIPT, UNAVAILABLE};
use serde::{Deserialize, Serialize};
use tauri::{Url, Webview};
use uuid::Uuid;

const SCRIPT: &str = include_str!("diagnostics.js");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Start,
    Read,
    Stop,
}

// Untrusted page output must pass an entirely numeric / closed-enum schema
// before it can enter the main view. No arbitrary console text crosses IPC.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Report {
    response_ms: u32,
    ready_ms: u32,
    counts: Counts,
    events: Vec<Event>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    warn: u32,
    error: u32,
    exception: u32,
    rejection: u32,
    resource: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    kind: Kind,
    at: u32,
    line: u32,
    column: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Warn,
    Error,
    Exception,
    Rejection,
    Resource,
}

fn parse(result: &str) -> Result<Report, String> {
    if result.len() > 4096 {
        return Err(UNAVAILABLE.into());
    }
    let report: Report = serde_json::from_str(result).map_err(|_| UNAVAILABLE)?;
    if report.events.len() > 16 {
        return Err(UNAVAILABLE.into());
    }
    Ok(report)
}

fn stop(view: &Webview, id: Uuid) {
    let _ = view.eval(format!("window.__macroPreviewDiagnostics?.stop?.('{id}')"));
}

#[tauri::command]
pub(crate) async fn operate_browser_diagnostics(
    caller: Webview,
    label: String,
    url: Url,
    id: Uuid,
    action: Action,
) -> Result<Option<Report>, String> {
    if matches!(action, Action::Stop) {
        stop(&browser_view(&caller, &label)?, id);
        return Ok(None);
    }
    let target = Target::open(&caller, &label, url)?;
    let start = matches!(action, Action::Start);
    let check = serde_json::json!({ "location": target.url, "check": true });
    let script = format!("{PAGE_SCRIPT}({check}) === true ? {SCRIPT}('{id}', {start}) : null");
    let result = evaluate(&target.view, script).await.and_then(|value| {
        target.verify()?;
        parse(&value)
    });
    if result.is_err() {
        stop(&target.view, id);
    }
    result.map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn diagnostic_reports_carry_only_bounded_numeric_data_and_known_categories() {
        let event = json!({"kind":"exception","at":100,"line":28,"column":3});
        let mut report = json!({
            "responseMs": 20, "readyMs": 150,
            "counts": {"warn":0, "error":1, "exception":1, "rejection":0, "resource":0},
            "events": [event.clone()],
        });
        assert!(parse(&report.to_string()).is_ok());
        report["events"][0]["message"] = json!("unreviewed");
        assert!(parse(&report.to_string()).is_err());
        report["events"] = json!([event.clone()]);
        report["events"][0]["kind"] = json!("other");
        assert!(parse(&report.to_string()).is_err());
        report["events"] = json!(vec![event; 17]);
        assert!(parse(&report.to_string()).is_err());
    }
}
