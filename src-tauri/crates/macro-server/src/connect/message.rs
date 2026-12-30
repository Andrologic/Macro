//! Shape and internal rules of every message, then request/response matching.
use super::{
    canonical::{
        canonical_json, configuration_digest, date, decode_base64, distinct, integer, items,
        parameters_digest, plan_digest, same, sha256_hex, text, typed,
    },
    ensure,
    identity::{check_offer, Binding},
    mandate::Mandate,
    operation::{Capability, Operation, Permission, Plane},
    plan::{check_plan, check_transfer, connections_distinct, sensitive},
    rights::{Device, Rights, RightsState},
    Check, Code, CAPABILITIES_MS, CONTRACT, DEPLOYMENT_BUSY, MANDATE_MS, MESSAGE_BYTES,
    SCHEDULE_END_MS, SEALED_BYTES,
};
use crate::destination::declared_local;
use jsonschema::{Registry, Validator};
use serde_json::{json, Value};
use std::sync::LazyLock;

const COMMON_ID: &str = "https://schemas.macro.andrologic.ai/macro-pilot/v1/common.schema.json";
const COMMON: &str = include_str!("../../../../../contracts/macro-pilot/v1/common.schema.json");
const SCHEMA: &str =
    include_str!("../../../../../contracts/macro-pilot/v2/macro-server/schema.json");

/// The schemas are part of the binary. No reference is ever fetched.
static SHAPE: LazyLock<Validator> = LazyLock::new(|| validator(&parse(SCHEMA)));

/// Text without a path of the server or a recognizable secret.
static SAFE_TEXT: LazyLock<Validator> =
    LazyLock::new(|| validator(&json!({ "$ref": format!("{COMMON_ID}#/$defs/safeText") })));

fn parse(text: &str) -> Value {
    serde_json::from_str(text).expect("embedded schema")
}

fn validator(schema: &Value) -> Validator {
    let registry = Registry::new()
        .add(COMMON_ID, parse(COMMON))
        .and_then(|registry| registry.prepare())
        .expect("embedded schema registry");
    jsonschema::options()
        .with_registry(&registry)
        .should_validate_formats(true)
        .build(schema)
        .expect("embedded schema")
}

pub(crate) fn is_safe_text(text: &str) -> bool {
    SAFE_TEXT.is_valid(&json!(text))
}

/// Name shown to the user, as the schema limits it.
pub(crate) fn is_label(text: &str) -> bool {
    (1..=120).contains(&text.chars().count()) && is_safe_text(text)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Request,
    Response,
    Error,
    Sealed,
}

/// A message that passed every check that needs no context.
///
/// It proves neither its author, nor a right, nor its freshness. It has no
/// `Debug` output, because a configuration may hold private text.
#[derive(Clone, PartialEq)]
pub struct Message {
    value: Value,
    kind: Kind,
    operation: Operation,
}

impl Message {
    /// Decode and check received bytes. The size is checked before decoding.
    pub fn parse(bytes: &[u8]) -> Check<Self> {
        ensure(bytes.len() <= SEALED_BYTES, "message_too_large")?;
        Self::new(serde_json::from_slice(bytes).map_err(|_| Code("invalid_shape"))?)
    }

    pub fn new(value: Value) -> Check<Self> {
        ensure(SHAPE.is_valid(&value), "invalid_shape")?;
        let size = canonical_json(&value)?.len();
        let (kind, limit) = match text(&value["type"]) {
            "request" => (Kind::Request, MESSAGE_BYTES),
            "response" => (Kind::Response, MESSAGE_BYTES),
            "error" => (Kind::Error, MESSAGE_BYTES),
            "sealed" => (Kind::Sealed, SEALED_BYTES),
            _ => return Err(Code("invalid_shape")),
        };
        ensure(size <= limit, "message_too_large")?;
        let operation = Operation::of(&value["operation"]).ok_or(Code("invalid_shape"))?;
        match kind {
            Kind::Request => check_request(operation, &value)?,
            Kind::Response => check_response(operation, &value)?,
            Kind::Error => check_error(operation, &value)?,
            Kind::Sealed => check_sealed(operation, &value)?,
        }
        Ok(Self {
            value,
            kind,
            operation,
        })
    }

    /// Answer to `request` with a result, checked like a received message.
    pub fn response(request: &Self, result: Value) -> Check<Self> {
        let mut value = request.answer("response")?;
        value["result"] = result;
        let response = Self::new(value)?;
        request.validate_exchange(&response)?;
        Ok(response)
    }

