//! Replays the examples and scenarios that `contracts/…/test.mjs` replays.
use crate::connect::{
    canonical::*, control::*, identity::*, mandate::*, message::Message, operation::*,
    publication::*, receipt::*, rights::*, sealed::*, Check, Code, *,
};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
};

fn directory() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/macro-pilot")
}

fn read(path: impl AsRef<std::path::Path>) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

pub fn fixture(name: &str) -> Value {
    read(directory().join("v2/macro-server/fixtures").join(name))
}

pub fn valid(name: &str) -> Message {
    Message::new(fixture(&format!("valid/{name}.json")))
        .unwrap_or_else(|code| panic!("{name}: {code}"))
}

/// Folders replayed together, as in `test.mjs`.
const ROOTS: [&str; 10] = [
    "",
    "schedule/",
    "launch/",
    "connections/",
    "inventory/",
    "details/",
    "control/",
    "space-rights/",
    "providers/",
    "lifecycle/",
];

/// Valid example of the schedule folder.
pub fn schedule(name: &str) -> Message {
    valid(&format!("../schedule/valid/{name}"))
}

/// Valid example of the launch folder.
pub fn launch(name: &str) -> Message {
    valid(&format!("../launch/valid/{name}"))
}

/// Valid example of the inventory folder.
pub fn inventory(name: &str) -> Message {
    valid(&format!("../inventory/valid/{name}"))
}

/// Valid example of the folder of stops and answers.
pub fn control(name: &str) -> Message {
    valid(&format!("../control/valid/{name}"))
}

/// Valid example of the folder of the providers.
pub fn providers(name: &str) -> Message {
    valid(&format!("../providers/valid/{name}"))
}

/// Valid example of the folder of the MCP connections.
pub fn connections(name: &str) -> Message {
    valid(&format!("../connections/valid/{name}"))
}

/// Valid example of the folder of suspensions and cleared schedules.
pub fn lifecycle(name: &str) -> Message {
    valid(&format!("../lifecycle/valid/{name}"))
}

/// Examples of every folder, without a repeated name.
fn all(kind: &str) -> BTreeMap<String, Value> {
    let mut found = BTreeMap::new();
    for root in ROOTS {
        for (name, value) in examples(&format!("v2/macro-server/fixtures/{root}{kind}")) {
            assert!(found.insert(name.clone(), value).is_none(), "{name}");
        }
    }
    found
}

fn examples(path: &str) -> BTreeMap<String, Value> {
    let files = fs::read_dir(directory().join(path)).unwrap();
    let examples: BTreeMap<_, _> = files
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .map(|path| {
            (
                path.file_stem().unwrap().to_str().unwrap().to_owned(),
                read(path),
            )
        })
        .collect();
    assert!(!examples.is_empty());
    examples
}

pub fn from<T: DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_else(|error| panic!("{error}: {value}"))
}

pub fn code<T>(check: Check<T>) -> Option<&'static str> {
    check.err().map(Code::as_str)
}

#[test]
fn every_valid_example_is_accepted_with_its_answer() {
    let messages: BTreeMap<_, _> = all("valid")
        .into_iter()
        .map(|(name, value)| {
            let message =
                Message::new(value.clone()).unwrap_or_else(|code| panic!("{name}: {code}"));
            let reparsed = Message::parse(&message.to_bytes().unwrap()).unwrap();
            assert_eq!(reparsed.value(), &value, "{name}");
            (name, message)
        })
        .collect();
    let exchanges: Vec<(String, String)> = ROOTS
        .iter()
        .flat_map(|root| -> Vec<_> { from(&fixture(&format!("{root}manifest.json"))["exchanges"]) })
        .collect();
    for (request, _) in &exchanges {
        for (other, answer) in &exchanges {
            let (left, right) = (&messages[request], &messages[answer]);
            let result = left.validate_exchange(right);
            if left.value()["request_id"] != right.value()["request_id"] {
                assert!(result.is_err(), "{request} / {answer}");
            } else if request == other {
                assert_eq!(code(result), None, "{request} / {answer}");
            }
        }
    }
}

