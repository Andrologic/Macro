//! `run.stop`, `question.answer` and `approval.resolve` of the contract.
//!
//! An operation is recorded before the engine is called, with neither the answer
//! nor its salt. Its receipt then only follows the journal of the engine, where
//! the identifier of the operation is the key of the stop or of the answer. An
//! answer is sent once, by the attempt that recorded it, and never again.
use super::{
    manual::{replay, Attempting},
    Launches, ModelAccess,
};
use crate::{
    connect::{
        canonical::{canonical_json, millis, parameters_digest, timestamp},
        control::{
            inspect_answer, inspect_stop, is_control, AnswerKind, Pending, RequestKind, Run,
        },
        identity::Binding,
        message::Message,
        operation::Operation,
        producer::{Clock, DeliveryAuthority},
        receipt::{Receipt, ReceiptState},
        rights::{authorize, Actor, Device, Rights, Scope},
        store::SpaceInstanceStore,
        Check, Code,
    },
    deployment::{
        check,
        inventory::{attested, excerpt, private_root, run_status, thread_id},
        store, unavailable, Permit,
    },
};
use argentic_runtime::{
    api::{HumanAnswer030, HumanSubmission},
    persistence::{dto::EngineStopRequest, public030::HumanScope030},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};
use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::oneshot;

/// Longest wait for the engine before the receipt is given as it is. The producer
/// handles one delivery at a time.
const SETTLE_WAIT: Duration = Duration::from_secs(2);
const STALE: Code = Code("stale_revision");

/// What an operation acts on, kept in its `target_id`. The instance is there
/// because no column holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    instance_id: String,
    run_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

impl Target {
    fn of(request: &Message, binding: &Binding) -> Check<Self> {
        let body = &request.value()["body"];
        let field = |name: &str| body[name].as_str().map(str::to_owned);
        Ok(Self {
            instance_id: binding.instance_id.clone(),
            run_id: field("run_id").ok_or(Code("validation_failed"))?,
            thread_id: field("thread_id"),
            request_id: field("request_id"),
        })
    }

    /// Result of an applied receipt.
    fn result(&self) -> Value {
        let mut result = json!(self);
        if let Some(result) = result.as_object_mut() {
            result.remove("instance_id");
        }
        result
    }
}

/// Stop or answer recorded under an identifier, as last written.
pub(crate) struct RecordedControl {
    pub receipt: Receipt,
    target: Target,
}

impl RecordedControl {
    fn is_final(&self) -> bool {
        matches!(
            self.receipt.state,
            ReceiptState::Applied | ReceiptState::Rejected
        )
    }
}