    /// Canonical bytes of the answer to `request` with this result.
    pub(crate) fn response_size(request: &Self, result: &Value) -> Check<usize> {
        let mut value = request.answer("response")?;
        value["result"] = result.clone();
        Ok(canonical_json(&value)?.len())
    }

    /// Refusal of `request`. Internal reasons become `validation_failed`.
    pub fn refusal(request: &Self, code: Code) -> Check<Self> {
        Self::refuse(request, Code(code.wire()), None)
    }

    /// Refusal of a launch whose deployment is occupied, by this run if it is
    /// known. A reserved deadline has none yet.
    pub(crate) fn deployment_busy(request: &Self, active_run: Option<&str>) -> Check<Self> {
        Self::refuse(request, DEPLOYMENT_BUSY, active_run)
    }

    fn refuse(request: &Self, code: Code, active_run: Option<&str>) -> Check<Self> {
        let mut value = request.answer("error")?;
        value["code"] = code.as_str().into();
        value["retryable"] = code.retryable().into();
        if let Some(run) = active_run {
            value["active_run_id"] = run.into();
        }
        if code.as_str() == "capability_unavailable" {
            value["capability"] = json!(request.operation.policy().capability);
        }
        let error = Self::new(value)?;
        request.validate_exchange(&error)?;
        Ok(error)
    }

    fn answer(&self, kind: &str) -> Check<Value> {
        let request = self.request()?;
        let mut value = json!({ "contract": CONTRACT, "type": kind });
        for field in ["request_id", "account_id", "instance_id", "operation"] {
            if let Some(content) = request.get(field) {
                value[field] = content.clone();
            }
        }
        Ok(value)
    }

    pub fn value(&self) -> &Value {
        &self.value
    }

    pub fn operation(&self) -> Operation {
        self.operation
    }

    pub fn account_id(&self) -> &str {
        text(&self.value["account_id"])
    }

    pub fn instance_id(&self) -> Option<&str> {
        self.value["instance_id"].as_str()
    }

    pub fn is_request(&self) -> bool {
        self.kind == Kind::Request
    }

    pub fn is_response(&self) -> bool {
        self.kind == Kind::Response
    }

    pub fn is_sealed(&self) -> bool {
        self.kind == Kind::Sealed
    }

    /// Body of a request, `null` for any other message.
    pub(super) fn body(&self) -> &Value {
        &self.value["body"]
    }

    /// Result of a response, `null` for any other message.
    pub(super) fn result(&self) -> &Value {
        &self.value["result"]
    }

    /// Code of an error message.
    pub(super) fn error_code(&self) -> Option<Code> {
        let code = self.value["code"]
            .as_str()
            .filter(|_| self.kind == Kind::Error)?;
        error_code(code)
    }

    pub(super) fn request(&self) -> Check<&Value> {
        ensure(self.is_request(), "validation_failed")?;
        Ok(&self.value)
    }

    /// Canonical bytes, as sent or sealed.
    pub fn to_bytes(&self) -> Check<Vec<u8>> {
        canonical_json(&self.value).map(String::into_bytes)
    }

    /// Match an answer with the request that was really sent.
    pub fn validate_exchange(&self, answer: &Self) -> Check {
        ensure(
            self.is_request() && matches!(answer.kind, Kind::Response | Kind::Error),
            "exchange_type",
        )?;
        ensure(
            same(
                &self.value,
                &answer.value,
                &["request_id", "account_id", "instance_id", "operation"],
            ),
            "exchange_correlation",
        )?;
        let matches = answer.kind == Kind::Error || self.matches_result(answer.result())?;
        ensure(matches, "result_correlation")
    }

