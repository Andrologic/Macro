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
    fs::write(folder.join("skills/review/notes.md"), "Notes.").unwrap();
    fs::create_dir_all(folder.join("skills/broken")).unwrap();
    fs::write(folder.join("skills/broken/SKILL.md"), "---\n---\n").unwrap();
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
            source: &json!({}),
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
async fn only_readable_skills_of_the_archive_are_accepted() {
    let with = |uri: &str| {
        let mut skill = project();
        skill["skills"] = json!({ "review": { "uri": uri } });
        skill["agents"]["analyst"]["skills"] = json!(["review"]);
        skill
    };
    let packaged = with("skills/review/SKILL.md");
    let result = inspect_with(&host(), &packaged, &settings(), Usage::Personal).await;
    let Inspection::Ready(needs) = result.unwrap() else {
        panic!("the skill is in the archive");
    };
    // A skill is text: the plan holds the same needs as without it.
    let without = inspect_with(&host(), &project(), &settings(), Usage::Personal).await;
    let Inspection::Ready(plain) = without.unwrap() else {
        panic!("every need is resolved");
    };
    assert_eq!(
        format!("{:?}", needs.permissions),
        format!("{:?}", plain.permissions)
    );

    let agent = blocker("source_dependency", None, Some("agents/analyst"));
    let external = blocker("source_dependency", None, None);
    // An invalid skill would only fail at each departure.
    for uri in ["skills/broken/SKILL.md", "skills/review/notes.md"] {
        assert_eq!(
            blockers(&host(), &with(uri)).await,
            [agent.clone()],
            "{uri}"
        );
    }
    let remote = with("https://skills.example.test/review/SKILL.md");
    assert_eq!(blockers(&host(), &remote).await, [external, agent]);

    // A skill gives no access to the script that it describes.
    let mut scripted = packaged;
    scripted["agents"]["analyst"]["permissions"] = json!("workspace");
    let refused = blockers(&host(), &scripted).await;
    assert!(refused
        .iter()
        .all(|found| found.capability == Some(AgentCapability::CustomScripts)));
}

#[tokio::test]
async fn external_content_and_services_are_refused() {
    use AgentCapability::*;
    let agent = Some("agents/analyst");

    let mut external = project();
    external["agents"]["analyst"]["instructions"] =
        json!([{ "uri": "https://content.example.test/guide.md" }]);
    let source = blocker("source_dependency", None, None);
    assert_eq!(blockers(&host(), &external).await, [source]);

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

const SERVICE: &str = "https://mcp.example.test/mcp";

fn origin() -> Value {
    json!({ "library_id": "library-alice", "system_id": "report", "version": 1 })
}

fn declaration(connection: &str) -> McpServer {
    use crate::connections::mcp::{Protocol, SecretDelivery};
    McpServer {
        connection_id: connection.into(),
        origin: McpServer::origin_of(&origin()).unwrap(),
        server: "orders".into(),
        secret_name: "ORDERS_TOKEN".into(),
        delivery: SecretDelivery::Bearer,
        destination: SERVICE.into(),
        protocol: Protocol::Auto,
        read_tools: vec!["read".into(), "list".into()],
    }
}

/// Inspect an agent that has these rules and the server `orders`.
async fn inspect_rules(
    servers: Vec<McpServer>,
    reviews: bool,
    rules: Value,
    edit: impl FnOnce(&mut Value),
    source: Value,
) -> Inspection {
    let mut project = project();
    project["flow"].as_object_mut().unwrap().remove("input");
    project["mcpServers"] = json!({ "orders": { "url": SERVICE } });
    project["secrets"] = json!({ "file": "secrets.json" });
    project["agents"]["analyst"]["mcpServers"] = json!(["orders"]);
    project["agents"]["analyst"]["permissions"] = json!({ "preset": "read-only", "rules": rules });
    edit(&mut project);
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("project")).unwrap();
    fs::write(
        root.path().join("project/secrets.json"),
        r#"{"orders":["ORDERS_TOKEN"]}"#,
    )
    .unwrap();
    let mut settings = settings();
    settings["startMessageRequired"] = json!(false);
    package(root.path(), &project, &settings);
    host()
        .with_entry_reviews(reviews)
        .with_mcp_servers(McpCatalog::of(servers))
        .inspect(ReceivedVersion {
            archive: &root.path().join("archive"),
            settings: &root.path().join("settings"),
            configuration: &json!({ "start_message": null, "inputs": [], "connections": [
                { "component": "mcpServers/orders", "connection_id": "connection-two" }
            ]}),
            source: &source,
            usage: Usage::Personal,
        })
        .await
        .unwrap()
}