#[test]
fn space_rights_proof_matches_only_the_requested_space_and_generation() {
    let example = |kind: &str| {
        fixture(&format!(
            "space-rights/valid/{kind}-mandate-validate-space-rights.json"
        ))
    };
    let request = message(&example("request"));
    for (field, value) in [
        ("space_id", json!("space-bruno-01")),
        ("rights_generation", json!(2)),
    ] {
        let mut response = example("response");
        response["result"]["space_rights"][field] = value;
        assert_eq!(
            code(request.validate_exchange(&message(&response))),
            Some("result_correlation"),
            "{field}"
        );
    }
}

#[test]
fn every_invalid_example_is_refused_for_the_expected_reason() {
    let expected: BTreeMap<String, String> = ROOTS
        .iter()
        .flat_map(|root| -> BTreeMap<_, _> {
            from(&fixture(&format!("{root}manifest.json"))["invalid"])
        })
        .collect();
    let invalid = all("invalid");
    assert!(expected.keys().eq(invalid.keys()));
    for (name, value) in invalid {
        assert_eq!(code(Message::new(value)), Some(&*expected[&name]), "{name}");
    }
}

#[test]
fn messages_of_the_active_protocols_are_refused() {
    for path in ["v1/fixtures/valid", "v2/fixtures/valid"] {
        for (name, value) in examples(path) {
            assert_eq!(code(Message::new(value)), Some("invalid_shape"), "{name}");
        }
    }
    for value in [json!(null), json!(1), json!({}), json!([]), json!("text")] {
        assert_eq!(code(Message::new(value)), Some("invalid_shape"));
    }
}

fn actor(value: &Value) -> Actor {
    let field = |name: &str| value[name].as_str().unwrap().to_owned();
    let active = value["active"] == true;
    if value["kind"] == "instance" {
        return Actor::Instance {
            account_id: field("account_id"),
            instance_id: field("instance_id"),
            active,
        };
    }
    Actor::Session {
        device: device(value),
        active,
    }
}

pub fn device(value: &Value) -> Device {
    let field = |name: &str| value[name].as_str().unwrap().to_owned();
    Device {
        account_id: field("account_id"),
        session_id: field("session_id"),
        device_id: field("device_id"),
    }
}

fn message(value: &Value) -> Message {
    Message::new(value.clone()).unwrap()
}