/// Operation recorded under this identifier for the associated instance. Any other
/// use of the identifier is a conflict.
pub(crate) async fn recorded_control(
    db: &mut SqliteConnection,
    id: &str,
) -> Check<Option<RecordedControl>> {
    let row = sqlx::query(
        "SELECT o.kind, o.actor_id, o.target_id, o.params_sha256, o.state, o.receipt_json,
                o.created_at_ms, s.account_id, s.instance_id
         FROM server_operations o CROSS JOIN server_space s
         WHERE o.operation_id = ? AND s.singleton = 1",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let conflict = || Code("operation_conflict");
    let operation: Operation = serde_json::from_value(json!(row.try_get::<&str, _>("kind")?))
        .ok()
        .filter(|operation| is_control(*operation))
        .ok_or_else(conflict)?;
    let actor: Device = serde_json::from_str(row.try_get("actor_id")?).map_err(|_| conflict())?;
    let target: Target = serde_json::from_str(row.try_get("target_id")?).map_err(|_| conflict())?;
    // Restoration retains history, without the instance that wrote it.
    check(
        row.try_get::<Option<&str>, _>("account_id")? == Some(&actor.account_id)
            && row.try_get::<Option<&str>, _>("instance_id")? == Some(&target.instance_id),
        "operation_conflict",
    )?;
    let state: &str = row.try_get("state")?;
    let receipt = if matches!(state, "succeeded" | "failed") {
        serde_json::from_str(row.try_get("receipt_json")?).map_err(|_| unavailable())?
    } else {
        Receipt {
            operation_id: id.to_owned(),
            operation,
            actor,
            instance_id: Some(target.instance_id.clone()),
            parameters_sha256: row.try_get("params_sha256")?,
            state: if state == "unknown" {
                ReceiptState::Unknown
            } else {
                ReceiptState::Pending
            },
            recorded_at: timestamp(row.try_get("created_at_ms")?)?,
            completed_at: None,
            result: Value::Null,
            failure: None,
        }
    };
    Ok(Some(RecordedControl { receipt, target }))
}

/// What the journal of the engine proves about an operation. Without a journal, once
/// the run was deleted, an uncertain operation stays uncertain.
enum Outcome {
    Pending,
    Applied,
    Rejected(Code),
    Unknown,
}

/// A stop is applied only once the engine recorded a verdict and the end of every
/// physical work, with no uncertain effect left for this invocation. Read the
/// journal directly because Argentic exposes retained stops only after restart.
async fn stop_outcome(
    db: &mut SqliteConnection,
    id: &str,
    target: &Target,
    in_progress: bool,
) -> Check<Outcome> {
    let Some(row) = sqlx::query(
        "SELECT t.request_id IS NOT NULL AS requested,
                t.receipt_json ->> '$.verdict' IS NOT NULL AS too_late,
                e.state_json ->> '$.verdict' IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM json_each(e.state_json, '$.activations') a
                                    WHERE a.value ->> '$.physical')
                    AND NOT EXISTS (SELECT 1 FROM engine_flow030_outbox x
                                    WHERE x.system_id = e.system_id AND x.invocation_id = e.invocation_id
                                      AND x.status = 'uncertain') AS ended,
                EXISTS (SELECT 1 FROM engine_flow030_owners o
                    WHERE o.system_id = e.system_id AND o.status = 'live')
                    AND NOT EXISTS (SELECT 1 FROM engine_flow030_interruptions i
                        WHERE i.system_id = e.system_id) AS live,
                EXISTS (SELECT 1 FROM engine_stop_quarantine c WHERE c.system_id = e.system_id)
                    OR EXISTS (SELECT 1 FROM engine_flow030_stop_resolutions c
                        WHERE c.system_id = e.system_id) AS unproven
         FROM engine_start030_requests q
         JOIN engine_flow030_runs e
           ON e.system_id = q.system_id AND e.invocation_id = q.invocation_id
         LEFT JOIN engine_flow030_system_stop_requests t
           ON t.system_id = e.system_id AND t.request_id = ?
         WHERE q.system_id = ?",
    )
    .bind(id)
    .bind(&target.run_id)
    .fetch_optional(db)
    .await?
    else {
        return Ok(Outcome::Unknown);
    };
    let is = |name: &str| row.try_get::<bool, _>(name);
    let (requested, ended) = (is("requested")?, is("ended")?);
    Ok(if requested && is("too_late")? {
        Outcome::Rejected(STALE)
    } else if is("unproven")? {
        Outcome::Unknown
    } else if requested && ended {
        Outcome::Applied
    } else if in_progress || (requested && is("live")?) {
        Outcome::Pending
    } else if ended {
        Outcome::Rejected(STALE)
    } else if !requested && is("live")? {
        // The engine refused the stop, which had no effect.
        Outcome::Rejected(Code("validation_failed"))
    } else {
        Outcome::Unknown
    })
}

