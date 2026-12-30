//! Scripts and local models that a version may ask for, from real archives.
use super::*;

const SCRIPT: &str = "sh -c 'printf checked'";
const LOCAL: &str = "http://127.0.0.1:11434/v1";

fn open() -> Perimeter {
    Perimeter::with_sandbox(true)
}

fn local(destination: &str) -> HostInspector {
    HostInspector::new(vec![HostModel {
        destination: destination.into(),
        local_network: true,
        ..model()
    }])
    .unwrap()
}

fn allow(scripts: &[&str]) -> Value {
    let rules = scripts
        .iter()
        .map(|script| json!({ "action": "shell", "match": script, "effect": "allow" }));
    json!({ "preset": "read-only", "rules": rules.collect::<Vec<_>>() })
}

fn scripted(scripts: &[&str]) -> Value {
    let mut project = project();
    project["agents"]["analyst"]["permissions"] = allow(scripts);
    project
}

async fn needs(host: &HostInspector, project: &Value) -> Requirements {
    match inspect_with(host, project, &settings(), Usage::Personal)
        .await
        .unwrap()
    {
        Inspection::Ready(needs) => needs,
        Inspection::Blocked(blockers) => panic!("{blockers:?} for {project}"),
    }
}

fn sensitive(needs: &Requirements) -> Value {
    let found = needs.permissions.iter();
    json!(found
        .filter(|found| found.capability.needs_approval())
        .collect::<Vec<_>>())
}

fn unavailable(capability: AgentCapability) -> Blocker {
    blocker(
        "capability_unavailable",
        Some(capability),
        Some("agents/analyst"),
    )
}

#[tokio::test]
async fn each_exact_script_is_a_need_of_its_own() {
    let project = scripted(&[SCRIPT, "true"]);
    let need = |script: &str| {
        json!({ "component": "agents/analyst", "capability": "custom_scripts",
                "access": "execute", "destination": null,
                "subject_sha256": sha256_hex(script.as_bytes()) })
    };
    let found = sensitive(&needs(&host().with_perimeter(open()), &project).await);
    let found = found.as_array().unwrap();
    assert_eq!(found.len(), 2);
    assert!(found.contains(&need(SCRIPT)) && found.contains(&need("true")));
}

#[tokio::test]
async fn scripts_stay_refused_by_default_and_without_a_sandbox() {
    let scripts = unavailable(AgentCapability::CustomScripts);
    for host in [
        host(),
        host().with_perimeter(Perimeter::of(&[AgentCapability::LocalNetwork].into())),
        host().with_perimeter(Perimeter::with_sandbox(false)),
    ] {
        let found = blockers(&host, &scripted(&[SCRIPT])).await;
        assert_eq!(found, std::slice::from_ref(&scripts));
    }
}

#[tokio::test]
async fn a_script_that_the_plan_cannot_describe_is_refused() {
    let host = host().with_perimeter(open());
    let shell = |rule: Value| json!({ "preset": "read-only", "rules": [rule] });
    for permissions in [
        // A pattern, or a list whose commands could also run alone.
        allow(&["sh *"]),
        allow(&["true && false"]),
        allow(&["true; false"]),
        shell(json!({ "action": "shell", "effect": "allow" })),
        shell(json!({ "action": "shell", "match": "true", "effect": "ask" })),
        json!({ "preset": "workspace" }),
    ] {
        let mut project = project();
        project["agents"]["analyst"]["permissions"] = permissions.clone();
        let found = blockers(&host, &project).await;
        assert_eq!(
            found,
            [unavailable(AgentCapability::CustomScripts)],
            "{permissions}"
        );
    }
    // A script never brings another access with it.
    for (field, value) in [
        ("directories", json!({ "/srv/data": "read" })),
        ("reviewer", json!("person")),
        ("outside", json!("read")),
    ] {
        let mut project = scripted(&["true"]);
        project["agents"]["analyst"]["permissions"][field] = value;
        assert!(!blockers(&host, &project).await.is_empty(), "{field}");
    }
    for action in ["network", "write", "mcp", "delegate"] {
        let mut project = scripted(&["true"]);
        let rules = &mut project["agents"]["analyst"]["permissions"]["rules"];
        let other = json!({ "action": action, "effect": "allow" });
        rules.as_array_mut().unwrap().push(other);
        assert!(!blockers(&host, &project).await.is_empty(), "{action}");
    }
}

#[tokio::test]
async fn incompatible_command_steps_and_unreadable_local_servers_stay_refused() {
    let host = host().with_perimeter(open());
    let scripts = Some(AgentCapability::CustomScripts);
    let mut direct = scripted(&[SCRIPT]);
    direct["flow"]["steps"]["summarize"]["next"] = json!("effect");
    direct["flow"]["steps"]["effect"] = json!({ "type": "call", "command": "true" });
    assert_eq!(
        blockers(&host, &direct).await,
        [blocker(
            "capability_unavailable",
            scripts,
            Some("flow/steps/effect")
        )]
    );
    let mut service = project();
    service["mcpServers"] = json!({ "reports": { "command": ["node", "server.js"] } });
    service["agents"]["analyst"]["mcpServers"] = json!(["reports"]);
    let found = blockers(&host, &service).await;
    assert!(found.contains(&blocker(
        "capability_unavailable",
        scripts,
        Some("mcpServers/reports")
    )));
}