fn rule(pattern: &str, effect: &str) -> Value {
    json!([{ "action": "mcp", "match": pattern, "effect": effect }])
}

fn codes(found: Inspection) -> Vec<&'static str> {
    match found {
        Inspection::Blocked(blockers) => blockers.iter().map(|blocker| blocker.code).collect(),
        Inspection::Ready(needs) => panic!("{needs:?}"),
    }
}

#[tokio::test]
async fn only_named_tools_that_the_owner_declared_are_qualified() {
    let one = || vec![declaration("connection-one")];
    let found = inspect_rules(one(), false, rule("orders/read", "allow"), |_| {}, origin()).await;
    let Inspection::Ready(needs) = found else {
        panic!("{found:?}");
    };
    assert_eq!(
        json!(needs.connections),
        json!([{ "component": "mcpServers/orders", "connection_id": "connection-one",
                 "destination": SERVICE, "secret_names": ["ORDERS_TOKEN"] }])
    );
    assert_eq!(needs.permissions.len(), 3);
    assert_eq!(needs.permissions[2].capability, AgentCapability::RemoteMcp);
    assert_eq!(needs.permissions[2].destination.as_deref(), Some(SERVICE));
    assert_eq!(needs.mcp[0].tools, BTreeSet::from(["read".to_owned()]));

    // The choice of the user decides between two accounts.
    let two = || vec![declaration("connection-one"), declaration("connection-two")];
    let found = inspect_rules(two(), false, rule("orders/read", "allow"), |_| {}, origin()).await;
    assert!(matches!(found, Inspection::Ready(needs)
        if needs.connections[0].connection_id == "connection-two"));
    let other = || vec![declaration("connection-one"), declaration("connection-six")];
    let found = inspect_rules(
        other(),
        false,
        rule("orders/read", "allow"),
        |_| {},
        origin(),
    )
    .await;
    assert_eq!(codes(found), ["connection_ambiguous"]);

    // Asking needs a host that can present the request to a person.
    let ask = || rule("orders/read", "ask");
    let found = inspect_rules(one(), false, ask(), |_| {}, origin()).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
    let person = |project: &mut Value| {
        project["agents"]["analyst"]["permissions"]["reviewer"] = json!("person");
    };
    let found = inspect_rules(one(), true, ask(), person, origin()).await;
    assert!(matches!(found, Inspection::Ready(_)), "{found:?}");
    let model = |project: &mut Value| {
        project["agents"]["analyst"]["permissions"]["reviewer"] = json!("model");
    };
    let found = inspect_rules(one(), true, ask(), model, origin()).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
}

/// Preset that writes, denies the shell and the delegation, and has these rules.
fn writer(more: Value) -> Value {
    let mut rules = vec![
        json!({ "action": "shell", "effect": "deny" }),
        json!({ "action": "delegate", "effect": "deny" }),
    ];
    rules.extend(more.as_array().unwrap().clone());
    json!({ "preset": "workspace", "rules": rules })
}

