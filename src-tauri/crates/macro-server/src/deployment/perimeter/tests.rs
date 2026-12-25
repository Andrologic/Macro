use super::*;
use crate::deployment::granted::Granted;
use argentic_runtime::permissions::ActionRequest;

const SCRIPT: &str = "sh -c 'printf checked'";

fn document() -> Value {
    json!({ "agents": { "analyst": { "permissions": { "preset": "read-only", "rules": [
        { "action": "shell", "match": SCRIPT, "effect": "allow" },
        { "action": "shell", "match": "true", "effect": "allow" }
    ]}}}})
}

fn plan() -> Value {
    json!({ "usage": "personal", "permissions": [
        { "component": "agents/analyst", "capability": "private_files", "access": "read",
          "destination": null, "subject_sha256": null, "approval_id": null },
        { "component": "agents/analyst", "capability": "custom_scripts", "access": "execute",
          "destination": null, "subject_sha256": script_sha256(SCRIPT),
          "approval_id": "approval-script" },
        { "component": "agents/analyst", "capability": "local_network", "access": "call",
          "destination": "http://127.0.0.1:1/v1", "subject_sha256": null,
          "approval_id": "approval-network" }
    ]})
}

/// Inventory of a version, with the text of its local server `tools`.
fn needs(review: Option<&str>) -> SourceRequirements {
    let server = McpServer {
        usage: SourceUsage::Unknown,
        transport: macro_engine::requirements::McpTransport::Local {
            command: vec!["sh".into(), "serve.sh".into()],
        },
        packaged_files: vec!["serve.sh".into()],
        required_secrets: Vec::new(),
        review: review.map(str::to_owned),
    };
    let rule = |action: &str, pattern: &str, effect: &str| {
        let (action, effect) = (action.into(), effect.into());
        macro_engine::requirements::PermissionRule {
            action,
            pattern: Some(pattern.into()),
            effect,
        }
    };
    let agent = AgentRequirement {
        usage: SourceUsage::Reachable,
        harness: "argentic".into(),
        harness_version: None,
        model: None,
        permissions: macro_engine::requirements::RequestedPermissions {
            preset: Some("read-only".into()),
            directories: Default::default(),
            outside: None,
            reviewer: None,
            rules: vec![
                rule("mcp", "tools/count", "allow"),
                rule("mcp", "tools/list", "ask"),
                rule("mcp", "other/list", "allow"),
            ],
        },
        mcp_servers: vec!["tools".into()],
        completion_check: None,
        completion_check_choices: Vec::new(),
        completion_check_max_failures: None,
    };
    SourceRequirements {
        title: None,
        authored_id: "demo".into(),
        contract: "agsdl-0.5.0".into(),
        entry_point: None,
        agents: [("analyst".to_owned(), agent)].into(),
        direct_calls: Vec::new(),
        mcp_servers: [("tools".to_owned(), server)].into(),
        external_references: Vec::new(),
        warnings: Vec::new(),
    }
}

#[test]
fn a_local_server_opens_only_the_tools_that_the_agents_name() {
    let mut plan = plan();
    plan["permissions"][1] = json!({ "component": "mcpServers/tools",
        "capability": "custom_scripts", "access": "execute", "destination": null,
        "subject_sha256": script_sha256("shown"), "approval_id": "approval-server" });
    let granted = Granted::read(&plan, &document(), &needs(Some("shown"))).unwrap();
    assert_eq!(
        json!(granted.ceiling(vec![])),
        json!({ "preset": "read-only", "directories": {}, "outside": null, "reviewer": "person", "rules": [
            { "action": "mcp", "match": "tools/count", "effect": "allow" },
            { "action": "mcp", "match": "tools/list", "effect": "allow" },
        ]})
    );
    // A changed, unreadable or missing server, then a missing approval.
    assert!(Granted::read(&plan, &document(), &needs(Some("other"))).is_none());
    assert!(Granted::read(&plan, &document(), &needs(None)).is_none());
    let mut unknown = plan.clone();
    unknown["permissions"][1]["component"] = json!("mcpServers/other");
    assert!(Granted::read(&unknown, &document(), &needs(Some("shown"))).is_none());
    plan["permissions"][1]["approval_id"] = Value::Null;
    assert!(Granted::read(&plan, &document(), &needs(Some("shown"))).is_none());
}