/// An answer is applied only once the engine retained it. Receiving it is not
/// enough: a deadline may win.
async fn answer_outcome(
    db: &mut SqliteConnection,
    id: &str,
    target: &Target,
    in_progress: bool,
) -> Check<Outcome> {
    let Some(row) = sqlx::query(
        "SELECT k.receipt_id IS NOT NULL AS received, s.accepted,
                h.resolution_json IS NOT NULL AS resolved, h.opened_ms, h.deadline_json,
                coalesce(e.state_json ->> '$.stopping', 0) AS stopping,
                e.state_json ->> '$.verdict' IS NOT NULL AS ended,
                EXISTS (SELECT 1 FROM engine_flow030_owners o
                    WHERE o.system_id = e.system_id AND o.status = 'live')
                    AND NOT EXISTS (SELECT 1 FROM engine_flow030_interruptions i
                        WHERE i.system_id = e.system_id) AS live
         FROM engine_flow030_human_requests h
         JOIN engine_start030_requests q
           ON q.system_id = h.system_id AND q.invocation_id = h.invocation_id
         JOIN engine_flow030_runs e
           ON e.system_id = h.system_id AND e.invocation_id = h.invocation_id
         LEFT JOIN engine_human_answer_ids k ON k.system_id = h.system_id AND k.answer_id = ?
         LEFT JOIN engine_flow030_human_submissions s
           ON s.system_id = k.system_id AND s.invocation_id = k.invocation_id
          AND s.receipt_id = k.receipt_id AND s.request_id = h.request_id
         WHERE h.system_id = ? AND h.request_id = ?",
    )
    .bind(id)
    .bind(&target.run_id)
    .bind(&target.request_id)
    .fetch_optional(db)
    .await?
    else {
        return Ok(Outcome::Unknown);
    };
    let is = |name: &str| row.try_get::<bool, _>(name);
    let (stopping, live) = (is("stopping")?, is("live")?);
    let received = is("received")?;
    Ok(match row.try_get::<Option<bool>, _>("accepted")? {
        Some(true) => Outcome::Applied,
        Some(false) => Outcome::Rejected(STALE),
        // The engine decides nothing more once the run stops.
        None if received && stopping => Outcome::Rejected(STALE),
        // The run is over, or lost, before any decision.
        None if received && (!live || (is("ended")? && !in_progress)) => Outcome::Unknown,
        None if received || in_progress => Outcome::Pending,
        // Never received, and never sent again.
        None if stopping
            || !live
            || is("ended")?
            || is("resolved")?
            || expired(row.try_get("opened_ms")?, row.try_get("deadline_json")?)? =>
        {
            Outcome::Rejected(STALE)
        }
        // The engine refused its content, such as the format of a text.
        None => Outcome::Rejected(Code("validation_failed")),
    })
}

/// Whether the deadline of a request passed. The engine uses the clock of the
/// machine and may not have recorded the expiry yet.
fn expired(opened_ms: &str, deadline: &str) -> Check<bool> {
    let deadline: Value = serde_json::from_str(deadline).map_err(|_| unavailable())?;
    let timeout = match &deadline["timeoutMs"] {
        Value::Null => return Ok(false),
        Value::String(text) => text.parse().ok(),
        number => number.to_string().parse::<f64>().ok(),
    };
    let opened: f64 = opened_ms.parse().map_err(|_| unavailable())?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| unavailable())?;
    Ok(now.as_millis() as f64 >= opened + timeout.ok_or_else(unavailable)?)
}

/// Open request with what the engine needs to receive its answer.
struct Asked {
    pending: Pending,
    revision: String,
    scope: HumanScope030,
    /// Only field of a form that a text can fill.
    field: Option<String>,
    flow_choice: bool,
}