    fn matches_result(&self, result: &Value) -> Check<bool> {
        let body = self.body();
        let receipt = &result["receipt"];
        if self.operation == Operation::OperationRead {
            return Ok(same(body, receipt, &["operation_id", "operation"]));
        }
        if !receipt.is_null() {
            return Ok(receipt["operation_id"] == body["operation_id"]
                && receipt["parameters_sha256"] == parameters_digest(&self.value)?
                && (receipt["state"] != "applied" || self.matches_effect(&receipt["result"])?));
        }
        Ok(match self.operation {
            Operation::AssociationRead => {
                result["offer"]["association_id"] == body["association_id"]
            }
            Operation::RightsPublish => {
                canonical_json(&result["rights"])? == canonical_json(&body["rights"])?
            }
            Operation::PublicationChunk => {
                let part = &result[text(&body["part"])];
                result["publication_id"] == body["publication_id"]
                    && integer(&part["next_offset"])?
                        == integer(&body["offset"])? + integer(&body["bytes"])?
                    && part["last_chunk"]["sha256"] == body["sha256"]
            }
            Operation::PublicationStatus => result["publication_id"] == body["publication_id"],
            Operation::PublicationPrepare if result["outcome"] == "blocked" => {
                result["publication_id"] == body["publication_id"]
            }
            Operation::PublicationPrepare => {
                result["plan"]["publication_id"] == body["publication_id"]
                    && result["plan"]["configuration_sha256"]
                        == configuration_digest(&body["configuration"])?
            }
            Operation::ProvidersConfigure => {
                let (asked, stored) = (items(&body["providers"]), items(&result["connections"]));
                let mut matches = same(result, body, &["operation_id", "default_model"])
                    && integer(&result["generation"])?
                        == integer(&body["expected_generation"])? + 1
                    && asked.len() == stored.len();
                for (provider, connection) in asked.iter().zip(stored) {
                    let key = &provider["key"];
                    matches &= same(provider, connection, &["connection_id"])
                        && (key.is_null()
                            || (connection["active"] == true
                                && integer(&connection["generation"])?
                                    == integer(&key["expected_generation"])? + 1));
                }
                matches
            }
            Operation::ProvidersRenew => {
                same(result, body, &["operation_id", "connection_id"])
                    && integer(&result["generation"])? == integer(&body["expected_generation"])? + 1
            }
            Operation::ProvidersRevoke => same(result, body, &["operation_id", "connection_id"]),
            Operation::InventoryRead => {
                let context = body["include_context"] == true;
                result["rights"]["generation"] == self.value["rights_generation"]
                    && body.get("publication_source").is_some()
                        == result.get("publication_target").is_some()
                    && items(&result["runs"])
                        .iter()
                        .all(|run| run.get("version").is_some() == context)
                    && (context
                        || items(&result["deployments"])
                            .iter()
                            .all(|d| d.get("launch_context").is_none()))
                    && (body["include_schedule_details"] == true
                        || items(&result["deployments"])
                            .iter()
                            .all(|d| d["schedule"].get("details").is_none()))
                    && (body["include_departures"] == true
                        || items(&result["deployments"])
                            .iter()
                            .all(|d| d.get("departures").is_none()))
            }
            // A next page is about the same content and starts where the last one ended.
            Operation::RunRead => {
                let (cursor, first) = (&body["cursor"], &result["parts"][0]);
                same(result, body, &["run_id", "thread_id"])
                    && if cursor.is_null() {
                        first.is_null() || (first["index"] == 0 && first["offset"] == 0)
                    } else {
                        result["content_sha256"] == cursor["content_sha256"]
                            && first["index"] == cursor["part"]
                            && first["offset"] == cursor["offset"]
                    }
            }
            Operation::ConnectionsAuthorize => same(result, body, &["connection_id"]),
            Operation::ConnectionsAdd | Operation::ConnectionsRenew => {
                same(result, body, &["operation_id", "connection_id"])
                    && integer(&result["generation"])? == integer(&body["expected_generation"])? + 1
            }
            // A write that was interrupted may use one more generation.
            Operation::ConnectionsRevoke => {
                same(result, body, &["operation_id", "connection_id"])
                    && integer(&result["generation"])? > integer(&body["expected_generation"])?
            }
            Operation::MandateRead => result["mandate"]["deployment_id"] == body["deployment_id"],
            Operation::MandateSync => result["after_sequence"] == body["after_sequence"],
            Operation::MandateValidate => {
                let rights_match = match (body.get("space_rights"), result.get("space_rights")) {
                    (None, None) => true,
                    (Some(asked), Some(proof)) => {
                        same(asked, proof, &["space_id", "rights_generation"])
                    }
                    _ => false,
                };
                rights_match
                    && body.as_object().is_some_and(|body| {
                        body.iter()
                            .all(|(key, value)| key == "space_rights" || result[key] == *value)
                    })
            }
            _ => true,
        })
    }