#[test]
fn a_local_server_needs_the_capability_the_sandbox_and_no_secret() {
    let server = |secrets: &[&str]| {
        let mut needs = needs(Some("shown"));
        let server = needs.mcp_servers.get_mut("tools").unwrap();
        server.required_secrets = secrets.iter().map(|name| (*name).to_owned()).collect();
        needs.mcp_servers.remove("tools").unwrap()
    };
    let open = Perimeter::with_sandbox(true);
    assert_eq!(
        open.local_server(&server(&[])),
        Some(script_sha256("shown"))
    );
    assert_eq!(open.local_server(&server(&["TOKEN"])), None);
    assert_eq!(
        Perimeter::with_sandbox(false).local_server(&server(&[])),
        None
    );
    assert_eq!(Perimeter::default().local_server(&server(&[])), None);
    let hidden = needs(None).mcp_servers.remove("tools").unwrap();
    assert_eq!(open.local_server(&hidden), None);
}

#[test]
fn a_run_gets_the_approved_scripts_and_nothing_else() {
    let granted = Granted::read(&plan(), &document(), &needs(None)).unwrap();
    let shell = |command: &str| ActionRequest::Shell {
        command: command.into(),
    };
    assert!(granted.covers(&shell(SCRIPT)));
    // Declared by the version, but not approved in this plan.
    assert!(!granted.covers(&shell("true")));
    let host = "127.0.0.1".into();
    assert!(!granted.covers(&ActionRequest::Network { host }));
    let path = "/tmp/report".into();
    assert!(!granted.covers(&ActionRequest::Write { path }));
    assert_eq!(
        json!(granted.ceiling(vec![]))["rules"],
        json!([{ "action": "shell", "match": SCRIPT, "effect": "allow" }])
    );
}

#[test]
fn a_check_is_exactly_one_of_the_scripts_of_its_agent() {
    let mut agent = needs(None).agents.remove("analyst").unwrap();
    let scripts = BTreeSet::from([script_sha256(SCRIPT), script_sha256("true")]);
    assert_eq!(Perimeter::check(&agent, &scripts), None);
    for (check, known) in [
        (SCRIPT, true),
        ("true", true),
        ("true ", false),
        ("true && true", false),
        ("false", false),
    ] {
        agent.completion_check = Some(check.into());
        let found = Perimeter::check(&agent, &scripts);
        assert_eq!(found, known.then(|| script_sha256(check)), "{check}");
    }
}

#[test]
fn an_approved_check_is_the_one_of_the_version() {
    let (mut plan, mut document) = (plan(), document());
    let mut check = plan["permissions"][1].clone();
    check["component"] = json!("agents/analyst/completionCheck");
    plan["permissions"].as_array_mut().unwrap().push(check);
    let read = |plan: &Value, document: &Value| Granted::read(plan, document, &needs(None));
    // Approved, but the version has no check, then another one.
    assert!(read(&plan, &document).is_none());
    document["agents"]["analyst"]["completionCheck"] = json!({ "command": "true" });
    assert!(read(&plan, &document).is_none());
    document["agents"]["analyst"]["completionCheck"] = json!({ "command": SCRIPT });
    let granted = read(&plan, &document).unwrap();
    assert_eq!(
        json!(granted.ceiling(vec![]))["rules"],
        json!([{ "action": "shell", "match": SCRIPT, "effect": "allow" }])
    );
    let check = plan["permissions"].as_array().unwrap().len() - 1;
    plan["permissions"][check]["approval_id"] = Value::Null;
    assert!(read(&plan, &document).is_none());
}