/// Request of a run in the journal, whatever its state.
async fn asked(
    db: &mut SqliteConnection,
    root: &str,
    target: &Target,
    invocation: &str,
) -> Check<Option<Asked>> {
    let rows = sqlx::query(
        "SELECT h.kind, h.revision, h.payload_json, h.opened_ms, h.deadline_json, e.source_json,
                h.resolution_json IS NOT NULL
                    OR EXISTS (SELECT 1 FROM engine_flow030_human_submissions s
                        WHERE s.system_id = h.system_id AND s.invocation_id = h.invocation_id
                          AND s.request_id = h.request_id) AS closed,
                a.value ->> '$.id' AS activation, a.value ->> '$.instanceId' AS thread,
                coalesce(a.value ->> '$.phase' = 'running' AND a.value ->> '$.result' IS NULL
                    AND a.value ->> '$.stopEffectId' IS NULL, 0) AS waiting,
                EXISTS (SELECT 1 FROM json_each(e.state_json, '$.operatorHolds') o
                    WHERE o.key = w.value) AS held
         FROM engine_flow030_human_requests h
         JOIN engine_flow030_runs e USING (system_id, invocation_id)
         LEFT JOIN json_each(h.work_ids_json) w
         LEFT JOIN json_each(e.state_json, '$.activations') a ON a.value ->> '$.id' = w.value
         WHERE h.system_id = ? AND h.invocation_id = ? AND h.request_id = ?
         ORDER BY w.key",
    )
    .bind(&target.run_id)
    .bind(invocation)
    .bind(&target.request_id)
    .fetch_all(db)
    .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let engine_kind: &str = first.try_get("kind")?;
    let payload: Value =
        serde_json::from_str(first.try_get("payload_json")?).map_err(|_| unavailable())?;
    let (kind, title) = attested(engine_kind, &payload)?;
    // The user only read the excerpt of the inventory.
    let read_whole = title.is_some_and(|title| excerpt(root, title).as_deref() == Some(title));
    let field = (engine_kind == "question" && read_whole)
        .then(|| only_text_field(&payload["schema"]["properties"]["content"]))
        .flatten();
    let mut accepts = Vec::new();
    match engine_kind {
        "question" => {
            accepts.push(AnswerKind::Decline);
            accepts.extend(field.is_some().then_some(AnswerKind::Text));
        }
        "ask" => {
            accepts.push(AnswerKind::Refuse);
            accepts.extend(read_whole.then_some(AnswerKind::Accept));
        }
        "approval" if read_whole && simple_approval(&payload) => {
            accepts.extend([AnswerKind::Accept, AnswerKind::Refuse]);
        }
        // Plans and other named choices need their whole content.
        _ => {}
    }
    let mut open = !first.try_get::<bool, _>("closed")?
        && !expired(first.try_get("opened_ms")?, first.try_get("deadline_json")?)?;
    let mut held = false;
    let mut thread_ids = Vec::new();
    for row in &rows {
        let activation: Option<&str> = row.try_get("activation")?;
        let activation = activation.ok_or_else(unavailable)?;
        let thread: Option<&str> = row.try_get("thread")?;
        thread_ids.push(thread_id(thread.unwrap_or(activation)));
        open &= row.try_get::<bool, _>("waiting")?;
        held |= row.try_get::<bool, _>("held")?;
    }
    Ok(Some(Asked {
        pending: Pending {
            run_id: target.run_id.clone(),
            request_id: target.request_id.clone().unwrap_or_default(),
            thread_ids,
            kind: if kind == "question" {
                RequestKind::Question
            } else {
                RequestKind::Approval
            },
            open,
            held,
            accepts,
        },
        revision: first.try_get("revision")?,
        scope: HumanScope030 {
            system_start_id: target.run_id.clone(),
            source: serde_json::from_str(first.try_get("source_json")?)
                .map_err(|_| unavailable())?,
        },
        field,
        flow_choice: engine_kind == "approval",
    }))
}

fn simple_approval(payload: &Value) -> bool {
    payload["title"]
        .as_str()
        .is_some_and(crate::deployment::inventory::visible_title)
        && payload["description"].is_null()
        && payload["message"] == json!({})
        && (payload["choices"] == json!(["no", "yes"])
            || payload["choices"] == json!(["yes", "no"]))
}

/// Name of the only field of a form, if it takes a free text. A keyword that is
/// not known here could restrict the values, so it excludes the form.
fn only_text_field(form: &Value) -> Option<String> {
    const FREE: [&str; 8] = [
        "type",
        "title",
        "description",
        "default",
        "minLength",
        "maxLength",
        "pattern",
        "format",
    ];
    let fields = form["properties"].as_object()?;
    let (name, field) = fields.iter().next().filter(|_| fields.len() == 1)?;
    let free = field["type"] == "string"
        && field
            .as_object()?
            .keys()
            .all(|keyword| FREE.contains(&keyword.as_str()));
    free.then(|| name.clone())
}

