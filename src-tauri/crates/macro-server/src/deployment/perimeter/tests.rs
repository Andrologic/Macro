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

#[test]
fn a_run_gets_the_approved_scripts_and_nothing_else() {
    let granted = Granted::read(&plan(), &document()).unwrap();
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
fn without_a_script_the_ceiling_is_the_read_only_preset() {
    let mut plan = plan();
    plan["permissions"].as_array_mut().unwrap().remove(1);
    let granted = Granted::read(&plan, &document()).unwrap();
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
        assert!(Granted::read(&plan, &document()).is_none(), "{plan}");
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