/// Run one scenario, or return `None` when the instance does not own its rule.
fn run(check: &str, args: &[Value]) -> Option<Check<Value>> {
    let done = |check: Check| check.map(|()| json!({}));
    Some(match check {
        "validateAssociation" => {
            let input = &args[0];
            done(validate_association(
                &input["offer"],
                &message(&input["request"]),
                &from(&input["binding"]),
                input["now"].as_i64().unwrap(),
                None,
            ))
        }
        "validateBindings" => done(validate_bindings(&from::<Vec<Binding>>(&args[0]))),
        "authorizeRequest" => {
            let context = &args[1];
            let rights: Option<Rights> = from(&context["rights"]);
            let capabilities: BTreeSet<Capability> = from(&context["capabilities"]);
            done(authorize(
                &message(&args[0]),
                Scope {
                    actor: &actor(&context["actor"]),
                    binding: &from(&context["binding"]),
                    rights: rights.as_ref(),
                    capabilities: &capabilities,
                },
            ))
        }
        "validateExchange" => done(message(&args[0]).validate_exchange(&message(&args[1]))),
        "inspectRetry" => {
            let stored: Option<Receipt> = from(&args[0]);
            inspect_retry(stored.as_ref(), &message(&args[1]), &device(&args[2])).map(|attempt| {
                json!({ "action": if attempt == Attempt::Replay { "replay" } else { "execute" } })
            })
        }
        "inspectChunk" => inspect_chunk(&args[0], &message(&args[1]), args[2].as_i64().unwrap())
            .map(|attempt| {
                json!({ "action": if attempt == Attempt::Replay { "replay" } else { "append" } })
            }),
        "inspectConfirmation" => {
            let state = &args[1];
            let (current, now) = (state["currentRevision"].as_i64(), &state["now"]);
            done(inspect_confirmation(
                &message(&args[0]),
                &state["plan"],
                current,
                now.as_i64().unwrap(),
            ))
        }
        "inspectStop" => {
            let run: Option<Run> = from(&args[1]["run"]);
            done(inspect_stop(&message(&args[0]), run.as_ref()))
        }
        "inspectAnswer" => {
            let run: Option<Run> = from(&args[1]["run"]);
            let pending: Option<Pending> = from(&args[1]["pending"]);
            done(inspect_answer(
                &message(&args[0]),
                run.as_ref(),
                pending.as_ref(),
            ))
        }
        "evaluateDeparture" => done(evaluate_departure(
            &from(&args[0]),
            &from(&args[1]["scope"]),
            args[1]["now"].as_i64().unwrap(),
            args[1]["lastObservedAt"].as_i64().unwrap(),
        )),
        "inspectSpaceRightsValidation" => {
            done(inspect_space_rights(&message(&args[0]), &from(&args[1])))
        }
        "admitSpaceRightsValidation" => {
            let at = |name: &str| args[3][name].as_i64().unwrap();
            admit_space_rights(
                &from(&args[0]),
                &message(&args[1]),
                &message(&args[2]),
                &SpaceRightsContext {
                    relay_origin: args[3]["relayOrigin"].as_str().unwrap(),
                    started: at("requestStartedAt"),
                    now: at("now"),
                    last_observed: at("lastObservedAt"),
                    applied_through: at("appliedThroughSequence"),
                },
            )
            .map(|validated| json!({ "rights_validated_at_ms": validated }))
        }
        "admitMandateValidation" => {
            let at = |name: &str| args[3][name].as_i64().unwrap();
            admit_validation(
                &from(&args[0]),
                &message(&args[1]),
                &message(&args[2]),
                at("requestStartedAt"),
                at("now"),
                at("appliedThroughSequence"),
            )
            .map(|mandate| json!({ "mandate": mandate }))
        }
        "validateOpened" => {
            let context = &args[2];
            done(check_opened(
                &message(&args[0]),
                &message(&args[1]),
                Peers {
                    device: &device(&context["actor"]),
                    binding: &from(&context["binding"]),
                    device_key: context["deviceEncryptionPublicKey"].as_str().unwrap(),
                    now: context["now"].as_i64().unwrap(),
                },
            ))
        }
        _ => return None,
    })
}

#[test]
fn every_scenario_gives_the_expected_decision() {
    let mut skipped = BTreeSet::new();
    let scenarios = ROOTS
        .iter()
        .flat_map(|root| -> Vec<Value> { from(&fixture(&format!("{root}scenarios.json"))) });
    for scenario in scenarios {
        let check = scenario["check"].as_str().unwrap();
        let Some(result) = run(check, scenario["args"].as_array().unwrap()) else {
            skipped.insert(check.to_owned());
            continue;
        };
        let decision = match result {
            Ok(mut extra) => {
                extra["valid"] = true.into();
                extra["code"] = Value::Null;
                extra
            }
            Err(code) => json!({ "valid": false, "code": code.as_str() }),
        };
        assert_eq!(decision, scenario["expected"], "{}", scenario["name"]);
    }
    // Connect runs `inspectMandateValidation` and the client `inspectRelaunch`,
    // never the instance. The others read the database: `remote.rs`,
    // `lifecycle.rs` and `manual.rs` in `tests/deployment` replay their scenarios.
    let known = [
        "inspectLaunch",
        "inspectLifecycle",
        "inspectMandateValidation",
        "inspectRelaunch",
        "inspectSchedule",
    ];
    assert!(skipped.iter().eq(known), "{skipped:?}");
}

