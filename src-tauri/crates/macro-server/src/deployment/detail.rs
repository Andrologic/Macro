//! `run.read` of the contract: the whole report of a run, and its questions and
//! approvals with their answers.
//!
//! Everything is read again for each page, in one snapshot of SQLite with the rights
//! that allow to read it. Nothing is kept between two pages: the position holds the
//! digest of the content, so a run that changed or was deleted is never continued.
use super::{
    inventory::{attested, full_report, private_root, respond, run_status, thread_id},
    masking::{masked, MASK},
    store, unavailable,
};
use crate::{
    connect::{
        canonical::{canonical_json, sha256_hex, timestamp},
        message::Message,
        operation::Operation,
        producer::Clock,
        rights::{authorize, Actor, Scope},
        store::SpaceInstanceStore,
        Check, Code,
    },
    store::SpaceStore,
};
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};
use std::sync::Arc;

const MAX_REQUESTS: usize = 1024;
const MAX_THREADS: usize = 32;
/// Text of a whole detail. A longer one is refused rather than cut in silence.
const MAX_BYTES: usize = 4 * 1024 * 1024;
/// Canonical bytes of the parts of a page. The rest of the message is short.
const PAGE_BYTES: usize = 96 * 1024;
const PAGE_PARTS: usize = 64;

/// Reader of the runs of one space.
pub(crate) struct Details<C> {
    store: Arc<SpaceStore>,
    clock: C,
}

/// One text of the detail. The report has no request.
struct Part {
    request: Value,
    section: &'static str,
    text: String,
    redacted: bool,
}

impl<C: Clock + Send + Sync> Details<C> {
    pub fn new(store: Arc<SpaceStore>, clock: C) -> Self {
        Self { store, clock }
    }

    /// Answer one opened `run.read`. The scope comes from verified state, never from
    /// the message. The time of the read is the only thing written.
    pub async fn read(
        &self,
        request: &Message,
        scope: Scope<'_>,
        instance: &SpaceInstanceStore,
    ) -> Check<Message> {
        authorize(request, scope)?;
        let Actor::Session { device, .. } = scope.actor else {
            return Err(Code("forbidden"));
        };
        if request.operation() != Operation::RunRead {
            return Err(Code("capability_unavailable"));
        }

        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        store::check_space(&mut tx, scope.binding).await?;
        store::advance_clock(&mut tx, self.clock.now()).await?;
        tx.commit().await?;

        let mut tx = self.store.pool().begin().await?;
        let observed = store::check_space(&mut tx, scope.binding).await?;
        let (record, _) = instance.reread(&mut tx, device).await?;
        let rights = record
            .filter(|record| record.encryption_key.is_some())
            .ok_or(Code("forbidden"))?
            .rights;
        authorize(
            request,
            Scope {
                rights: Some(&rights),
                ..scope
            },
        )?;
        let body = &request.value()["body"];
        let run = body["run_id"].as_str().unwrap_or_default();
        let thread = body["thread_id"].as_str();
        // A deleted run and one of another association are equally unknown.
        let (invocation, status) = run_status(&mut tx, &scope.binding.instance_id, run)
            .await?
            .ok_or(Code("not_found"))?;
        let running = matches!(status, "active" | "paused" | "stopping");
        let root = private_root(&self.store);
        let mut content = Content {
            root: &root,
            parts: Vec::new(),
            bytes: 0,
        };
        if thread.is_none() && !running {
            if let Some(report) = full_report(&mut tx, run).await? {
                content.add(&Value::Null, "report", &report)?;
            }
        }
        requests(&mut tx, &mut content, run, &invocation, status, thread).await?;
        drop(tx);
        let parts = content.parts;
        if thread.is_some() && parts.is_empty() {
            return Err(Code("not_found"));
        }

        let whole: Vec<_> = parts.iter().map(|part| part.shown(0, 0, "")).collect();
        let texts: Vec<_> = parts.iter().map(|part| part.text.as_str()).collect();
        let digest = sha256_hex(canonical_json(&json!([run, thread, whole, texts]))?.as_bytes());
        let start = start(&body["cursor"], &digest, &parts)?;
        let (shown, next) = page(&parts, start)?;
        let result = json!({
            "space_id": scope.binding.space_id,
            "run_id": run,
            "thread_id": thread,
            "status": status,
            "observed_at": timestamp(observed)?,
            "content_sha256": digest,
            "parts": shown,
            "next": next,
        });
        respond(request, result)
    }
}

