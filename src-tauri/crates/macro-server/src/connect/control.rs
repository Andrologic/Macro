//! Decisions about a stop or an answer, from the state read in the journal of the
//! engine. Nothing here reads or writes anything.
use super::{canonical::text, ensure, message::Message, operation::Operation, Check, Code};
use serde::Deserialize;

/// Operations that act on a run in progress.
pub fn is_control(operation: Operation) -> bool {
    matches!(
        operation,
        Operation::RunStop | Operation::QuestionAnswer | Operation::ApprovalResolve
    )
}

/// Run read on the target, with the status that the inventory shows.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    pub account_id: String,
    pub instance_id: String,
    pub run_id: String,
    pub status: String,
}

/// Who must answer a request: a question and an approval need different rights.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Question,
    Approval,
}

/// Answers that a device can send.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerKind {
    Text,
    Decline,
    Accept,
    Refuse,
}

/// Request read in the journal of the engine, once its deadline is applied.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pending {
    pub run_id: String,
    pub request_id: String,
    /// Every thread that waits for this request.
    pub thread_ids: Vec<String>,
    pub kind: RequestKind,
    pub open: bool,
    /// An operator suspended the turn.
    pub held: bool,
    /// Answers that the target can translate, given what the user could read.
    pub accepts: Vec<AnswerKind>,
}

/// A run that ended, or that is being stopped, accepts nothing more.
fn inspect_run(run: &Run) -> Check {
    ensure(
        matches!(run.status.as_str(), "active" | "paused"),
        "stale_revision",
    )
}

/// The run named by the request, if it belongs to the same instance.
fn target<'a>(request: &Message, run: Option<&'a Run>) -> Check<&'a Run> {
    run.filter(|run| {
        run.account_id == request.account_id()
            && request.instance_id() == Some(&run.instance_id)
            && request.body()["run_id"] == *run.run_id
    })
    .ok_or(Code("not_found"))
}

/// Before a stop is recorded, after `inspect_retry`.
pub fn inspect_stop(request: &Message, run: Option<&Run>) -> Check {
    ensure(
        request.is_request() && request.operation() == Operation::RunStop,
        "validation_failed",
    )?;
    inspect_run(target(request, run)?)
}

/// Before an answer is recorded, after `inspect_retry`.
pub fn inspect_answer(request: &Message, run: Option<&Run>, pending: Option<&Pending>) -> Check {
    let expected = match request.operation() {
        Operation::QuestionAnswer => RequestKind::Question,
        Operation::ApprovalResolve => RequestKind::Approval,
        _ => return Err(Code("validation_failed")),
    };
    ensure(request.is_request(), "validation_failed")?;
    let run = target(request, run)?;
    let body = request.body();
    let pending = pending
        .filter(|pending| {
            body["run_id"] == *pending.run_id
                && body["request_id"] == *pending.request_id
                && pending
                    .thread_ids
                    .iter()
                    .any(|thread| body["thread_id"] == **thread)
        })
        .ok_or(Code("not_found"))?;
    // Answering a question is not approving, nor the opposite.
    ensure(pending.kind == expected, "forbidden")?;
    inspect_run(run)?;
    ensure(pending.open, "stale_revision")?;
    ensure(!pending.held, "request_held")?;
    let answer = answer_kind(request)?;
    ensure(pending.accepts.contains(&answer), "answer_unsupported")
}

fn answer_kind(request: &Message) -> Check<AnswerKind> {
    Ok(match text(&request.body()["answer"]["kind"]) {
        "text" => AnswerKind::Text,
        "decline" => AnswerKind::Decline,
        "accept" => AnswerKind::Accept,
        "refuse" => AnswerKind::Refuse,
        _ => return Err(Code("validation_failed")),
    })
}
