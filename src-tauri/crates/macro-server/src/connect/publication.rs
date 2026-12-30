//! Checks before a chunk is written or a plan is activated. I1 owns the effects.
//! A producer reaches them only through an injected service.
use super::{
    canonical::{date, integer, plan_digest, same, text},
    ensure,
    message::Message,
    operation::Operation,
    plan::{approvals, check_plan},
    receipt::Attempt,
    Check, Code,
};
use serde_json::Value;

/// To call before writing. The cursor must advance with the bytes, in the same
/// durable commit. `Replay` means the last chunk is already stored.
pub fn inspect_chunk(transfer: &Value, request: &Message, now: i64) -> Check<Attempt> {
    ensure(
        request.is_request() && request.operation() == Operation::PublicationChunk,
        "validation_failed",
    )?;
    let chunk = request.body();
    ensure(
        transfer["publication_id"] == chunk["publication_id"],
        "not_found",
    )?;
    ensure(
        now < date(&transfer["expires_at"])? && transfer["state"] != "aborted",
        "transfer_expired",
    )?;
    let part = &transfer[text(&chunk["part"])];
    let last = &part["last_chunk"];
    if !last.is_null() && same(last, chunk, &["offset", "bytes", "sha256"]) {
        return Ok(Attempt::Replay);
    }
    ensure(
        transfer["state"] == "receiving" && chunk["offset"] == part["next_offset"],
        "stale_revision",
    )?;
    ensure(
        integer(&chunk["offset"])? + integer(&chunk["bytes"])? <= integer(&part["bytes"])?,
        "resource_limit",
    )?;
    Ok(Attempt::Execute)
}

/// `plan` is read again on the target. `current` is the active revision, or
/// `None` when the deployment does not exist.
pub fn inspect_confirmation(
    request: &Message,
    plan: &Value,
    current: Option<i64>,
    now: i64,
) -> Check {
    ensure(
        request.is_request() && request.operation() == Operation::PublicationConfirm,
        "validation_failed",
    )?;
    let body = request.body();
    ensure(
        same(plan, request.value(), &["account_id", "instance_id"])
            && plan["publication_id"] == body["publication_id"],
        "not_found",
    )?;
    check_plan(plan).map_err(|_| Code("validation_failed"))?;
    let deployment = &plan["deployment"];
    ensure(
        plan["plan_id"] == body["plan_id"]
            && deployment["deployment_id"] == body["deployment_id"]
            && body["plan_sha256"] == plan_digest(plan)?,
        "plan_changed",
    )?;
    ensure(
        now >= date(&plan["prepared_at"])? && now < date(&plan["expires_at"])?,
        "plan_expired",
    )?;
    let expected = &body["expected_revision"];
    ensure(
        *expected == deployment["base_revision"] && expected.as_i64() == current,
        "stale_revision",
    )?;
    let mut required = approvals(plan);
    let mut given: Vec<_> = super::canonical::items(&body["approvals"])
        .iter()
        .map(text)
        .collect();
    required.sort_unstable();
    given.sort_unstable();
    ensure(required == given, "forbidden")
}