impl Part {
    fn shown(&self, index: usize, offset: usize, text: &str) -> Value {
        json!({
            "index": index,
            "offset": offset,
            "request": self.request,
            "section": self.section,
            "text": text,
            "redacted": self.redacted,
            "complete": true,
        })
    }
}

/// Parts of a detail, masked as they are added.
struct Content<'a> {
    root: &'a str,
    parts: Vec<Part>,
    bytes: usize,
}

impl Content<'_> {
    fn add(&mut self, request: &Value, section: &'static str, text: &str) -> Check {
        self.bytes += text.len();
        if self.bytes > MAX_BYTES {
            return Err(Code("resource_limit"));
        }
        let (text, redacted) = masked(text, self.root);
        self.parts.push(Part {
            request: request.clone(),
            section,
            text,
            redacted,
        });
        Ok(())
    }

    /// The same, unless there is nothing to read.
    fn add_filled(&mut self, request: &Value, section: &'static str, text: Option<&str>) -> Check {
        match text.filter(|text| !text.trim().is_empty()) {
            Some(text) => self.add(request, section, text),
            None => Ok(()),
        }
    }
}

/// Part and character where the page starts.
fn start(cursor: &Value, digest: &str, parts: &[Part]) -> Check<(usize, usize)> {
    if cursor.is_null() {
        return Ok((0, 0));
    }
    if cursor["content_sha256"] != digest {
        return Err(Code("stale_revision"));
    }
    let position = |name: &str| {
        cursor[name]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or(Code("validation_failed"))
    };
    let (part, offset) = (position("part")?, position("offset")?);
    let text = &parts.get(part).ok_or(Code("validation_failed"))?.text;
    if offset > 0 && text.chars().nth(offset).is_none() {
        return Err(Code("validation_failed"));
    }
    Ok((part, offset))
}

/// Parts from this position, and the next one. Only the last part may be cut.
fn page(parts: &[Part], (first, offset): (usize, usize)) -> Check<(Vec<Value>, Value)> {
    let mut shown = Vec::new();
    let mut size = 0;
    for (index, part) in parts.iter().enumerate().skip(first) {
        let offset = if index == first { offset } else { 0 };
        let mut value = part.shown(index, offset, "");
        // With its comma, and `false` instead of `true`.
        size += canonical_json(&value)?.len() + 2;
        let mut text = String::new();
        let mut count = 0;
        let mut rest = part.text.chars().skip(offset).peekable();
        while let Some(c) = rest.next_if(|c| size + encoded(*c) <= PAGE_BYTES) {
            size += encoded(c);
            count += 1;
            text.push(c);
        }
        let complete = rest.peek().is_none();
        let empty = count == 0 && !complete;
        if !shown.is_empty() && (shown.len() == PAGE_PARTS || size > PAGE_BYTES || empty) {
            return Ok((shown, json!({ "part": index, "offset": 0 })));
        }
        value["text"] = text.into();
        value["complete"] = complete.into();
        shown.push(value);
        if !complete {
            let next = json!({ "part": index, "offset": offset + count });
            return Ok((shown, next));
        }
    }
    Ok((shown, Value::Null))
}

/// Bytes of a character in canonical JSON.
fn encoded(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        '\0'..='\u{1f}' => 6,
        _ => c.len_utf8(),
    }
}

