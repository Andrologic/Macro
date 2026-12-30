//! Steps that call a declared MCP service themselves, from real archives.
use super::*;

fn one() -> Vec<McpServer> {
    vec![declaration("connection-one")]
}

/// Start with a step that has this `mcp`, before the agent.
fn fetching(project: &mut Value, mcp: Value) {
    project["flow"]["steps"]["fetch"] = json!({ "type": "call", "mcp": mcp, "next": "summarize" });
    project["flow"]["entry"] = json!("fetch");
}

/// The agent of the version has no service and no rule of its own.
fn alone(project: &mut Value, mcp: Value) {
    fetching(project, mcp);
    let agent = project["agents"]["analyst"].as_object_mut().unwrap();
    agent.remove("mcpServers");
    agent.insert("permissions".into(), json!("read-only"));
}

fn read() -> Value {
    json!({ "server": "orders", "tool": "read" })
}

#[tokio::test]
async fn a_step_shows_its_exact_tool_and_gives_nothing_to_the_agent() {
    let edit = |project: &mut Value| {
        alone(project, read());
        // The same tool from a composition that the flow reaches.
        project["compositions"] = json!({ "again": { "entry": "list", "outputs": ["done"],
            "steps": { "list": { "type": "call", "next": { "output": "done" },
                "mcp": { "server": "orders", "tool": "list", "requestSecret": false } } }
        }});
        project["flow"]["steps"]["summarize"]["next"] = json!("nested");
        project["flow"]["steps"]["nested"] =
            json!({ "type": "compose", "composition": "again", "next": { "done": [] } });
    };
    let found = inspect_rules(one(), false, json!([]), edit, origin()).await;
    let Inspection::Ready(needs) = found else {
        panic!("{found:?}");
    };
    let shown = needs.permissions.iter();
    let shown: Vec<_> = shown
        .filter(|it| it.capability == AgentCapability::RemoteMcp)
        .map(|it| json!(it))
        .collect();
    let step = |component: &str| {
        json!({ "component": component, "capability": "remote_mcp", "access": "call",
                "destination": SERVICE, "subject_sha256": null })
    };
    assert_eq!(
        shown,
        [
            step("flow/steps/fetch"),
            step("compositions/again/steps/list")
        ]
    );
    assert!(needs.permissions.iter().all(|it| it.access != "write"));
    assert_eq!(needs.connections.len(), 1);
    let tools = BTreeSet::from(["list".to_owned(), "read".to_owned()]);
    assert_eq!(needs.mcp[0].tools, tools);
}

#[tokio::test]
async fn a_step_only_calls_one_declared_tool_of_a_declared_service() {
    for (mcp, code) in [
        (
            json!({ "server": "orders", "tool": "cancel" }),
            "capability_forbidden",
        ),
        (
            json!({ "server": "orders", "tool": "*" }),
            "capability_unavailable",
        ),
        (
            json!({ "server": "orders", "tool": "rea*" }),
            "capability_unavailable",
        ),
        (
            json!({ "server": "orders", "tool": "read/list" }),
            "capability_unavailable",
        ),
        (
            json!({ "server": "orders", "tool": "read", "requestSecret": true }),
            "capability_unavailable",
        ),
    ] {
        let edit = |project: &mut Value| alone(project, mcp.clone());
        let found = inspect_rules(one(), true, json!([]), edit, origin()).await;
        assert_eq!(codes(found), [code], "{mcp}");
    }
    // The service itself: not declared, or declared for another publication.
    let edit = |project: &mut Value| alone(project, read());
    let found = inspect_rules(Vec::new(), true, json!([]), edit, origin()).await;
    assert_eq!(codes(found), ["connection_missing"]);
    let mut other = origin();
    other["library_id"] = json!("library-bob");
    let found = inspect_rules(one(), true, json!([]), edit, other).await;
    assert_eq!(codes(found), ["connection_missing"]);
    // A command is another need, which this declaration does not cover.
    let command = |project: &mut Value| {
        alone(project, read());
        let step = json!({ "type": "call", "command": "true", "next": "fetch" });
        project["flow"]["steps"]["build"] = step;
        project["flow"]["entry"] = json!("build");
    };
    let found = inspect_rules(one(), true, json!([]), command, origin()).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
}

/// Argentic would only run it for a step under the whole preset `workspace`.
#[tokio::test]
async fn a_step_never_calls_a_packaged_server() {
    let edit = |project: &mut Value| {
        alone(project, read());
        project["mcpServers"]["orders"] = json!({ "command": ["sh", "server.sh"] });
    };
    let found = inspect_rules(one(), true, json!([]), edit, origin()).await;
    assert!(codes(found).contains(&"capability_unavailable"));
    // Even once this server is approved for an agent.
    let mut found = Findings::default();
    found.local.insert("orders".into(), BTreeSet::new());
    super::super::calls::check_call(&json!({ "mcp": read() }), "flow/steps/fetch", &mut found);
    assert_eq!(found.blockers.len(), 1);
    assert_eq!(found.blockers[0].code, "capability_unavailable");
    assert!(found.permissions.is_empty());
}

/// The ceiling is shared by the run, and the preset of a writer allows each tool of its
/// servers that the ceiling names.
#[tokio::test]
async fn a_step_never_lends_its_tool_to_an_agent_that_writes() {
    let inspect = |equipped: Value, named: Value, tool: &'static str| async move {
        let edit = |project: &mut Value| {
            fetching(project, json!({ "server": "orders", "tool": tool }));
            let agent = &mut project["agents"]["analyst"];
            agent["mcpServers"] = equipped;
            agent["permissions"] = writer(named);
        };
        inspect_rules(one(), true, json!([]), edit, origin()).await
    };
    let named = || rule("orders/read", "allow");
    let found = inspect(json!(["orders"]), named(), "list").await;
    assert_eq!(codes(found), ["capability_unavailable"]);
    // It names the same tool, or cannot reach the server at all.
    for (equipped, named, tool) in [
        (json!(["orders"]), named(), "read"),
        (json!([]), json!([]), "list"),
    ] {
        let found = inspect(equipped, named, tool).await;
        assert!(matches!(found, Inspection::Ready(_)), "{found:?}");
    }
}

#[tokio::test]
async fn a_guest_never_gets_the_call_of_a_step() {
    let mut project = project();
    project["mcpServers"] = json!({ "orders": { "url": SERVICE } });
    alone(&mut project, read());
    // As for a space that belongs to a guest, whose server opens no catalogue.
    let found = inspect_with(&host(), &project, &settings(), Usage::Invited).await;
    let Inspection::Blocked(blockers) = found.unwrap() else {
        panic!("a guest called the service");
    };
    let mut blockers = blockers.iter();
    assert!(blockers.any(|blocker| blocker.component.as_deref() == Some("mcpServers/orders")));
}