/// Answer of the engine for the one of the contract, already in `accepts`.
fn translate(answer: &Value, field: Option<&str>, flow_choice: bool) -> Check<HumanAnswer030> {
    let decision = |decision: &str| {
        if flow_choice {
            HumanAnswer030::Approval {
                choice: decision.into(),
                comment: String::new(),
            }
        } else {
            HumanAnswer030::Decision {
                decision: decision.into(),
                comment: String::new(),
            }
        }
    };
    let question = |answer: Value| HumanAnswer030::Question {
        answer_json: answer.to_string(),
    };
    Ok(match (answer["kind"].as_str(), field) {
        (Some("accept"), _) => decision("yes"),
        (Some("refuse"), _) => decision("no"),
        (Some("decline"), _) => question(json!({ "action": "decline" })),
        (Some("text"), Some(field)) => {
            question(json!({ "action": "accept", "content": { field: answer["text"] } }))
        }
        _ => return Err(Code("answer_unsupported")),
    })
}

/// Call of the engine for an operation that was just recorded.
enum Call {
    Stop(EngineStopRequest),
    /// Never logged, nor kept after the call.
    Answer(Box<HumanSubmission>),
}

enum Recorded {
    New(Call),
    /// Another attempt recorded it first.
    Existing(Receipt),
}

/// Authorized request. It owns what the last checks need, because it goes on
/// without its caller.
struct Order {
    request: Message,
    id: String,
    target: Target,
    device: Device,
    binding: Binding,
    rights: Rights,
    instance: SpaceInstanceStore,
    permit: Permit,
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Answer one opened `run.stop`, `question.answer` or `approval.resolve`, or the
    /// `operation.read` of its receipt. The scope comes from verified state, never
    /// from the message.
    ///
    /// A refusal leaves no receipt. Once the operation is recorded, the answer is
    /// always a receipt, or `unavailable` if it cannot be read. A caller that leaves
    /// after the authorization changes nothing.
    pub async fn handle_control(
        self: &Arc<Self>,
        request: &Message,
        scope: Scope<'_>,
        instance: &SpaceInstanceStore,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        authorize(request, scope)?;
        let (Actor::Session { device, .. }, Some(rights)) = (scope.actor, scope.rights) else {
            return Err(Code("forbidden"));
        };
        let body = &request.value()["body"];
        let id = body["operation_id"].as_str().unwrap_or_default();
        if request.operation() == Operation::OperationRead {
            return self.read_control(request, scope.binding, id).await;
        }
        check(is_control(request.operation()), "capability_unavailable")?;

        // A repetition has no effect, so the relay has nothing to authorize.
        if let Some(receipt) = self.current_control(scope.binding, id).await? {
            return replay(request, &receipt, device);
        }
        let attempting = self.controlling.enter(id);
        let started = self.clock.now();
        let deadline = authority.authorize().await?;
        let order = Order {
            request: request.clone(),
            id: id.to_owned(),
            target: Target::of(request, scope.binding)?,
            device: device.clone(),
            binding: scope.binding.clone(),
            rights: rights.clone(),
            instance: instance.clone(),
            permit: Permit { started, deadline },
        };
        let (recorded, is_recorded) = oneshot::channel();
        let task = tokio::spawn(self.clone().control(order, attempting, recorded));
        if let Some(receipt) = is_recorded.await.map_err(|_| unavailable())?? {
            return replay(request, &receipt, device);
        }
        // The work of a run may take longer to end. The receipt then says so.
        let _ = tokio::time::timeout(SETTLE_WAIT, task).await;
        let receipt = self.current_control(scope.binding, id).await;
        let receipt = receipt.ok().flatten().ok_or_else(unavailable)?;
        Message::response(request, json!({ "receipt": receipt, "replayed": false }))
    }

