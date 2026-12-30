//! Requests for the folder of the run, from archives that Argentic accepts.
use super::*;

fn requesting(permissions: Value) -> Value {
    let mut project = project();
    project["agents"]["analyst"]["permissions"] = permissions;
    project
}

fn deny(actions: &[&str]) -> Value {
    let rule = |action| json!({ "action": action, "effect": "deny" });
    actions.iter().map(rule).collect()
}

#[tokio::test]
async fn writes_without_shell_nor_delegation_are_shown_in_the_plan() {
    for permissions in [
        json!({ "preset": "workspace", "rules": deny(&["shell", "delegate"]) }),
        json!({ "preset": "workspace", "outside": "deny", "directories": {},
                "rules": deny(&["shell", "network", "mcp", "delegate"]) }),
    ] {
        let project = requesting(permissions);
        let result = inspect_with(&host(), &project, &settings(), Usage::Personal).await;
        let Inspection::Ready(needs) = result.unwrap() else {
            panic!("{project}");
        };
        let shown: Vec<_> = needs
            .permissions
            .iter()
            .map(|found| (found.component.as_str(), found.capability, found.access))
            .collect();
        let at = "agents/analyst";
        assert_eq!(
            shown,
            [
                (at, AgentCapability::Models, "call"),
                (at, AgentCapability::PrivateFiles, "read"),
                (at, AgentCapability::PrivateFiles, "write"),
            ]
        );
    }
}

#[tokio::test]
async fn any_wider_or_unclear_write_request_stays_blocked() {
    let both = ["shell", "delegate"];
    let with = |rule: Value| {
        let mut rules = deny(&both);
        rules.as_array_mut().unwrap().push(rule);
        json!({ "preset": "workspace", "rules": rules })
    };
    for permissions in [
        json!({ "preset": "workspace", "rules": deny(&["shell"]) }),
        json!({ "preset": "workspace", "rules": deny(&["delegate"]) }),
        json!({ "preset": "workspace", "rules": [
            { "action": "shell", "match": "git *", "effect": "deny" },
            { "action": "delegate", "effect": "deny" }] }),
        json!({ "preset": "full", "rules": deny(&both) }),
        json!({ "preset": "workspace", "outside": "read", "rules": deny(&both) }),
        json!({ "preset": "workspace", "directories": { "/srv/data": "write" },
                "rules": deny(&both) }),
        json!({ "preset": "workspace", "reviewer": "person", "rules": deny(&both) }),
        json!({ "preset": "read-only", "rules": [{ "action": "write", "effect": "allow" }] }),
        with(json!({ "action": "network", "effect": "allow" })),
        with(json!({ "action": "mcp", "effect": "allow" })),
        with(json!({ "action": "write", "match": "/srv/**", "effect": "allow" })),
        with(json!({ "action": "write", "effect": "ask" })),
    ] {
        let found = blockers(&host(), &requesting(permissions.clone())).await;
        assert!(
            found.iter().all(|blocker| {
                blocker.code == "capability_unavailable"
                    && blocker.component.as_deref() == Some("agents/analyst")
            }),
            "{permissions}: {found:?}"
        );
    }
}