#[test]
fn an_applied_association_stays_readable_after_the_offer_expires() {
    let offer = valid("response-association-read").value()["result"]["offer"].clone();
    let request = valid("request-association-confirm");
    let response = valid("response-association-confirm");
    let binding = from(&response.value()["result"]["receipt"]["result"]["binding"]);
    let late = millis(offer["expires_at"].as_str().unwrap()).unwrap() + 60_000;
    let check = |applied| {
        code(validate_association(
            &offer, &request, &binding, late, applied,
        ))
    };
    assert_eq!(check(None), Some("association_expired"));
    assert_eq!(check(Some(&response)), None);
    let mut other = response.value().clone();
    other["request_id"] = "request-different".into();
    assert_eq!(check(Some(&message(&other))), Some("result_correlation"));
}

/// Each operation needs its own permission and capability, and no other.
#[test]
fn each_permission_and_capability_is_required_alone() {
    let binding: Binding = from(
        &valid("response-association-confirm").value()["result"]["receipt"]["result"]["binding"],
    );
    let full: Rights = from(valid("response-rights-read").value().get("result").unwrap());
    let everything: BTreeSet<_> = [
        Capability::Rights,
        Capability::Publication,
        Capability::Mandates,
        Capability::Receipts,
        Capability::Schedules,
        Capability::Lifecycle,
        Capability::Launch,
        Capability::Connections,
        Capability::Inventory,
        Capability::Details,
        Capability::Stop,
        Capability::Decisions,
        Capability::Providers,
    ]
    .into();
    let mut checked = 0;
    for (name, value) in all("valid") {
        let request = message(&value);
        let session = request.operation().policy().principal == Principal::Session;
        if !request.is_request()
            || !session
            || request.operation().is_association()
            || request.instance_id() != Some(&binding.instance_id)
        {
            continue;
        }
        // Some examples of the inventory name a later generation.
        let mut full = full.clone();
        if let Some(generation) = value["rights_generation"].as_i64() {
            full.generation = generation;
        }
        let actor = Actor::Session {
            device: device(&json!(full)),
            active: true,
        };
        let decide = |rights: &Rights, capabilities: &BTreeSet<_>| {
            code(authorize(
                &request,
                Scope {
                    actor: &actor,
                    binding: &binding,
                    rights: Some(rights),
                    capabilities,
                },
            ))
        };
        assert_eq!(decide(&full, &everything), None, "{name}");
        if let Some(capability) = request.operation().policy().capability {
            let mut others = everything.clone();
            others.remove(&capability);
            assert_eq!(
                decide(&full, &others),
                Some("capability_unavailable"),
                "{name}"
            );
        }
        // `operation.read` follows the permission of the original operation.
        let target = &value["body"]["operation"];
        let source = if target.is_null() {
            request.operation()
        } else {
            from(target)
        };
        if let Some(permission) = source.policy().permission {
            let mut others = full.clone();
            others.permissions.retain(|held| *held != permission);
            assert_eq!(decide(&others, &everything), Some("forbidden"), "{name}");
        }
        let mut elsewhere = full.clone();
        elsewhere.instance_id = "instance-other-01".into();
        assert_eq!(decide(&elsewhere, &everything), Some("forbidden"), "{name}");
        checked += 1;
    }
    assert!(checked > 10);
}

#[test]
fn the_longest_interval_ends_with_the_last_instant_of_the_engine() {
    let check = |hours: i64| {
        let mut value = schedule("request-schedule-create-daily").value().clone();
        value["body"]["timing"]["repeat"] = json!({ "kind": "hourly", "hours": hours });
        code(Message::new(value))
    };
    let first = 1_768_114_800_000;
    let longest = (8_210_266_876_799_999 - first) / 3_600_000;
    assert_eq!(check(longest), None);
    assert_eq!(check(longest + 1), Some("schedule_interval"));
}

#[test]
fn canonical_values_match_the_javascript_rules() {
    let text = json!({ "b": [1, null], "a": "é\n\u{7f}\u{1}" });
    assert_eq!(
        canonical_json(&text).unwrap(),
        "{\"a\":\"é\\n\u{7f}\\u0001\",\"b\":[1,null]}"
    );
    // U+10000 is encoded with surrogates, which sort before U+E000.
    let keys = json!({ "\u{e000}": 1, "\u{10000}": 2 });
    assert_eq!(
        canonical_json(&keys).unwrap(),
        "{\"\u{10000}\":2,\"\u{e000}\":1}"
    );
    for number in ["1.5", "9007199254740992", "1e400"] {
        let value: Value = serde_json::from_str(number).unwrap();
        assert!(canonical_json(&value).is_err(), "{number}");
    }
    let time = "2026-01-10T07:00:10.120Z";
    assert_eq!(timestamp(millis(time).unwrap()).unwrap(), time);
    assert!(millis("2026-02-30T07:00:10Z").is_err());
}