    /// Whether an applied receipt describes the requested effect.
    fn matches_effect(&self, result: &Value) -> Check<bool> {
        let body = self.body();
        Ok(match self.operation {
            Operation::AssociationConfirm => same(
                &result["binding"],
                body,
                &["association_id", "offer_sha256"],
            ),
            Operation::RightsSet => {
                let sorted = |value: &Value| {
                    let mut names: Vec<_> =
                        items(value).iter().map(text).map(String::from).collect();
                    names.sort();
                    names
                };
                same(result, body, &["session_id", "device_id"])
                    && integer(&result["generation"])? == integer(&body["expected_generation"])? + 1
                    && sorted(&result["permissions"]) == sorted(&body["permissions"])
            }
            Operation::PublicationBegin => {
                result["state"] == "receiving"
                    && ["archive", "settings"].iter().all(|part| {
                        same(&result[part], &body[part], &["bytes", "sha256"])
                            && result[part]["next_offset"] == 0
                    })
            }
            Operation::PublicationConfirm => {
                let expected = &body["expected_revision"];
                let expected = if expected.is_null() {
                    0
                } else {
                    integer(expected)?
                };
                same(result, body, &["publication_id", "plan_sha256"])
                    && result["deployment"]["deployment_id"] == body["deployment_id"]
                    && integer(&result["deployment"]["revision"])? == expected + 1
            }
            Operation::PublicationAbort => result["publication_id"] == body["publication_id"],
            Operation::MandateRevoke => same(
                result,
                body,
                &["mandate_id", "mandate_revision", "deployment_id"],
            ),
            // A repeated hour moves the departure to its first occurrence.
            Operation::ScheduleCreate => {
                result["deployment_id"] == body["deployment_id"]
                    && result["deployment_revision"] == body["expected_revision"]
                    && integer(&result["first_at_ms"])? <= integer(&body["timing"]["first_at_ms"])?
            }
            Operation::RunLaunch
            | Operation::DeploymentSuspend
            | Operation::DeploymentResume
            | Operation::ScheduleClear => {
                result["deployment_id"] == body["deployment_id"]
                    && result["deployment_revision"] == body["expected_revision"]
            }
            Operation::RunStop => result["run_id"] == body["run_id"],
            Operation::QuestionAnswer | Operation::ApprovalResolve => {
                same(result, body, &["run_id", "thread_id", "request_id"])
            }
            _ => false,
        })
    }
}

fn error_code(code: &str) -> Option<Code> {
    Code::known(code).or((code == DEPLOYMENT_BUSY.as_str()).then_some(DEPLOYMENT_BUSY))
}

fn check_error(operation: Operation, value: &Value) -> Check {
    let code = error_code(text(&value["code"])).ok_or(Code("invalid_shape"))?;
    ensure(value["retryable"] == code.retryable(), "error_retry")?;
    ensure(
        (code.as_str() == "capability_unavailable") == value.get("capability").is_some(),
        "error_capability",
    )?;
    ensure(
        operation.is_association() != value.get("instance_id").is_some(),
        "error_scope",
    )?;
    ensure(
        if code == DEPLOYMENT_BUSY {
            operation == Operation::RunLaunch
        } else {
            value.get("active_run_id").is_none()
        },
        "error_busy",
    )
}

fn check_sealed(operation: Operation, value: &Value) -> Check {
    ensure(
        operation.policy().plane == Plane::Instance,
        "sealed_operation",
    )?;
    ensure(
        value["sender_public_key"] != value["recipient_public_key"],
        "key_reused",
    )?;
    ensure(
        decode_base64(text(&value["ciphertext"])).is_some(),
        "sealed_encoding",
    )
}