#[test]
fn without_a_script_the_ceiling_is_the_read_only_preset() {
    let mut plan = plan();
    plan["permissions"].as_array_mut().unwrap().remove(1);
    let granted = Granted::read(&plan, &document(), &needs(None)).unwrap();
    assert_eq!(json!(granted.ceiling(vec![])), json!("read-only"));
}

#[test]
fn a_script_that_would_not_be_read_as_it_runs_is_never_exact() {
    assert!(is_exact(
        "sh -c '\n\tprintf \"vérifié: \"; cat /proc/net/dev'"
    ));
    for hidden in [
        '\u{202e}', '\u{2066}', '\u{200b}', '\u{feff}', '\u{3164}', '\u{7}', '\r',
    ] {
        assert!(
            !is_exact(&format!("sh -c 'printf {hidden}checked'")),
            "{hidden:?}"
        );
    }
}

#[test]
fn a_missing_approval_another_script_or_a_guest_grants_nothing() {
    let changes: [fn(&mut Value); 4] = [
        |plan| plan["permissions"][1]["approval_id"] = Value::Null,
        |plan| plan["permissions"][1]["subject_sha256"] = json!(script_sha256("false")),
        |plan| plan["permissions"][1]["component"] = json!("agents/other"),
        |plan| plan["usage"] = json!("invited"),
    ];
    for change in changes {
        let mut plan = plan();
        change(&mut plan);
        assert!(
            Granted::read(&plan, &document(), &needs(None)).is_none(),
            "{plan}"
        );
    }
}

#[test]
fn a_local_address_is_approved_for_one_component() {
    let model = |component: &str, destination: &str| ModelUse {
        component: component.into(),
        provider: crate::deployment::Provider::OwnerProvider,
        provider_id: "provider-demo".into(),
        model_id: "model-demo".into(),
        destination: destination.into(),
    };
    let known = model("agents/analyst", "http://127.0.0.1:1/v1");
    assert!(local_model_approved(&plan(), &known));
    for other in [
        model("agents/other", "http://127.0.0.1:1/v1"),
        model("agents/analyst", "http://127.0.0.1:2/v1"),
    ] {
        assert!(!local_model_approved(&plan(), &other));
    }
    for (pointer, value) in [
        ("/permissions/2/approval_id", Value::Null),
        ("/usage", json!("invited")),
    ] {
        let mut plan = plan();
        *plan.pointer_mut(pointer).unwrap() = value;
        assert!(!local_model_approved(&plan, &known));
    }
}

#[test]
fn command_approval_binds_the_step_and_exact_text_without_granting_shell() {
    use macro_engine::requirements::{CallTarget, DirectCall, Location};
    let mut needs = needs(None);
    let component = "compositions/body/steps/check";
    needs.direct_calls.push(DirectCall {
        component: component.into(),
        location: Location {
            file: "body.json".into(),
            pointer: "/steps/check".into(),
        },
        usage: SourceUsage::Reachable,
        target: CallTarget::Shell {
            command: SCRIPT.into(),
        },
    });
    let mut plan = plan();
    let read = |plan: &Value| Granted::read(plan, &document(), &needs);
    assert!(read(&plan).is_none());
    plan["permissions"][1]["component"] = json!(component);
    let grant = read(&plan).unwrap();
    assert_eq!(grant.commands.as_slice(), [SCRIPT]);
    assert!(grant.read_only());
    assert_eq!(json!(grant.ceiling(vec![])), "read-only");
    assert!(!grant.covers(&ActionRequest::Shell {
        command: SCRIPT.into()
    }));
    plan["permissions"][1]["subject_sha256"] = json!(script_sha256(&format!("{SCRIPT} ")));
    assert!(read(&plan).is_none());
    plan["permissions"][1]["subject_sha256"] = json!(script_sha256(SCRIPT));
    plan["permissions"][1]["approval_id"] = Value::Null;
    assert!(read(&plan).is_none());
}
