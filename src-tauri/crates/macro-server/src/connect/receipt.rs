//! Durable receipts. The target stores a receipt with its effect, in the same
//! transaction, under the account, the instance and `operation_id`.
use super::{
    canonical::{parameters_digest, text, timestamp, untyped},
    ensure,
    message::{check_receipt, Message},
    operation::Operation,
    rights::Device,
    Check,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptState {
    Pending,
    Applied,
    Rejected,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub operation_id: String,
    pub operation: Operation,
    pub actor: Device,
    pub instance_id: Option<String>,
    pub parameters_sha256: String,
    pub state: ReceiptState,
    pub recorded_at: String,
    pub completed_at: Option<String>,
    pub result: Value,
    pub failure: Option<String>,
}

/// What to do with a mutation that is authorized.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Attempt {
    Execute,
    /// Return the stored receipt without any effect.
    Replay,
}

impl Receipt {
    /// Receipt of an effect that is committed together with it.
    pub fn applied(request: &Message, actor: &Device, now: i64, result: Value) -> Check<Self> {
        let at = timestamp(now)?;
        let receipt = Self {
            operation_id: text(&request.body()["operation_id"]).to_owned(),
            operation: request.operation(),
            actor: actor.clone(),
            instance_id: request.instance_id().map(str::to_owned),
            parameters_sha256: parameters_digest(request.request()?)?,
            state: ReceiptState::Applied,
            recorded_at: at.clone(),
            completed_at: Some(at),
            result,
            failure: None,
        };
        check_receipt(&untyped(&receipt)?)?;
        Ok(receipt)
    }
}

/// Decide between a first execution and a replay. `stored` is the receipt found
/// for this account, instance and `operation_id`. Any difference is a conflict.
pub fn inspect_retry(
    stored: Option<&Receipt>,
    request: &Message,
    actor: &Device,
) -> Check<Attempt> {
    let Some(stored) = stored else {
        return Ok(Attempt::Execute);
    };
    ensure(
        request.body()["operation_id"] == *stored.operation_id
            && request.operation() == stored.operation
            && stored.actor == *actor
            && stored.parameters_sha256 == parameters_digest(request.request()?)?,
        "operation_conflict",
    )?;
    Ok(Attempt::Replay)
}
