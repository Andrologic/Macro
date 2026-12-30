//! Daily report used both for a sealed Desktop publication and for launches.
use serde_json::json;
use std::fs;

pub fn archive() -> Vec<u8> {
    archive_for(json!({ "name": "demo/model" }))
}

/// The same report with another `model`, possibly without a name.
pub fn archive_for(model: serde_json::Value) -> Vec<u8> {
    archive_with(model, |_| {})
}

/// Exact summary shared by the two inference recipes.
#[allow(dead_code, reason = "shared by several test targets")]
pub fn order_count(model: serde_json::Value) -> Vec<u8> {
    archive_with(model, |project| {
        project["flow"]["steps"]["summarize"]["prompt"] = json!(
            "Report the orders. Call agsdl_submit_result with results.report equal to the order count followed by ' orders', using digits."
        );
    })
}

pub fn reviewed() -> Vec<u8> {
    archive_with(json!({"name":"demo/model"}), |project| {
        let flow = &mut project["flow"];
        flow.as_object_mut().unwrap().remove("input");
        flow["entry"] = json!("review");
        flow["steps"]["review"] = json!({
            "type":"approval", "title":"Préparer le rapport ?",
            "next":{"yes":"summarize", "no":[]}
        });
    })
}

/// The same report without input, whose agent also gets the server `orders`.
#[allow(dead_code, reason = "shared by several test targets")]
pub fn connected(destination: &str, rules: serde_json::Value) -> Vec<u8> {
    archive_with(json!({"name":"demo/model"}), |project| {
        project["flow"].as_object_mut().unwrap().remove("input");
        project["mcpServers"] = json!({ "orders": { "url": destination } });
        project["secrets"] = json!({ "file": "secrets.json" });
        let agent = &mut project["agents"]["analyst"];
        agent["mcpServers"] = json!(["orders"]);
        agent["permissions"] = json!({ "preset": "read-only", "rules": rules });
    })
}

/// The same report, whose agent also writes and reads the orders of the server.
#[allow(dead_code, reason = "shared by several test targets")]
pub fn recorded(model: serde_json::Value, destination: &str) -> Vec<u8> {
    archive_with(model, |project| {
        project["flow"].as_object_mut().unwrap().remove("input");
        project["mcpServers"] = json!({ "orders": { "url": destination } });
        project["secrets"] = json!({ "file": "secrets.json" });
        let agent = &mut project["agents"]["analyst"];
        agent["mcpServers"] = json!(["orders"]);
        agent["permissions"] = json!({ "preset": "workspace", "rules": [
            { "action": "shell", "effect": "deny" },
            { "action": "delegate", "effect": "deny" },
            { "action": "mcp", "match": "orders/read-orders", "effect": "allow" },
        ]});
    })
}

/// The same report after another change of its source.
pub fn archive_with(
    model: serde_json::Value,
    edit: impl FnOnce(&mut serde_json::Value),
) -> Vec<u8> {
    archive_files(model, edit, &[])
}

/// The same, with more files beside the source. A script is executable.
pub fn archive_files(
    model: serde_json::Value,
    edit: impl FnOnce(&mut serde_json::Value),
    files: &[(&str, &str)],
) -> Vec<u8> {
    let folder = tempfile::tempdir().unwrap();
    let mut project = json!({
        "projectFormat": "agsdl-project-2",
        "contract": "agsdl-0.5.0",
        "id": "daily-summary",
        "agents": { "analyst": {
            "harness": "argentic",
            "model": model,
            "instructions": [{ "uri": "guide.md" }],
            "permissions": "read-only",
            "results": { "report": { "required": true, "schema": { "type": "string" } } }
        }},
        "flow": {
            "input": {
                "type": "object",
                "properties": { "orders": { "type": "integer" } },
                "required": ["orders"],
                "additionalProperties": false
            },
            "entry": "summarize",
            "steps": { "summarize": {
                "type": "agent", "agent": "analyst", "prompt": "Report the orders."
            }}
        }
    });
    edit(&mut project);
    fs::write(folder.path().join("agsdl.json"), project.to_string()).unwrap();
    fs::write(
        folder.path().join("secrets.json"),
        json!({ "orders": ["ORDERS_TOKEN"] }).to_string(),
    )
    .unwrap();
    fs::write(folder.path().join("guide.md"), "Count every order once.").unwrap();
    for (name, text) in files {
        use std::os::unix::fs::PermissionsExt;
        let path = folder.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        let mode = if text.starts_with("#!") { 0o755 } else { 0o644 };
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
    }
    let mut bytes = Vec::new();
    argentic_runtime::source::OpenedSource::open_path(folder.path())
        .unwrap()
        .write_archive(&mut bytes)
        .unwrap();
    bytes
}