fn check_request(operation: Operation, message: &Value) -> Check {
    let body = &message["body"];
    match operation {
        Operation::MandateSync => ensure(
            body.get("applied_through_sequence")
                .is_none_or(|ack| ack == &body["after_sequence"]),
            "revocation_order",
        ),
        Operation::RightsSet => ensure(
            items(&body["permissions"]).is_empty()
                == body["device_encryption_public_key"].is_null(),
            "device_key",
        ),
        Operation::RightsPublish => {
            ensure(
                same(&body["rights"], message, &["account_id", "instance_id"]),
                "result_scope",
            )?;
            typed::<Rights>(&body["rights"])?.check()
        }
        Operation::PublicationChunk => {
            let bytes = decode_base64(text(&body["data"])).ok_or(Code("chunk_encoding"))?;
            ensure(body["bytes"] == bytes.len(), "chunk_length")?;
            ensure(body["sha256"] == sha256_hex(&bytes), "integrity_failed")
        }
        Operation::ProvidersConfigure => {
            let secure = |item: &Value| {
                let destination = text(&item["destination"]);
                destination.starts_with("https://") || declared_local(destination)
            };
            ensure(
                items(&body["providers"]).iter().all(secure),
                "insecure_destination",
            )?;
            check_providers(body)
        }
        Operation::PublicationPrepare => check_configuration(&body["configuration"]),
        Operation::ConnectionsAuthorize => {
            let declaration = &body["declaration"];
            ensure(
                text(&declaration["destination"]).starts_with("https://"),
                "insecure_destination",
            )?;
            let account = declaration["delivery"]["kind"] == "account";
            ensure(
                account && !declaration["secret_name"].is_null(),
                "connection_secret",
            )
        }
        Operation::ConnectionsAdd => {
            let declaration = &body["declaration"];
            ensure(
                text(&declaration["destination"]).starts_with("https://"),
                "insecure_destination",
            )?;
            let keyless = declaration["delivery"]["kind"] == "none";
            ensure(
                named_secret(declaration) && keyless == body["secret"].is_null(),
                "connection_secret",
            )
        }
        Operation::QuestionAnswer => ensure(
            body["answer"]["kind"] != "text" || filled(text(&body["answer"]["text"]), 16_384),
            "invalid_input",
        ),
        Operation::ScheduleCreate => {
            let timing = &body["timing"];
            let longest = (SCHEDULE_END_MS - integer(&timing["first_at_ms"])?) / 3_600_000;
            let repeat = &timing["repeat"];
            ensure(
                repeat["kind"] != "hourly" || integer(&repeat["hours"])? <= longest,
                "schedule_interval",
            )
        }
        _ => Ok(()),
    }
}

/// A default model is required as soon as a provider is declared.
fn check_providers(value: &Value) -> Check {
    let providers = items(&value["providers"]);
    let models: Vec<_> = providers
        .iter()
        .flat_map(|provider| items(&provider["models"]))
        .map(|model| text(&model["name"]))
        .collect();
    let unique = |field: &str| distinct(providers.iter().map(|item| text(&item[field])));
    ensure(
        unique("connection_id") && unique("provider_id") && distinct(&models),
        "duplicate_provider",
    )?;
    let valid = match value["default_model"].as_str() {
        None => providers.is_empty(),
        Some(name) => models.contains(&name),
    };
    ensure(valid, "provider_default")
}

/// Without a secret, there is neither a name nor a header to approve.
fn named_secret(declaration: &Value) -> bool {
    (declaration["delivery"]["kind"] == "none") == declaration["secret_name"].is_null()
}

fn check_configuration(configuration: &Value) -> Check {
    let inputs = items(&configuration["inputs"]);
    ensure(
        distinct(inputs.iter().map(|item| text(&item["key"]))),
        "duplicate_input",
    )?;
    ensure(
        connections_distinct(&configuration["connections"]),
        "duplicate_connection",
    )?;
    let start = &configuration["start_message"];
    ensure(
        start.is_null() || filled(text(start), 16_384),
        "invalid_input",
    )?;
    let valid = inputs.iter().all(|item| match text(&item["type"]) {
        "text" => filled(text(&item["value"]), 4_096),
        "number" => valid_number(text(&item["value"])),
        _ => true,
    });
    ensure(valid, "invalid_input")
}

fn filled(value: &str, limit: usize) -> bool {
    !blank(value) && value.len() <= limit
}