/// Every question and approval of a run in the order the engine opened them, or
/// those of one thread.
async fn requests(
    db: &mut SqliteConnection,
    content: &mut Content<'_>,
    run: &str,
    invocation: &str,
    status: &str,
    thread: Option<&str>,
) -> Check {
    let rows = sqlx::query(
        "SELECT h.request_id, h.kind, h.payload_json, h.opened_ms, h.resolution_json,
                (SELECT json_group_array(coalesce(a.value ->> '$.instanceId', a.value ->> '$.id')
                            ORDER BY w.key)
                 FROM json_each(h.work_ids_json) w
                 LEFT JOIN json_each(e.state_json, '$.activations') a
                      ON a.value ->> '$.id' = w.value) AS threads,
                (SELECT s.answer_json FROM engine_flow030_human_submissions s
                 WHERE s.system_id = h.system_id AND s.invocation_id = h.invocation_id
                   AND s.request_id = h.request_id
                 ORDER BY coalesce(s.accepted, 0) DESC, s.rowid DESC LIMIT 1) AS answer
         FROM engine_flow030_human_requests h
         JOIN engine_flow030_runs e USING (system_id, invocation_id)
         WHERE h.system_id = ? AND h.invocation_id = ?
         ORDER BY h.rowid LIMIT ?",
    )
    .bind(run)
    .bind(invocation)
    .bind(MAX_REQUESTS as i64 + 1)
    .fetch_all(db)
    .await?;
    if rows.len() > MAX_REQUESTS {
        return Err(Code("resource_limit"));
    }
    for row in rows {
        // Every request waits in a work of the run.
        let works: Vec<Option<String>> =
            serde_json::from_str(row.try_get("threads")?).map_err(|_| unavailable())?;
        let mut threads = Vec::new();
        for work in works {
            let id = thread_id(&work.ok_or_else(unavailable)?);
            if !threads.contains(&id) {
                threads.push(id);
            }
        }
        if threads.is_empty() {
            return Err(unavailable());
        }
        if threads.len() > MAX_THREADS {
            return Err(Code("resource_limit"));
        }
        if thread.is_some_and(|asked| !threads.iter().any(|id| id == asked)) {
            continue;
        }

        let engine_kind: &str = row.try_get("kind")?;
        // An unreadable request keeps its place and its state, without a text.
        let payload: Value = serde_json::from_str(row.try_get("payload_json")?).unwrap_or_default();
        let (kind, title) = attested(engine_kind, &payload)?;
        let resolution: Option<Value> = row
            .try_get::<Option<&str>, _>("resolution_json")?
            .map(|text| serde_json::from_str(text).unwrap_or_default());
        let answer = row.try_get::<Option<&str>, _>("answer")?;
        let state = match &resolution {
            Some(end) if end["operatorCancelled"] == true || end["withdrawn"] == true => {
                "cancelled"
            }
            Some(end) if end["expired"] == true => "expired",
            Some(_) => "resolved",
            None if !matches!(status, "active" | "paused") => "cancelled",
            None if answer.is_some() => "submitted",
            None => "open",
        };
        let answer = answer
            .filter(|_| matches!(state, "submitted" | "resolved"))
            .and_then(|answer| Answer::read(answer, &payload));
        let opened = row.try_get::<&str, _>("opened_ms")?;
        let request = json!({
            "request_id": row.try_get::<&str, _>("request_id")?,
            "thread_ids": threads,
            "kind": kind,
            "state": state,
            "outcome": answer.as_ref().map(|answer| answer.outcome),
            "opened_at_ms": instant(&opened.into()).ok_or_else(unavailable)?,
            "closed_at_ms": resolution.as_ref().and_then(|end| instant(&end["resolvedAtMs"])),
            // The command or the arguments of an action stay on the server.
            "withheld": engine_kind == "ask",
        });

        let plan = || payload["text"].as_str().or(payload["plan"].as_str());
        let prompt = if engine_kind == "plan" { plan() } else { title };
        content.add(&request, "prompt", prompt.unwrap_or_default())?;
        match engine_kind {
            "question" => {
                content.add_filled(
                    &request,
                    "description",
                    payload["expectedResponse"].as_str(),
                )?;
                content.add_filled(&request, "choices", form(&payload).as_deref())?;
            }
            "approval" => {
                content.add_filled(&request, "description", payload["description"].as_str())?;
                let message = &payload["message"];
                let message = match message {
                    Value::Null => None,
                    Value::Object(fields) if fields.is_empty() => None,
                    Value::String(text) => Some(text.clone()),
                    _ => serde_json::to_string_pretty(message).ok(),
                };
                content.add_filled(&request, "content", message.as_deref())?;
                let choices: Vec<_> = strings(&payload["choices"]);
                if choices
                    .iter()
                    .any(|choice| !matches!(*choice, "yes" | "no"))
                {
                    content.add(&request, "choices", &choices.join("\n"))?;
                }
            }
            _ => {}
        }
        if let Some(answer) = answer {
            content.add_filled(&request, "answer", answer.text.as_deref())?;
            if let Some(part) = content.parts.last_mut().filter(|_| answer.hidden) {
                part.redacted = true;
            }
            content.add_filled(&request, "comment", answer.comment.as_deref())?;
        }
    }
    Ok(())
}