    async fn read_control(&self, request: &Message, binding: &Binding, id: &str) -> Check<Message> {
        let operation = &request.value()["body"]["operation"];
        // Read first: an attempt that ends in between has left its row.
        let expected = self.controlling.exceeds(id, 0);
        let found = match self.current_control(binding, id).await {
            // To a reader, an operation of another kind does not exist here.
            Err(Code("operation_conflict")) => None,
            found => found?,
        };
        match found {
            Some(receipt) if *operation == json!(receipt.operation) => {
                Message::response(request, json!({ "receipt": receipt }))
            }
            None if expected => Err(unavailable()),
            _ => Err(Code("not_found")),
        }
    }

    /// Record the operation, call the engine once, then write the receipt.
    async fn control(
        self: Arc<Self>,
        order: Order,
        attempting: Attempting,
        recorded: oneshot::Sender<Check<Option<Receipt>>>,
    ) {
        let call = match self.record_control(&order).await {
            Ok(Recorded::New(call)) => call,
            Ok(Recorded::Existing(receipt)) => {
                let _ = recorded.send(Ok(Some(receipt)));
                return;
            }
            Err(code) => {
                let _ = recorded.send(Err(code));
                return;
            }
        };
        let Order { id, .. } = order;
        // The caller may have left. The operation is recorded all the same.
        let _ = recorded.send(Ok(None));
        let pool = self.store.pool();
        // The journal alone tells what happened, even after an error, whose text
        // could quote the answer.
        match call {
            Call::Stop(stop) => {
                let requested = self.engine.request_stop(pool, &self.tasks, &stop).await;
                if requested.is_ok() {
                    let run = &stop.system_start_id;
                    let _ = self.engine.ensure_stop(pool, &self.tasks, run).await;
                }
            }
            Call::Answer(answer) => {
                let _ = self.engine.submit_person(pool, *answer).await;
            }
        }
        drop(attempting);
        // A failure here is found again by the next read or the next start.
        let _ = self.settle_control(&id).await;
    }

    /// The write lock covers the rights, the replay, every check and the row.
    async fn record_control(&self, order: &Order) -> Check<Recorded> {
        let Order {
            request,
            id,
            target,
            permit,
            ..
        } = order;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let floor = store::check_space(&mut tx, &order.binding).await?;
        order
            .instance
            .recheck_rights(&mut tx, &order.device, &order.rights)
            .await?;
        let now = self.clock.now();
        check(
            now >= floor && now >= permit.started && now < permit.deadline,
            "unavailable",
        )?;
        if let Some(receipt) = self.settle_in(&mut tx, id, 1).await? {
            tx.commit().await?;
            return Ok(Recorded::Existing(receipt));
        }

        let found = run_status(&mut tx, &target.instance_id, &target.run_id).await?;
        let run = found.as_ref().map(|(_, status)| Run {
            account_id: order.binding.account_id.clone(),
            instance_id: target.instance_id.clone(),
            run_id: target.run_id.clone(),
            status: (*status).to_owned(),
        });
        let call = if request.operation() == Operation::RunStop {
            inspect_stop(request, run.as_ref())?;
            Call::Stop(EngineStopRequest {
                system_start_id: target.run_id.clone(),
                request_id: id.clone(),
                activation_id: None,
            })
        } else {
            let asked = match &found {
                Some((invocation, _)) => {
                    asked(&mut tx, &private_root(&self.store), target, invocation).await?
                }
                None => None,
            };
            let pending = asked.as_ref().map(|asked| &asked.pending);
            inspect_answer(request, run.as_ref(), pending)?;
            let asked = asked.ok_or(Code("not_found"))?;
            let answer = &request.value()["body"]["answer"];
            Call::Answer(Box::new(HumanSubmission {
                scope: asked.scope,
                request_id: asked.pending.request_id,
                expected_revision: asked.revision,
                answer_id: Some(id.clone()),
                answer: translate(answer, asked.field.as_deref(), asked.flow_choice)?,
            }))
        };

        sqlx::query(
            "INSERT INTO server_operations
             (operation_id, actor_id, kind, target_id, params_sha256, created_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(canonical_json(&json!(order.device))?)
        .bind(json!(request.operation()).as_str())
        .bind(canonical_json(&json!(target))?)
        .bind(parameters_digest(request.value())?)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        store::advance_clock(&mut tx, now).await?;
        // The receipt is checked before the commit, as it would be read.
        let recorded = recorded_control(&mut tx, id).await?;
        let receipt = recorded.ok_or_else(unavailable)?.receipt;
        Message::response(request, json!({ "receipt": receipt, "replayed": false }))?;
        check(self.clock.now() < permit.deadline, "unavailable")?;
        tx.commit().await?;
        Ok(Recorded::New(call))
    }

    /// Receipt as the engine proves it now, for the instance of a request.
    async fn current_control(&self, binding: &Binding, id: &str) -> Check<Option<Receipt>> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        store::check_space(&mut tx, binding).await?;
        let receipt = self.settle_in(&mut tx, id, 0).await?;
        tx.commit().await?;
        Ok(receipt)
    }

    async fn settle_control(&self, id: &str) -> Check<Option<Receipt>> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let receipt = self.settle_in(&mut tx, id, 0).await?;
        tx.commit().await?;
        Ok(receipt)
    }