#[tokio::test]
async fn a_completion_check_is_a_script_of_its_agent_with_its_own_approval() {
    let checked = |scripts: &[&str], check: Value| {
        let mut project = scripted(scripts);
        project["agents"]["analyst"]["completionCheck"] = check;
        project
    };
    let open = host().with_perimeter(open());
    let project = checked(&[SCRIPT, "true"], json!({ "command": SCRIPT }));
    let found = sensitive(&needs(&open, &project).await);
    let found = found.as_array().unwrap();
    assert_eq!(found.len(), 3);
    assert!(found.contains(
        &json!({ "component": "agents/analyst/completionCheck", "capability": "custom_scripts",
                 "access": "execute", "destination": null,
                 "subject_sha256": sha256_hex(SCRIPT.as_bytes()) })
    ));

    // Neither by default nor without a sandbox. Argentic itself does not open a version
    // whose rules deny the check.
    let refused = unavailable(AgentCapability::CustomScripts);
    let project = checked(&["true"], json!({ "command": "true" }));
    for host in [
        host(),
        host().with_perimeter(Perimeter::with_sandbox(false)),
    ] {
        let found = blockers(&host, &project).await;
        assert!(!found.is_empty() && found.iter().all(|it| *it == refused));
    }
}

#[tokio::test]
async fn a_local_model_is_a_need_for_its_address_only() {
    for destination in [
        LOCAL,
        "http://localhost:11434/v1",
        "http://[::1]:11434/v1",
        "https://models.lan/v1",
    ] {
        let host = local(destination).with_perimeter(open());
        assert_eq!(
            sensitive(&needs(&host, &project()).await),
            json!([{ "component": "agents/analyst", "capability": "local_network",
                     "access": "call", "destination": destination, "subject_sha256": null }])
        );
    }
    let refused = [unavailable(AgentCapability::LocalNetwork)];
    // The key would cross the network in clear text.
    for destination in ["http://192.168.1.20:11434/v1", "http://models.lan/v1"] {
        let host = local(destination).with_perimeter(open());
        assert_eq!(blockers(&host, &project()).await, refused, "{destination}");
    }
    let scripts = Perimeter::of(&[AgentCapability::CustomScripts].into());
    let host = local(LOCAL).with_perimeter(scripts);
    assert_eq!(blockers(&host, &project()).await, refused);
}

/// The analyst, then the same agent through a composition.
fn nested(project: &Value) -> Value {
    let mut nested = project.clone();
    nested["agents"]["writer"] = nested["agents"]["analyst"].clone();
    nested["agents"]["analyst"]["permissions"] = json!("read-only");
    nested["compositions"] = json!({ "body": {
        "entry": "write", "outputs": ["done"],
        "steps": { "write": {
            "type": "agent", "agent": "writer", "next": { "output": "done" }
        }}
    }});
    nested["flow"]["steps"]["summarize"]["next"] = json!("nested");
    nested["flow"]["steps"]["nested"] =
        json!({ "type": "compose", "composition": "body", "next": { "done": [] } });
    nested
}

#[tokio::test]
async fn a_nested_system_needs_the_same_approvals() {
    let project = nested(&scripted(&[SCRIPT]));
    let found = sensitive(&needs(&host().with_perimeter(open()), &project).await);
    assert_eq!(found.as_array().unwrap().len(), 1);
    assert_eq!(found[0]["component"], "agents/writer");
}

#[tokio::test]
async fn a_guest_is_refused_both_even_through_a_nested_system() {
    let forbidden = |capability, agent| blocker("capability_forbidden", Some(capability), agent);
    let host = local(LOCAL).with_perimeter(open());
    let direct = scripted(&[SCRIPT]);
    for (project, component) in [
        (nested(&direct), Some("agents/writer")),
        (direct, Some("agents/analyst")),
    ] {
        let Inspection::Blocked(found) = inspect_with(&host, &project, &settings(), Usage::Invited)
            .await
            .unwrap()
        else {
            panic!("a guest gets neither");
        };
        for capability in [
            AgentCapability::CustomScripts,
            AgentCapability::LocalNetwork,
        ] {
            assert!(
                found.contains(&forbidden(capability, component)),
                "{found:?}"
            );
        }
    }
}

#[tokio::test]
async fn a_plan_too_large_for_the_contract_is_refused() {
    // 128 agents already use every permission that a plan accepts.
    let mut project = chain(128);
    project["agents"]["reader0"]["permissions"] = allow(&["true"]);
    assert_eq!(
        blockers(&host().with_perimeter(open()), &project).await,
        [blocker("limit_reached", None, None)]
    );
}

#[tokio::test]
async fn a_command_refuses_guests_writers_and_invisible_text() {
    let host = host().with_perimeter(open());
    let mut direct = project();
    direct["flow"]["steps"]["summarize"]["next"] = json!("probe");
    direct["flow"]["steps"]["probe"] = json!({ "type": "call", "command": "true" });
    let denied = |code| {
        blocker(
            code,
            Some(AgentCapability::CustomScripts),
            Some("flow/steps/probe"),
        )
    };
    let Inspection::Blocked(found) = inspect_with(&host, &direct, &settings(), Usage::Invited)
        .await
        .unwrap()
    else {
        panic!("guest command accepted");
    };
    assert!(found.contains(&denied("capability_forbidden")));
    let disabled = host.clone().with_perimeter(Perimeter::with_sandbox(false));
    assert_eq!(
        blockers(&disabled, &direct).await,
        [denied("capability_unavailable")]
    );
    let mut writer = direct.clone();
    writer["agents"]["analyst"]["permissions"] = json!({ "preset": "workspace", "rules": [
        { "action": "shell", "effect": "deny" }, { "action": "delegate", "effect": "deny" }
    ]});
    assert_eq!(
        blockers(&host, &writer).await,
        [denied("capability_unavailable")]
    );
    direct["flow"]["steps"]["probe"]["command"] = json!("printf \u{202e}hidden");
    assert_eq!(
        blockers(&host, &direct).await,
        [denied("capability_unavailable")]
    );
}