#[tokio::test]
async fn one_agent_may_read_a_named_tool_and_write_its_results() {
    let inspect = |rules: Value, other: Option<Value>| async move {
        let edit = |project: &mut Value| {
            let agents = &mut project["agents"];
            agents["analyst"]["permissions"] = writer(rules);
            if let Some(rules) = other {
                agents["reader"] = agents["analyst"].clone();
                agents["reader"]["permissions"] = json!({ "preset": "read-only", "rules": rules });
                let steps = &mut project["flow"]["steps"];
                steps["summarize"]["next"] = json!("again");
                steps["again"] = json!({ "type": "agent", "agent": "reader", "prompt": "Read." });
            }
        };
        let servers = vec![declaration("connection-one")];
        inspect_rules(servers, true, json!([]), edit, origin()).await
    };
    let allow = |tool: &str| rule(&format!("orders/{tool}"), "allow");
    for other in [None, Some(allow("read"))] {
        let Inspection::Ready(needs) = inspect(allow("read"), other).await else {
            panic!("the agent is refused");
        };
        let shown = needs.permissions.iter();
        let shown: Vec<_> = shown
            .filter(|it| it.component == "agents/analyst")
            .map(|it| (it.capability, it.access))
            .collect();
        assert_eq!(
            shown,
            [
                (AgentCapability::Models, "call"),
                (AgentCapability::PrivateFiles, "read"),
                (AgentCapability::PrivateFiles, "write"),
                (AgentCapability::RemoteMcp, "call"),
            ]
        );
        assert_eq!(needs.mcp[0].tools, BTreeSet::from(["read".to_owned()]));
    }
    // Its preset would also give it the tool that only the other agent names.
    let found = inspect(allow("read"), Some(allow("list"))).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
    // A tool that is not declared, a pattern, a whole server, or no tool at all.
    for rules in [
        allow("cancel"),
        allow("*"),
        rule("orders", "allow"),
        json!([]),
    ] {
        assert!(!codes(inspect(rules, None).await).is_empty());
    }
    // In Argentic, a whole denial also covers the tool allowed beside it.
    let mut denied = allow("read");
    let whole = json!({ "action": "mcp", "effect": "deny" });
    denied.as_array_mut().unwrap().push(whole);
    assert_eq!(
        codes(inspect(denied, None).await),
        ["capability_unavailable"]
    );
}

#[tokio::test]
async fn a_tool_that_could_write_is_never_qualified() {
    let one = || vec![declaration("connection-one")];
    for effect in ["allow", "ask"] {
        for (pattern, code) in [
            ("orders/cancel", "capability_forbidden"),
            ("orders/*", "capability_unavailable"),
            ("orders/rea*", "capability_unavailable"),
            ("orders", "capability_unavailable"),
            ("*/read", "capability_unavailable"),
            ("other/read", "capability_unavailable"),
        ] {
            let found = inspect_rules(one(), true, rule(pattern, effect), |_| {}, origin()).await;
            assert!(codes(found).contains(&code), "{pattern} {effect}");
        }
    }
    for rules in [
        json!([]),
        json!([{ "action": "mcp", "effect": "allow" }]),
        rule("orders/read", "deny"),
        json!([{ "action": "mcp", "match": "orders/read", "effect": "allow" },
               { "action": "write", "effect": "allow" }]),
    ] {
        let found = inspect_rules(one(), true, rules, |_| {}, origin()).await;
        assert!(codes(found).contains(&"capability_unavailable"));
    }
}

#[tokio::test]
async fn a_declaration_only_serves_its_origin_address_and_protocol() {
    let allow = || rule("orders/read", "allow");
    let mut other = origin();
    other["library_id"] = json!("library-bob");
    let one = vec![declaration("connection-one")];
    let found = inspect_rules(one.clone(), true, allow(), |_| {}, other).await;
    assert_eq!(codes(found), ["connection_missing"]);
    let moved = |project: &mut Value| {
        project["mcpServers"]["orders"]["url"] = json!("https://mcp.example.test/other");
    };
    let found = inspect_rules(one, true, allow(), moved, origin()).await;
    assert_eq!(codes(found), ["connection_missing"]);
    let found = inspect_rules(Vec::new(), true, allow(), |_| {}, origin()).await;
    assert_eq!(codes(found), ["connection_missing"]);
    // Argentic opens its sessions with `initialize`.
    let modern = McpServer {
        protocol: crate::connections::mcp::Protocol::Modern,
        ..declaration("connection-one")
    };
    let found = inspect_rules(vec![modern], true, allow(), |_| {}, origin()).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
    // A direct call stays refused, even for a declared tool.
    let call = |project: &mut Value| {
        project["flow"]["steps"]["fetch"] = json!({
            "type": "call", "mcp": { "server": "orders", "tool": "read" }, "next": "summarize"
        });
        project["flow"]["entry"] = json!("fetch");
    };
    let one = vec![declaration("connection-one")];
    let found = inspect_rules(one, true, allow(), call, origin()).await;
    assert_eq!(codes(found), ["capability_unavailable"]);
}

mod perimeter;
mod private_files;