    /// Bring the operations of a previous process in line with the engine. Nothing
    /// is sent to it. Return those that now have a final receipt.
    pub(super) async fn settle_controls(&self) -> Check<Vec<String>> {
        let open: Vec<String> = sqlx::query_scalar(
            "SELECT operation_id FROM server_operations
             WHERE kind IN ('run.stop', 'question.answer', 'approval.resolve')
               AND state IN ('accepted', 'unknown') ORDER BY rowid",
        )
        .fetch_all(self.store.pool())
        .await?;
        let mut settled = Vec::new();
        for id in open {
            match self.settle_control(&id).await {
                Ok(Some(Receipt {
                    state: ReceiptState::Applied | ReceiptState::Rejected,
                    ..
                })) => settled.push(id),
                // Those of a former instance keep their state, like one whose
                // journal cannot be read.
                Ok(_) | Err(_) => {}
            }
        }
        Ok(settled)
    }

    /// Read the receipt under the write lock of the caller, and write it once the
    /// engine settled it. `own` counts the attempts of the caller.
    ///
    /// With this lock, an attempt that is not in progress any more has left all its
    /// rows. Without any, the engine never received it.
    async fn settle_in(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        own: usize,
    ) -> Check<Option<Receipt>> {
        store::check_connect_id(db, id).await?;
        let Some(found) = recorded_control(db, id).await? else {
            return Ok(None);
        };
        if found.is_final() {
            return Ok(Some(found.receipt));
        }
        let RecordedControl {
            mut receipt,
            target,
        } = found;
        let in_progress = self.controlling.exceeds(id, own);
        let outcome = if receipt.operation == Operation::RunStop {
            stop_outcome(db, id, &target, in_progress).await?
        } else {
            answer_outcome(db, id, &target, in_progress).await?
        };
        let state = match outcome {
            Outcome::Pending => return Ok(Some(receipt)),
            Outcome::Unknown if receipt.state == ReceiptState::Unknown => return Ok(Some(receipt)),
            Outcome::Unknown => {
                receipt.state = ReceiptState::Unknown;
                "unknown"
            }
            Outcome::Applied => {
                receipt.state = ReceiptState::Applied;
                receipt.result = target.result();
                "succeeded"
            }
            Outcome::Rejected(code) => {
                receipt.state = ReceiptState::Rejected;
                receipt.failure = Some(code.wire().to_owned());
                "failed"
            }
        };
        if receipt.state != ReceiptState::Unknown {
            // A clock set back must not end the operation before it was recorded.
            let end = self.clock.now().max(millis(&receipt.recorded_at)?);
            receipt.completed_at = Some(timestamp(end)?);
        }
        sqlx::query(
            "UPDATE server_operations SET state = ?, receipt_json = ? WHERE operation_id = ?",
        )
        .bind(state)
        .bind(json!(receipt).to_string())
        .bind(id)
        .execute(db)
        .await?;
        Ok(Some(receipt))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(properties: Value) -> Value {
        json!({ "type": "object", "properties": properties })
    }

    #[test]
    fn a_text_only_fills_a_form_with_one_free_field() {
        let field = |schema: Value| only_text_field(&form(json!({ "day": schema })));
        assert_eq!(field(json!({ "type": "string" })).as_deref(), Some("day"));
        let bounded = json!({ "type": "string", "title": "Day", "maxLength": 9, "format": "date" });
        assert_eq!(field(bounded).as_deref(), Some("day"));
        for refused in [
            json!({ "type": "number" }),
            json!({ "type": "boolean" }),
            json!({ "type": ["string", "null"] }),
            json!({ "type": "string", "enum": ["a", "b"] }),
            json!({ "type": "string", "oneOf": [{ "const": "a", "title": "A" }] }),
            json!({ "type": "string", "unheard": true }),
            json!({}),
        ] {
            assert_eq!(field(refused.clone()), None, "{refused}");
        }
        let text = json!({ "type": "string" });
        assert_eq!(
            only_text_field(&form(json!({ "a": text, "b": text }))),
            None
        );
        assert_eq!(only_text_field(&form(json!({}))), None);
        assert_eq!(only_text_field(&Value::Null), None);
    }

    #[test]
    fn only_a_binary_choice_without_hidden_content_can_be_resolved() {
        let plain = json!({"title":"Continue?", "choices":["yes","no"], "message":{}});
        assert!(simple_approval(&plain));
        for (key, value) in [
            ("title", Value::Null),
            ("title", json!("a".repeat(200))),
            ("description", json!("Read this first")),
            ("message", json!({"prompt":"More context"})),
            ("choices", json!(["yes", "no", "later"])),
            ("choices", json!(["publish", "discard"])),
        ] {
            let mut other = plain.clone();
            other[key] = value;
            assert!(!simple_approval(&other), "{other}");
        }
    }

    #[test]
    fn answers_are_translated_as_the_contract_says() {
        let sent = |answer: Value, field| json!(translate(&answer, field, false).unwrap());
        assert_eq!(
            sent(json!({ "kind": "accept" }), None),
            json!({ "kind": "decision", "decision": "yes", "comment": "" })
        );
        assert_eq!(
            sent(json!({ "kind": "refuse" }), None),
            json!({ "kind": "decision", "decision": "no", "comment": "" })
        );
        let question = |answer: Value, field| -> Value {
            let sent = sent(answer, field);
            assert_eq!(sent["kind"], "question");
            serde_json::from_str(sent["answerJson"].as_str().unwrap()).unwrap()
        };
        assert_eq!(
            question(json!({ "kind": "decline" }), None),
            json!({ "action": "decline" })
        );
        let text = json!({ "kind": "text", "text": "lundi \"12\"" });
        assert_eq!(
            question(text.clone(), Some("day")),
            json!({ "action": "accept", "content": { "day": "lundi \"12\"" } })
        );
        assert!(translate(&text, None, false).is_err());
    }

    #[test]
    fn a_deadline_is_applied_before_the_engine_records_it() {
        let after = |deadline: &str| expired("1000", deadline).ok();
        assert_eq!(after("{}"), Some(false));
        assert_eq!(after(r#"{"timeoutMs":null}"#), Some(false));
        assert_eq!(after(r#"{"timeoutMs":"1e3"}"#), Some(true));
        assert_eq!(after(r#"{"timeoutMs":60000}"#), Some(true));
        assert_eq!(after(r#"{"timeoutMs":"9000000000000"}"#), Some(false));
        assert_eq!(after(r#"{"timeoutMs":"soon"}"#), None);
    }
}
