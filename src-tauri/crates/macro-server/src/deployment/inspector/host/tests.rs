//! Every case goes through a real archive written and reopened by Argentic.
use super::*;
use crate::{
    connect::{canonical::sha256_hex, Code},
    deployment::ArchiveInspector,
};
use argentic_runtime::source::OpenedSource;
use serde_json::json;
use std::{fs, path::Path};

const DESTINATION: &str = "https://models.example.test/v1";

fn model() -> HostModel {
    HostModel {
        name: "demo/model".into(),
        provider_id: "provider-demo".into(),
        model_id: "model-demo".into(),
        destination: DESTINATION.into(),
        efforts: vec!["low".into()],
        local_network: false,
    }
}

fn host() -> HostInspector {
    HostInspector::new(vec![model()]).unwrap()
}

/// One read-only agent with packaged instructions and a typed input.
fn project() -> Value {
    json!({
        "projectFormat": "agsdl-project-2",
        "contract": "agsdl-0.5.0",
        "id": "daily-summary",
        "agents": { "analyst": {
            "harness": "argentic",
            "model": { "name": "demo/model", "effort": "low" },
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
    })
}

fn settings() -> Value {
    json!({ "schemaVersion": 1, "hiddenAgentIds": [], "workingFolderMode": "perExecution" })
}

/// Write the archive and its settings, as a reception would leave them.
fn package(root: &Path, project: &Value, settings: &Value) {
    let folder = root.join("project");
    fs::create_dir_all(folder.join("skills/review")).unwrap();
    fs::write(folder.join("agsdl.json"), project.to_string()).unwrap();
    fs::write(folder.join("guide.md"), "Count every order once.").unwrap();
    fs::write(
        folder.join("skills/review/SKILL.md"),
        "---\nname: review\ndescription: Review\n---\n\nReview.\n",
    )
    .unwrap();
    let mut bytes = Vec::new();
    OpenedSource::open_path(&folder)
        .unwrap_or_else(|error| panic!("{error:?}: {project}"))
        .write_archive(&mut bytes)
        .unwrap();
    fs::write(root.join("archive"), bytes).unwrap();
    fs::write(root.join("settings"), settings.to_string()).unwrap();
}

async fn inspect_with(
    inspector: &impl VersionInspector,
    project: &Value,
    settings: &Value,
    usage: Usage,
) -> Check<Inspection> {
    let root = tempfile::tempdir().unwrap();
    package(root.path(), project, settings);
    let typed = project.pointer("/flow/input").is_some();
    let inputs = if typed {
        json!([{ "key": "orders", "type": "number", "value": "3" }])
    } else {
        json!([])
    };
    inspector
        .inspect(ReceivedVersion {
            archive: &root.path().join("archive"),
            settings: &root.path().join("settings"),
            configuration: &json!({
                "start_message": null, "inputs": inputs, "connections": []
            }),
            usage,
        })
        .await
}

async fn blockers(inspector: &impl VersionInspector, project: &Value) -> Vec<Blocker> {
    match inspect_with(inspector, project, &settings(), Usage::Personal)
        .await
        .unwrap()
    {
        Inspection::Blocked(blockers) => blockers,
        Inspection::Ready(needs) => panic!("{needs:?} for {project}"),
    }
}

fn blocker(
    code: &'static str,
    capability: Option<AgentCapability>,
    component: Option<&str>,
) -> Blocker {
    Blocker {
        code,
        component: component.map(str::to_owned),
        capability,
        connection_id: None,
    }
}

#[tokio::test]
async fn a_fully_resolved_personal_version_lists_all_its_needs() {
    let result = inspect_with(&host(), &project(), &settings(), Usage::Personal).await;
    let Inspection::Ready(needs) = result.unwrap() else {
        panic!("every need is resolved");
    };
    let root = tempfile::tempdir().unwrap();
    package(root.path(), &project(), &settings());
    let source = OpenedSource::open_archive_bytes(&fs::read(root.path().join("archive")).unwrap());
    assert_eq!(
        needs.compilation_source_sha256,
        sha256_hex(source.unwrap().authored_json().as_bytes())
    );
    assert_eq!(
        json!(needs.models),
        json!([{
            "component": "agents/analyst", "provider": "owner_provider",
            "provider_id": "provider-demo", "model_id": "model-demo", "destination": DESTINATION
        }])
    );
    assert_eq!(
        json!(needs.permissions),
        json!([
            { "component": "agents/analyst", "capability": "models", "access": "call",
              "destination": DESTINATION, "subject_sha256": null },
            { "component": "agents/analyst", "capability": "private_files", "access": "read",
              "destination": null, "subject_sha256": null }
        ])
    );
    assert!(needs.connections.is_empty());
}

#[tokio::test]
async fn without_host_models_nothing_is_ready() {
    let unresolved = Some(AgentCapability::Models);
    assert_eq!(
        blockers(&HostInspector::default(), &project()).await,
        [blocker(
            "model_unavailable",
            unresolved,
            Some("agents/analyst")
        )]
    );
    assert_eq!(
        blockers(&ArchiveInspector, &project()).await,
        [blocker("model_unavailable", unresolved, None)]
    );
}

#[tokio::test]
async fn each_unresolved_agent_need_is_refused() {
    use AgentCapability::*;
    let cases = [
        ("harness", json!("codex"), "capability_unavailable", None),
        ("model", Value::Null, "model_unavailable", Some(Models)),
        (
            "model",
            json!({ "effort": "low" }),
            "model_unavailable",
            Some(Models),
        ),
        (
            "model",
            json!({ "name": "demo/other" }),
            "model_unavailable",
            Some(Models),
        ),
        (
            "model",
            json!({ "name": "demo/model", "effort": "high" }),
            "model_unavailable",
            Some(Models),
        ),
        (
            "permissions",
            json!("workspace"),
            "capability_unavailable",
            Some(CustomScripts),
        ),
        (
            "permissions",
            json!("full"),
            "capability_unavailable",
            Some(CustomScripts),
        ),
        ("permissions", json!({}), "capability_unavailable", None),
        (
            "permissions",
            json!({ "preset": "read-only", "outside": "read" }),
            "capability_unavailable",
            Some(PrivateFiles),
        ),
        (
            "permissions",
            json!({ "preset": "read-only", "directories": { "/srv/data": "read" } }),
            "capability_unavailable",
            Some(PrivateFiles),
        ),
        (
            "permissions",
            json!({ "preset": "read-only",
                    "rules": [{ "action": "network", "effect": "allow" }] }),
            "capability_unavailable",
            None,
        ),
        (
            "permissions",
            json!({ "preset": "read-only", "reviewer": "person" }),
            "capability_unavailable",
            None,
        ),
        (
            "harnessVersion",
            json!(">=0.2.0"),
            "capability_unavailable",
            None,
        ),
        (
            "harnessSettings",
            json!({ "maxTurns": 500 }),
            "capability_unavailable",
            None,
        ),
        ("planFirst", json!("ask"), "capability_unavailable", None),
        (
            "answerTimeoutMs",
            json!(1000),
            "capability_unavailable",
            None,
        ),
    ];
    for (field, value, code, capability) in cases {
        let mut project = project();
        let agent = project["agents"]["analyst"].as_object_mut().unwrap();
        if value.is_null() {
            agent.remove(field);
        } else {
            agent.insert(field.into(), value.clone());
        }
        assert_eq!(
            blockers(&host(), &project).await,
            [blocker(code, capability, Some("agents/analyst"))],
            "{field}: {value}"
        );
    }

    // Argentic refuses a completion command that the agent could not run.
    let mut check = project();
    check["agents"]["analyst"]["completionCheck"] = json!({ "command": "true" });
    check["agents"]["analyst"]["permissions"] = json!("workspace");
    let script = blocker(
        "capability_unavailable",
        Some(CustomScripts),
        Some("agents/analyst"),
    );
    assert_eq!(blockers(&host(), &check).await, [script.clone(), script]);
}

#[tokio::test]
async fn an_explicit_read_only_object_is_the_same_as_the_preset() {
    let mut project = project();
    project["agents"]["analyst"]["permissions"] =
        json!({ "preset": "read-only", "outside": "deny", "rules": [], "directories": {} });
    let result = inspect_with(&host(), &project, &settings(), Usage::Personal).await;
    assert!(matches!(result.unwrap(), Inspection::Ready(_)));
}

#[tokio::test]
async fn external_content_skills_and_services_are_refused() {
    use AgentCapability::*;
    let agent = Some("agents/analyst");

    let mut external = project();
    external["agents"]["analyst"]["instructions"] =
        json!([{ "uri": "https://content.example.test/guide.md" }]);
    let source = blocker("source_dependency", None, None);
    assert_eq!(blockers(&host(), &external).await, [source]);

    let mut skill = project();
    skill["skills"] = json!({ "review": { "uri": "skills/review/SKILL.md" } });
    skill["agents"]["analyst"]["skills"] = json!(["review"]);
    assert_eq!(
        blockers(&host(), &skill).await,
        [blocker("source_dependency", None, agent)]
    );

    for (server, capability) in [
        (json!({ "url": "https://mcp.example.test" }), RemoteMcp),
        (json!({ "command": ["node", "server.js"] }), CustomScripts),
    ] {
        let mut service = project();
        service["mcpServers"] = json!({ "reports": server });
        // Declared only: nothing reachable uses the service.
        let result = inspect_with(&host(), &service, &settings(), Usage::Personal).await;
        assert!(matches!(result.unwrap(), Inspection::Ready(_)));
        service["agents"]["analyst"]["mcpServers"] = json!(["reports"]);
        assert_eq!(
            blockers(&host(), &service).await,
            [
                blocker(
                    "capability_unavailable",
                    Some(capability),
                    Some("mcpServers/reports")
                ),
                blocker("capability_unavailable", Some(RemoteMcp), agent),
            ]
        );
    }
}

#[test]
fn an_entry_review_must_be_readable_and_refusal_must_stop() {
    let review =
        json!({"type":"approval","title":"Continue?", "next":{"yes":"summarize", "no":[]}});
    assert!(binary_review(&review));
    for (key, value) in [
        ("title", json!("a".repeat(200))),
        ("title", json!("Read /home/alice/private")),
        ("description", json!("More details")),
        ("next", json!({"yes":"summarize","no":"summarize"})),
        ("next", json!({"publish":"summarize","no":[]})),
    ] {
        let mut other = review.clone();
        other[key] = value;
        assert!(!binary_review(&other), "{other}");
    }
}

#[tokio::test]
async fn steps_are_checked_in_the_flow_and_in_nested_compositions() {
    use AgentCapability::*;
    let steps = [
        (
            json!({ "type": "call", "command": "true" }),
            Some(CustomScripts),
        ),
        (
            json!({ "type": "approval", "next": { "yes": { "output": "done" } } }),
            None,
        ),
    ];
    for (mut step, capability) in steps {
        let mut nested = project();
        if step["type"] == "call" {
            step["next"] = json!({ "output": "done" });
        }
        nested["compositions"] = json!({ "body": {
            "entry": "effect", "outputs": ["done"], "steps": { "effect": step }
        }});
        nested["flow"]["steps"]["summarize"]["next"] = json!("nested");
        nested["flow"]["steps"]["nested"] =
            json!({ "type": "compose", "composition": "body", "next": { "done": [] } });
        assert_eq!(
            blockers(&host(), &nested).await,
            [blocker(
                "capability_unavailable",
                capability,
                Some("compositions/body/steps/effect")
            )]
        );
    }

    let mut direct = project();
    direct["flow"]["steps"]["summarize"]["next"] = json!("effect");
    direct["flow"]["steps"]["effect"] = json!({ "type": "call", "command": "true" });
    assert_eq!(
        blockers(&host(), &direct).await,
        [blocker(
            "capability_unavailable",
            Some(CustomScripts),
            Some("flow/steps/effect")
        )]
    );
}

#[tokio::test]
async fn an_agent_of_a_nested_composition_must_be_resolved_too() {
    let mut nested = project();
    nested["agents"]["writer"] = json!({ "harness": "argentic", "permissions": "read-only" });
    // Unreachable, so it needs nothing.
    let result = inspect_with(&host(), &nested, &settings(), Usage::Personal).await;
    assert!(matches!(result.unwrap(), Inspection::Ready(_)));

    nested["compositions"] = json!({ "body": {
        "parameters": ["author"], "entry": "write", "outputs": ["done"],
        "steps": { "write": {
            "type": "agent", "agent": { "parameter": "author" }, "next": { "output": "done" }
        }}
    }});
    nested["flow"]["steps"]["summarize"]["next"] = json!("nested");
    nested["flow"]["steps"]["nested"] = json!({
        "type": "compose", "composition": "body", "agents": { "author": "writer" },
        "next": { "done": [] }
    });
    assert_eq!(
        blockers(&host(), &nested).await,
        [blocker(
            "model_unavailable",
            Some(AgentCapability::Models),
            Some("agents/writer")
        )]
    );
}

#[tokio::test]
async fn usage_edition_flow_and_folder_must_belong_to_the_subset() {
    let models = Some(AgentCapability::Models);
    let Inspection::Blocked(found) = inspect_with(&host(), &project(), &settings(), Usage::Invited)
        .await
        .unwrap()
    else {
        panic!("a guest never uses the provider of the owner");
    };
    assert_eq!(found, [blocker("provider_forbidden", models, None)]);

    let mut folder = settings();
    folder["workingFolderMode"] = json!("atLaunch");
    let Inspection::Blocked(found) = inspect_with(&host(), &project(), &folder, Usage::Personal)
        .await
        .unwrap()
    else {
        panic!("nobody can choose a folder");
    };
    let files = Some(AgentCapability::PrivateFiles);
    assert_eq!(found, [blocker("capability_unavailable", files, None)]);

    let mut manual = project();
    manual.as_object_mut().unwrap().remove("flow");
    let unsupported = blocker("capability_unavailable", None, None);
    assert_eq!(
        blockers(&host(), &manual).await,
        std::slice::from_ref(&unsupported)
    );

    let mut older = project();
    older["contract"] = json!("agsdl-0.4.0");
    older["flow"].as_object_mut().unwrap().remove("input");
    let mut automatic = settings();
    automatic["startMessageRequired"] = json!(false);
    let Inspection::Blocked(found) = inspect_with(&host(), &older, &automatic, Usage::Personal)
        .await
        .unwrap()
    else {
        panic!("only one edition is qualified");
    };
    assert_eq!(found, [unsupported]);
}

#[tokio::test]
async fn a_local_model_is_refused_even_when_the_host_declares_it() {
    let local = HostModel {
        destination: "http://127.0.0.1:11434/v1".into(),
        local_network: true,
        ..model()
    };
    assert_eq!(
        blockers(&HostInspector::new(vec![local]).unwrap(), &project()).await,
        [blocker(
            "capability_unavailable",
            Some(AgentCapability::LocalNetwork),
            Some("agents/analyst")
        )]
    );
}

#[test]
fn an_ambiguous_or_misleading_catalogue_is_refused() {
    let refused = |models| assert_eq!(HostInspector::new(models).unwrap_err(), VALIDATION);
    refused(vec![model(), model()]);
    for destination in [
        "",
        "models.example.test",
        "http://models.example.test",
        "https://",
        "https://user@models.example.test",
        "https://models.example.test/v1?key=x",
        "https://models.example.test/v1#x",
        "https://models.example.test:0",
        "https://models.example.test:port",
        "https://localhost/v1",
        "https://models",
        "https://models.local",
        "https://10.0.0.1/v1",
        "https://0x7f.1/v1",
        "https://[::1]/v1",
        "https://models.example.test./v1",
    ] {
        refused(vec![HostModel {
            destination: destination.into(),
            ..model()
        }]);
    }
    for (provider_id, model_id) in [("short", "model"), ("provider-demo", "model demo")] {
        refused(vec![HostModel {
            provider_id: provider_id.into(),
            model_id: model_id.into(),
            ..model()
        }]);
    }
    assert!(HostInspector::new(vec![HostModel {
        destination: "https://models.example.test:8443".into(),
        ..model()
    }])
    .is_ok());
    assert_eq!(VALIDATION, Code("validation_failed"));
}

fn chain(count: usize) -> Value {
    let mut doc = project();
    doc["agents"] = json!({});
    doc["flow"]["entry"] = json!("s0");
    doc["flow"]["steps"] = json!({});
    for i in 0..count {
        let id = format!("reader{i}");
        doc["agents"][&id] = json!({
            "harness": "argentic", "permissions": "read-only", "model": {"name": "demo/model"}
        });
        let mut step = json!({"type": "agent", "agent": id});
        if i + 1 < count {
            step["next"] = json!(format!("s{}", i + 1));
        }
        doc["flow"]["steps"][format!("s{i}")] = step;
    }
    doc
}

#[tokio::test]
async fn v2_capacity_counts_components_even_when_they_share_a_model() {
    let Inspection::Ready(needs) = inspect_with(&host(), &chain(128), &settings(), Usage::Personal)
        .await
        .unwrap()
    else {
        panic!("128 models and 256 permissions fit the plan");
    };
    assert_eq!(needs.models.len(), 128);
    assert_eq!(needs.permissions.len(), 256);
    for i in 0..128 {
        let component = format!("agents/reader{i}");
        assert_eq!(
            needs
                .models
                .iter()
                .filter(|m| m.component == component)
                .count(),
            1
        );
        for capability in [AgentCapability::Models, AgentCapability::PrivateFiles] {
            assert_eq!(
                needs
                    .permissions
                    .iter()
                    .filter(|p| p.component == component && p.capability == capability)
                    .count(),
                1
            );
        }
    }
    assert_eq!(
        blockers(&host(), &chain(129)).await,
        [blocker(
            "limit_reached",
            Some(AgentCapability::Models),
            None
        )]
    );
}

#[tokio::test]
async fn forwarded_parameters_resolve_each_binding_once_and_check_its_own_effort() {
    let mut doc = project();
    doc["agents"]["writer"] = json!({
        "harness":"argentic", "permissions":"read-only", "model":{"name":"demo/writer","effort":"high"}
    });
    doc["compositions"] = json!({
        "outer": {
            "parameters":["author"], "entry":"delegate", "outputs":["done"],
            "steps":{"delegate":{
                "type":"compose", "composition":"inner", "agents":{"worker":{"parameter":"author"}},
                "next":{"done":{"output":"done"}}
            }}
        },
        "inner": {
            "parameters":["worker"], "entry":"run", "outputs":["done"],
            "steps":{"run":{"type":"agent","agent":{"parameter":"worker"},"next":{"output":"done"}}}
        }
    });
    doc["flow"]["steps"]["summarize"]["next"] = json!("first");
    doc["flow"]["steps"]["first"] = json!({
        "type":"compose","composition":"outer","agents":{"author":"analyst"},"next":{"done":"second"}
    });
    doc["flow"]["steps"]["second"] = json!({
        "type":"compose","composition":"outer","agents":{"author":"writer"},"next":{"done":[]}
    });
    let writer = HostModel {
        name: "demo/writer".into(),
        provider_id: "provider-writer".into(),
        model_id: "writer-v1".into(),
        destination: "https://writer.example.test".into(),
        efforts: vec!["high".into()],
        local_network: false,
    };
    let inspector = HostInspector::new(vec![writer.clone(), model()]).unwrap();
    let mut options = settings();
    options["hiddenAgentIds"] = json!(["writer"]);
    options["agentNames"] = json!({"writer":"Editor"});
    let Inspection::Ready(needs) = inspect_with(&inspector, &doc, &options, Usage::Personal)
        .await
        .unwrap()
    else {
        panic!("both bindings should resolve");
    };
    assert_eq!(needs.models.len(), 2);
    assert_eq!(needs.permissions.len(), 4);
    let used = needs
        .models
        .iter()
        .find(|m| m.component == "agents/writer")
        .unwrap();
    assert_eq!(used.provider_id, writer.provider_id);
    assert_eq!(used.model_id, writer.model_id);
    assert_eq!(used.destination, writer.destination);
    assert!(needs
        .permissions
        .iter()
        .any(|p| p.component == used.component
            && p.capability == AgentCapability::Models
            && p.destination.as_ref() == Some(&writer.destination)));

    doc["agents"]["writer"]["model"]["effort"] = json!("low");
    let Inspection::Blocked(found) = inspect_with(&inspector, &doc, &options, Usage::Personal)
        .await
        .unwrap()
    else {
        panic!("the hidden writer cannot use the analyst's effort");
    };
    assert_eq!(
        found,
        [blocker(
            "model_unavailable",
            Some(AgentCapability::Models),
            Some("agents/writer")
        )]
    );
}

#[tokio::test]
async fn a_model_without_efforts_accepts_only_an_omitted_effort() {
    let inspector = HostInspector::new(vec![HostModel {
        efforts: vec![],
        ..model()
    }])
    .unwrap();
    let mut doc = project();
    assert_eq!(
        blockers(&inspector, &doc).await,
        [blocker(
            "model_unavailable",
            Some(AgentCapability::Models),
            Some("agents/analyst")
        )]
    );
    doc["agents"]["analyst"]["model"] = json!({"name":"demo/model"});
    assert!(matches!(
        inspect_with(&inspector, &doc, &settings(), Usage::Personal)
            .await
            .unwrap(),
        Inspection::Ready(_)
    ));
}

#[tokio::test]
async fn entry_without_typed_input_requires_a_message_unless_settings_allow_automatic_start() {
    let mut doc = project();
    doc["flow"].as_object_mut().unwrap().remove("input");
    let mut options = settings();
    assert_eq!(
        inspect_with(&host(), &doc, &options, Usage::Personal)
            .await
            .unwrap_err(),
        VALIDATION
    );
    options["startMessageRequired"] = json!(false);
    assert!(matches!(
        inspect_with(&host(), &doc, &options, Usage::Personal)
            .await
            .unwrap(),
        Inspection::Ready(_)
    ));
    options["launchFields"] = json!({
        "version":"macro-launch-fields/1",
        "fields":[{"key":"orders","label":"Orders","type":"number","required":true}]
    });
    assert_eq!(
        inspect_with(&host(), &doc, &options, Usage::Personal)
            .await
            .unwrap_err(),
        VALIDATION
    );
}

#[tokio::test]
async fn only_reachable_references_to_external_resources_block_a_plan() {
    let mut doc = project();
    doc["content"] = json!({"brief":{"uri":"https://content.example.test/brief.md"}});
    doc["agents"]["analyst"]["resources"] = json!({"brief":{"uri":"guide.md"}});
    assert!(matches!(
        inspect_with(&host(), &doc, &settings(), Usage::Personal)
            .await
            .unwrap(),
        Inspection::Ready(_)
    ));
    doc["agents"]["analyst"]["resources"]["brief"] = json!({"ref":"brief"});
    assert_eq!(
        blockers(&host(), &doc).await,
        [blocker("source_dependency", None, None)]
    );
}

#[tokio::test]
async fn the_default_only_serves_an_agent_that_names_no_model() {
    let other = HostModel {
        name: "other/model".into(),
        provider_id: "provider-other".into(),
        model_id: "model-other".into(),
        destination: "https://other.example.test/v1".into(),
        efforts: vec!["high".into()],
        local_network: false,
    };
    let variant = HostModel {
        name: "other/model#fast".into(),
        ..other.clone()
    };
    let host = HostInspector::new(vec![model(), other.clone(), variant]).unwrap();
    let with_default = |name| host.clone().with_default_model(Some(name));
    let refused = [blocker(
        "model_unavailable",
        Some(AgentCapability::Models),
        Some("agents/analyst"),
    )];

    // Without a model, then with an effort alone, as the schema allows.
    for requested in [None, Some(json!({})), Some(json!({ "effort": "high" }))] {
        let mut unnamed = project();
        let agent = unnamed["agents"]["analyst"].as_object_mut().unwrap();
        agent.remove("model");
        if let Some(requested) = requested {
            agent.insert("model".into(), requested);
        }
        let inspector = with_default("other/model");
        let Inspection::Ready(needs) =
            inspect_with(&inspector, &unnamed, &settings(), Usage::Personal)
                .await
                .unwrap()
        else {
            panic!("the default resolves {unnamed}");
        };
        assert_eq!(needs.default_model.as_deref(), Some("other/model"));
        assert_eq!(needs.models.len(), 1);
        assert_eq!(needs.models[0].provider_id, other.provider_id);
        assert_eq!(needs.models[0].model_id, other.model_id);
        assert_eq!(needs.models[0].destination, other.destination);
        assert_eq!(
            needs.permissions[0].destination.as_ref(),
            Some(&other.destination)
        );
        // No choice, an unknown one, and a variant that the plan cannot show.
        assert_eq!(blockers(&host, &unnamed).await, refused);
        for name in ["absent/model", "other/model#fast"] {
            assert_eq!(blockers(&with_default(name), &unnamed).await, refused);
        }
    }

    // The effort must be one of the default.
    let mut effort = project();
    effort["agents"]["analyst"]["model"] = json!({ "effort": "low" });
    assert_eq!(
        blockers(&with_default("other/model"), &effort).await,
        refused
    );
    // A named model keeps its own answer, whatever the default is.
    let inspector = with_default("other/model");
    let found = inspect_with(&inspector, &project(), &settings(), Usage::Personal).await;
    let Inspection::Ready(needs) = found.unwrap() else {
        panic!("the named model is available");
    };
    assert_eq!(needs.models[0].model_id, "model-demo");
    assert_eq!(needs.default_model, None);
    let mut unknown = project();
    unknown["agents"]["analyst"]["model"] = json!({ "name": "demo/absent" });
    assert_eq!(blockers(&inspector, &unknown).await, refused);
}

#[tokio::test]
async fn entry_approval_requires_an_enabled_decision_service() {
    let mut document = project();
    let flow = &mut document["flow"];
    flow.as_object_mut().unwrap().remove("input");
    flow["entry"] = json!("review");
    flow["steps"]["review"] =
        json!({"type":"approval","title":"Continue?", "next":{"yes":"summarize", "no":[]}});
    let mut config = settings();
    config["startMessageRequired"] = false.into();
    for enabled in [false, true] {
        let result = inspect_with(
            &host().with_entry_reviews(enabled),
            &document,
            &config,
            Usage::Personal,
        )
        .await
        .unwrap();
        assert_eq!(matches!(result, Inspection::Ready(_)), enabled);
    }
}