/// Same definition of white space as JavaScript's `trim`.
fn blank(value: &str) -> bool {
    value
        .chars()
        .all(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Finite, and exact when it is an integer.
fn valid_number(value: &str) -> bool {
    value.parse::<f64>().is_ok_and(|number| {
        number.is_finite() && (number.fract() != 0.0 || number.abs() < 9_007_199_254_740_992.0)
    })
}

fn check_response(operation: Operation, message: &Value) -> Check {
    let result = &message["result"];
    let scoped = |value: &Value| same(value, message, &["account_id", "instance_id"]);
    if let Some(receipt) = result.get("receipt") {
        ensure(
            receipt["actor"]["account_id"] == message["account_id"]
                && message
                    .get("instance_id")
                    .is_none_or(|instance| receipt["instance_id"] == *instance),
            "receipt_scope",
        )?;
        return check_receipt(receipt);
    }
    match operation {
        Operation::AssociationRead => check_offer(&result["offer"], &result["offer_sha256"]),
        Operation::ConnectionsRead => {
            let connections = items(&result["connections"]).iter();
            ensure(
                distinct(connections.map(|item| text(&item["connection_id"]))),
                "duplicate_connection",
            )?;
            let mut declared = items(&result["connections"])
                .iter()
                .map(|item| &item["declaration"])
                .filter(|declaration| !declaration.is_null());
            ensure(declared.all(named_secret), "connection_secret")
        }
        Operation::CapabilitiesRead => {
            ensure(
                result["instance_id"] == message["instance_id"],
                "result_scope",
            )?;
            check_capabilities(result)
        }
        Operation::RightsRead => {
            ensure(scoped(result), "result_scope")?;
            typed::<Rights>(result)?.check()
        }
        Operation::ProvidersRead => {
            let connections = items(&result["connections"]).iter();
            ensure(
                distinct(connections.map(|item| text(&item["connection_id"]))),
                "duplicate_provider",
            )?;
            check_providers(result)
        }
        Operation::InventoryRead => {
            ensure(scoped(&result["rights"]), "result_scope")?;
            check_inventory(result)
        }
        Operation::RunRead => check_run_detail(result),
        Operation::RightsPublish => {
            ensure(scoped(&result["rights"]), "result_scope")?;
            typed::<Rights>(&result["rights"])?.check()
        }
        Operation::PublicationChunk | Operation::PublicationStatus => check_transfer(result),
        Operation::PublicationPrepare if result["outcome"] == "blocked" => Ok(()),
        Operation::PublicationPrepare => {
            let plan = &result["plan"];
            ensure(scoped(plan), "result_scope")?;
            check_plan(plan)?;
            ensure(
                result["plan_sha256"] == plan_digest(plan)?,
                "integrity_failed",
            )
        }
        Operation::MandateRead => check_mandate_read(message),
        Operation::MandateSync => check_sync(result),
        Operation::MandateValidate => {
            let lifetime = date(&result["expires_at"])? - date(&result["validated_at"])?;
            ensure(lifetime > 0 && lifetime <= MANDATE_MS, "mandate_lifetime")?;
            if let Some(proof) = result.get("space_rights") {
                ensure(scoped(proof), "result_scope")?;
                ensure(
                    same(proof, result, &["validated_at", "applied_through_sequence"]),
                    "space_rights_mismatch",
                )?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn check_capabilities(value: &Value) -> Check {
    let lifetime = date(&value["expires_at"])? - date(&value["observed_at"])?;
    ensure(
        lifetime > 0 && lifetime <= CAPABILITIES_MS,
        "capabilities_lifetime",
    )?;
    ensure(
        value["usage"] != "invited"
            || !Capability::PERSONAL
                .iter()
                .any(|personal| items(&value["capabilities"]).contains(&json!(personal))),
        "capability_forbidden",
    )?;
    let agents = items(&value["agent_capabilities"]);
    ensure(
        distinct(agents.iter().map(|item| text(&item["capability"]))),
        "duplicate_capability",
    )?;
    for item in agents {
        let unavailable = item["state"] == "unavailable";
        ensure(unavailable != item["reason"].is_null(), "capability_reason")?;
        ensure(
            item["capability"] != "browser_automation" || unavailable,
            "capability_forbidden",
        )?;
        if sensitive(&item["capability"]) {
            ensure(item["state"] != "available", "approval_required")?;
            ensure(
                value["usage"] != "invited" || unavailable,
                "capability_forbidden",
            )?;
        }
    }
    Ok(())
}

/// A section is `null` exactly when the right to read it is missing, and no other
/// field reveals it.
fn check_inventory(result: &Value) -> Check {
    let rights: Rights = typed(&result["rights"])?;
    let has = |permission| rights.permissions.contains(&permission);
    let (deployments, runs) = (&result["deployments"], &result["runs"]);
    ensure(
        rights.state == RightsState::Granted
            && has(Permission::ServerRead)
            && (result.get("publication_target").is_none() || rights.can_resolve_publication())
            && deployments.is_null() != has(Permission::DeploymentsRead)
            && runs.is_null() != has(Permission::RunsRead),
        "inventory_rights",
    )?;
    let revealed = |item: &Value| {
        !item["last_result"].is_null()
            || !item["active_run_id"].is_null()
            || item.get("departures").is_some()
    };
    ensure(
        !runs.is_null()
            || (result["runs_truncated"] == false && !items(deployments).iter().any(revealed)),
        "inventory_rights",
    )?;
    let linked = !deployments.is_null();
    let (deployments, runs) = (items(deployments), items(runs));
    ensure(
        (has(Permission::RunsLaunch)
            || has(Permission::SchedulesManage)
            || deployments
                .iter()
                .all(|d| d.get("launch_context").is_none()))
            && (has(Permission::SchedulesManage)
                || deployments
                    .iter()
                    .all(|d| d["schedule"].get("details").is_none()))
            && (linked || runs.iter().all(|run| run.get("deployment_id").is_none())),
        "inventory_rights",
    )?;
    ensure(
        runs.iter().all(|run| {
            let context = run.get("version").is_some();
            run.get("started_at_ms").is_some() == context
                && run.get("deployment_id").is_some() == (linked && context)
        }),
        "inventory_run",
    )?;
    let unique = |list: &[Value], field: &str| distinct(list.iter().map(|item| text(&item[field])));
    let occupied: Vec<&str> = deployments
        .iter()
        .filter_map(|item| item["active_run_id"].as_str())
        .collect();
    let requests_distinct = |run: &Value| {
        let requests = items(&run["requests"]).iter();
        distinct(requests.map(|item| (text(&item["thread_id"]), text(&item["request_id"]))))
    };
    ensure(
        unique(deployments, "deployment_id")
            && unique(deployments, "mandate_id")
            && unique(runs, "run_id")
            && distinct(&occupied)
            && runs.iter().all(requests_distinct),
        "inventory_duplicate",
    )?;
    let live = |run: &Value| matches!(text(&run["status"]), "active" | "paused" | "stopping");
    ensure(
        runs.iter()
            .all(|run| live(run) || items(&run["requests"]).is_empty()),
        "inventory_run",
    )?;
    for deployment in deployments {
        let mut previous = i64::MAX;
        for entry in items(&deployment["departures"]) {
            let due = integer(&entry["due_at_ms"])?;
            ensure(
                integer(&entry["first_due_at_ms"])? <= due && due <= previous,
                "inventory_run",
            )?;
            previous = due;
            if let Some(id) = entry.get("blocking_run_id") {
                ensure(
                    matches!(text(&entry["reason"]), "deployment_busy" | "space_busy")
                        && runs.iter().any(|run| live(run) && run["run_id"] == *id),
                    "inventory_run",
                )?;
            }
        }
    }
    // A run in progress is never removed from the list, even a truncated one.
    ensure(
        deployments.iter().all(|item| {
            item["active_run_id"].is_null()
                || runs.iter().any(|run| {
                    live(run)
                        && run["run_id"] == item["active_run_id"]
                        && (run.get("deployment_id").is_none()
                            || run["deployment_id"] == item["deployment_id"])
                })
        }),
        "inventory_run",
    )
}

/// A page is a continuous sequence. Only its last part may be cut, and `next` is
/// exactly what follows.
fn check_run_detail(result: &Value) -> Check {
    let thread = &result["thread_id"];
    let status = text(&result["status"]);
    let live = matches!(status, "active" | "paused");
    let parts = items(&result["parts"]);
    for part in parts {
        let request = &part["request"];
        let valid = request.is_null() == (part["section"] == "report")
            && if request.is_null() {
                part["index"] == 0 && thread.is_null() && !live && status != "stopping"
            } else {
                let state = text(&request["state"]);
                (thread.is_null() || items(&request["thread_ids"]).contains(thread))
                    && (!matches!(state, "open" | "submitted")
                        || (live && request["closed_at_ms"].is_null()))
                    && (request["outcome"].is_null() || matches!(state, "submitted" | "resolved"))
            };
        ensure(valid, "detail_part")?;
    }
    let next = &result["next"];
    let (Some(first), Some(last)) = (parts.first(), parts.last()) else {
        return ensure(next.is_null(), "detail_order");
    };
    let start = integer(&first["index"])?;
    for (at, part) in parts.iter().enumerate() {
        ensure(
            integer(&part["index"])? == start + at as i64
                && (at == 0 || part["offset"] == 0)
                && (at + 1 == parts.len() || part["complete"] == true),
            "detail_order",
        )?;
    }
    let (index, offset) = (integer(&last["index"])?, integer(&last["offset"])?);
    let length = text(&last["text"]).chars().count() as i64;
    // A cut part always moves forward: a read comes to an end.
    ensure(
        if last["complete"] == true {
            next.is_null() || *next == json!({ "part": index + 1, "offset": 0 })
        } else {
            length > 0 && *next == json!({ "part": index, "offset": offset + length })
        },
        "detail_order",
    )
}

fn check_mandate_read(message: &Value) -> Check {
    let result = &message["result"];
    let mandate: Mandate = typed(&result["mandate"])?;
    ensure(
        same(&result["mandate"], message, &["account_id", "instance_id"]),
        "result_scope",
    )?;
    let observed = date(&result["observed_at"])?;
    let expected = if mandate.is_revoked() {
        "revoked"
    } else {
        ensure(observed >= mandate.validated_ms()?, "clock_untrusted")?;
        if observed < mandate.expires_ms()? {
            "allowed"
        } else {
            "expired"
        }
    };
    mandate.check()?;
    ensure(result["departures"] == expected, "mandate_state")
}

/// The sequence has no gap, so a missing revocation is always detected.
fn check_sync(result: &Value) -> Check {
    let after = integer(&result["after_sequence"])?;
    let revocations = items(&result["revocations"]);
    let mut last = after;
    for revocation in revocations {
        ensure(
            integer(&revocation["sequence"])? == last + 1,
            "revocation_order",
        )?;
        last += 1;
    }
    ensure(
        integer(&result["through_sequence"])? == last
            && (result["complete"] == true || !revocations.is_empty()),
        "revocation_order",
    )
}

/// Internal rules of a receipt, whether received or about to be stored.
pub(super) fn check_receipt(receipt: &Value) -> Check {
    if !receipt["completed_at"].is_null() {
        ensure(
            date(&receipt["completed_at"])? >= date(&receipt["recorded_at"])?,
            "receipt_time",
        )?;
    }
    let operation = Operation::of(&receipt["operation"]).ok_or(Code("invalid_shape"))?;
    let association = operation == Operation::AssociationConfirm;
    if receipt["state"] != "applied" {
        return ensure(
            association || !receipt["instance_id"].is_null(),
            "receipt_scope",
        );
    }
    let instance = receipt["instance_id"]
        .as_str()
        .ok_or(Code("receipt_scope"))?;
    let actor: Device = typed(&receipt["actor"])?;
    let result = &receipt["result"];
    match operation {
        Operation::AssociationConfirm => {
            let binding: Binding = typed(&result["binding"])?;
            let rights: Rights = typed(&result["rights"])?;
            ensure(
                binding.account_id == actor.account_id
                    && binding.instance_id == instance
                    && rights.belongs_to(&actor)
                    && rights.instance_id == instance
                    && rights.generation == 1,
                "receipt_scope",
            )?;
            binding.check()?;
            ensure(rights.state == RightsState::Granted, "rights_state")?;
            rights.check()
        }
        Operation::RightsSet => {
            let rights: Rights = typed(result)?;
            ensure(
                rights.account_id == actor.account_id && rights.instance_id == instance,
                "receipt_scope",
            )?;
            rights.check()
        }
        Operation::PublicationBegin => check_transfer(result),
        Operation::ScheduleCreate => ensure(
            integer(&result["first_at_ms"])? > date(&receipt["recorded_at"])?,
            "schedule_date",
        ),
        Operation::PublicationConfirm => {
            let mandate: Mandate = typed(&result["mandate"])?;
            let deployment = &result["deployment"];
            ensure(
                mandate.account_id == actor.account_id && mandate.instance_id == instance,
                "receipt_scope",
            )?;
            ensure(
                !mandate.is_revoked()
                    && deployment["deployment_id"] == *mandate.deployment_id
                    && deployment["revision"] == mandate.deployment_revision
                    && result["plan_sha256"] == *mandate.plan_sha256,
                "mandate_scope",
            )?;
            ensure(
                deployment["revision"] != 1
                    || (deployment["schedule"] == "none" && deployment["state"] == "active"),
                "activation_effect",
            )?;
            mandate.check()
        }
        _ => Ok(()),
    }
}