/// Date of the engine, a text or a number.
fn instant(value: &Value) -> Option<i64> {
    let millis = value
        .as_i64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()))?;
    (0..1 << 53).contains(&millis).then_some(millis)
}

fn strings(value: &Value) -> Vec<&str> {
    let values = value.as_array().into_iter().flatten();
    values.filter_map(Value::as_str).collect()
}

/// Fields of a form, with the values that each one accepts.
fn fields(payload: &Value) -> impl Iterator<Item = (&String, &Value)> {
    payload["schema"]["properties"]["content"]["properties"]
        .as_object()
        .into_iter()
        .flatten()
}

fn name<'a>(key: &'a str, field: &'a Value) -> &'a str {
    field["title"].as_str().unwrap_or(key)
}

/// What a form expects, or `None` for a single free field: the question is enough.
fn form(payload: &Value) -> Option<String> {
    let mut lines = Vec::new();
    let mut plain = true;
    for (key, field) in fields(payload) {
        let mut line = name(key, field).to_owned();
        let named = |options: &Value| -> Vec<String> {
            let options = options.as_array().into_iter().flatten();
            let shown =
                options.filter_map(|option| option["title"].as_str().or(option["const"].as_str()));
            shown.map(str::to_owned).collect()
        };
        let mut options = Vec::new();
        for source in [field, &field["items"]] {
            options.extend(strings(&source["enum"]).into_iter().map(str::to_owned));
            options.extend(named(&source["oneOf"]));
            options.extend(named(&source["anyOf"]));
        }
        if !options.is_empty() {
            line = format!("{line}: {}", options.join(", "));
        }
        if let Some(description) = field["description"].as_str() {
            line = format!("{line} ({description})");
        }
        plain &= options.is_empty() && field["description"].is_null();
        lines.push(line);
    }
    (lines.len() > 1 || !plain).then(|| lines.join("\n"))
}

/// Answer kept by the engine, as the user reads it.
struct Answer {
    outcome: &'static str,
    text: Option<String>,
    comment: Option<String>,
    /// A field declared as a password.
    hidden: bool,
}

impl Answer {
    fn read(answer: &str, payload: &Value) -> Option<Self> {
        let answer: Value = serde_json::from_str(answer).ok()?;
        let mut hidden = false;
        let (outcome, text) = match answer["kind"].as_str()? {
            "question" => {
                let given: Value = serde_json::from_str(answer["answerJson"].as_str()?).ok()?;
                if given["action"] != "accept" {
                    ("declined", None)
                } else {
                    let text = filled(&given["content"], payload, &mut hidden);
                    let empty = text.is_empty();
                    (
                        if empty { "accepted" } else { "answered" },
                        (!empty).then_some(text),
                    )
                }
            }
            kind @ ("decision" | "approval") => {
                let field = if kind == "decision" {
                    "decision"
                } else {
                    "choice"
                };
                match answer[field].as_str()? {
                    "yes" => ("accepted", None),
                    "no" => ("refused", None),
                    choice => ("answered", Some(choice.to_owned())),
                }
            }
            _ => return None,
        };
        Some(Self {
            outcome,
            text,
            comment: answer["comment"].as_str().map(str::to_owned),
            hidden,
        })
    }
}

/// Values of a form. The name of its only field adds nothing.
fn filled(content: &Value, payload: &Value, hidden: &mut bool) -> String {
    let given = content.as_object();
    let single = given.is_some_and(|given| given.len() == 1);
    let mut lines = Vec::new();
    for (key, value) in given.into_iter().flatten() {
        let field = &payload["schema"]["properties"]["content"]["properties"][key];
        let secret = field["format"] == "password" || field["writeOnly"] == true;
        *hidden |= secret;
        let value = match value {
            _ if secret => MASK.to_owned(),
            Value::String(text) => text.clone(),
            Value::Array(_) => {
                let texts = strings(value);
                if texts.is_empty() {
                    value.to_string()
                } else {
                    texts.join(", ")
                }
            }
            _ => value.to_string(),
        };
        lines.push(if single {
            value
        } else {
            format!("{}: {value}", name(key, field))
        });
    }
    lines.join("\n")
}