#[test]
fn a_publication_target_requires_an_explicit_lookup_and_publication_rights() {
    let read = inventory("request-inventory-read");
    let answer = inventory("response-inventory-read");
    let mut request = read.value().clone();
    request["body"]["publication_source"] =
        valid("request-publication-begin").value()["body"]["source"].clone();
    let request = Message::new(request).unwrap();
    let mut resolved = answer.value().clone();
    resolved["result"]["publication_target"] =
        json!({"kind":"update","deployment_id":"deployment-restored","expected_revision":4});
    let response = Message::new(resolved.clone()).unwrap();
    request.validate_exchange(&response).unwrap();
    assert_eq!(
        code(read.validate_exchange(&response)),
        Some("result_correlation")
    );
    assert_eq!(
        code(request.validate_exchange(&answer)),
        Some("result_correlation")
    );
    for missing in [
        "deployments.read",
        "deployments.publish",
        "deployments.activate",
    ] {
        let mut denied = resolved.clone();
        denied["result"]["rights"]["permissions"]
            .as_array_mut()
            .unwrap()
            .retain(|p| p != missing);
        if missing == "deployments.read" {
            denied["result"]["deployments"] = Value::Null;
        }
        assert_eq!(code(Message::new(denied)), Some("inventory_rights"));
    }
}

/// As in `test.mjs`: the limit is the size of the message.
#[test]
fn an_inventory_is_bounded_by_its_lists_and_its_size() {
    let example = inventory("response-inventory-read").value().clone();
    let check = |count: usize, text: Value| {
        let mut value = example.clone();
        let result = &mut value["result"];
        let (deployment, run) = (result["deployments"][0].clone(), result["runs"][0].clone());
        let each = |item: &Value, change: &dyn Fn(&mut Value, String)| -> Value {
            let make = |index| {
                let mut item = item.clone();
                change(&mut item, format!("{index:04}"));
                item
            };
            (0..count).map(make).collect()
        };
        result["deployments"] = each(&deployment, &|item, id| {
            item["deployment_id"] = format!("deployment-{id}").into();
            item["mandate_id"] = format!("mandate-{id}").into();
            item["active_run_id"] = format!("run-{id}").into();
        });
        result["runs"] = each(&run, &|item, id| {
            item["run_id"] = format!("run-{id}").into();
            item["report_summary"] = text.clone();
        });
        code(Message::new(value))
    };
    for (count, text, expected) in [
        (128, "a".repeat(200), None),
        (128, "漢".repeat(200), None),
        (128, "😀".repeat(200), Some("message_too_large")),
        (1, String::new(), Some("invalid_shape")),
        (1, "a".repeat(201), Some("invalid_shape")),
        (1, "two\nlines".into(), Some("invalid_shape")),
    ] {
        assert_eq!(check(count, text.into()), expected);
    }
    assert_eq!(check(129, Value::Null), Some("invalid_shape"));
}

#[test]
fn sizes_are_bounded_before_and_after_decoding() {
    let chunk = |size: usize| {
        let data = vec![7; size];
        let mut value = valid("request-publication-chunk-first").value().clone();
        value["body"]["bytes"] = size.into();
        value["body"]["sha256"] = sha256_hex(&data).into();
        value["body"]["data"] = encode_base64(&data).into();
        code(Message::new(value))
    };
    assert_eq!(chunk(96 * 1024), None);
    assert_eq!(chunk(96 * 1024 + 1), Some("invalid_shape"));
    let oversized = vec![b' '; SEALED_BYTES + 1];
    assert_eq!(code(Message::parse(&oversized)), Some("message_too_large"));
}
