//! `inventory.read` of the contract: what Operate shows of a personal space.
//!
//! Every section comes from one snapshot of SQLite, with the rights that allow to
//! read it. Runs and requests are read from the journal of the engine. Its own
//! readers open their transactions, so they cannot share this snapshot.
use super::{store, unavailable, AgentCapability};
use crate::{
    connect::{
        canonical::{canonical_json, sha256_hex, timestamp},
        message::{is_label, is_safe_text, Message},
        operation::{Operation, Permission},
        producer::Clock,
        rights::{authorize, Actor, Scope},
        store::SpaceInstanceStore,
        Check, Code, MESSAGE_BYTES,
    },
    store::SpaceStore,
};
use macro_engine::schedule::Timing;
use serde_json::{json, Value};
use sqlx::{Row, SqliteConnection};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

const MAX_DEPLOYMENTS: usize = 128;
const MAX_RUNS: usize = 128;
const MAX_REQUESTS: usize = 32;
const EXCERPT_CHARS: usize = 200;
/// Also checked after the end of an excerpt, for a path or a secret that it cuts.
const CHECKED_CHARS: usize = EXCERPT_CHARS + 128;

/// System that the user published, from the plan of a revision `r`.
macro_rules! system {
    () => {
        "json_extract(r.configuration_json, '$.plan.source.system_id')"
    };
}

/// Journal `e` of the run `l`. Empty columns mean that it cannot be read.
macro_rules! journal {
    () => {
        "
        LEFT JOIN engine_start030_requests q ON q.system_id = l.system_id
        LEFT JOIN engine_flow030_runs e
            ON e.system_id = q.system_id AND e.invocation_id = q.invocation_id"
    };
}

/// Facts that [`status`] reads, for a run `l` and its journal `e`.
macro_rules! facts {
    () => {
        "
        e.state_json IS NOT NULL AS recorded, l.ended_at_ms IS NOT NULL AS ended,
        e.state_json ->> '$.verdict' AS verdict,
        coalesce(e.state_json ->> '$.stopping', 0) AS stopping,
        coalesce(e.state_json ->> '$.paused', 0) AS paused,
        EXISTS (SELECT 1 FROM json_each(e.state_json, '$.activations') a
            WHERE a.value ->> '$.physical') AS working,
        EXISTS (SELECT 1 FROM engine_flow030_owners o
            WHERE o.system_id = l.system_id AND o.status = 'live') AS owned,
        EXISTS (SELECT 1 FROM engine_flow030_interruptions i
            WHERE i.system_id = l.system_id) AS interrupted,
        EXISTS (SELECT 1 FROM operate_shutdown_holds h
            WHERE h.system_id = l.system_id) AS held,
        EXISTS (SELECT 1 FROM engine_flow030_system_stop_requests t
            WHERE t.system_id = l.system_id AND t.event_id IS NOT NULL) AS stopped"
    };
}

/// Reader of one space.
pub(crate) struct Inventory<C> {
    store: Arc<SpaceStore>,
    clock: C,
    server_label: String,
}

/// Run as the inventory shows it.
struct Run {
    deployment_id: String,
    live: bool,
    shown: Value,
}

impl<C: Clock + Send + Sync> Inventory<C> {
    /// Answer one opened `inventory.read`. The scope comes from verified state,
    /// never from the message. The time of the read is the only thing written.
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
        if request.operation() != Operation::InventoryRead {
            return Err(Code("capability_unavailable"));
        }

        // As for a departure, the time is recorded even if the read then fails.
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        store::check_space(&mut tx, scope.binding).await?;
        store::advance_clock(&mut tx, self.clock.now()).await?;
        tx.commit().await?;

        // One snapshot. It does not block the writers of the space.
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
        let has = |permission| rights.permissions.contains(&permission);
        let context = request.value()["body"]["include_context"] == true;
        let (runs, mut truncated) = if has(Permission::RunsRead) {
            let (runs, truncated) = self
                .runs(
                    &mut tx,
                    &scope.binding.instance_id,
                    context,
                    has(Permission::DeploymentsRead),
                )
                .await?;
            (Some(runs), truncated)
        } else {
            (None, false)
        };
        let deployments = if has(Permission::DeploymentsRead) {
            let show_plan =
                context && (has(Permission::RunsLaunch) || has(Permission::SchedulesManage));
            let details = has(Permission::SchedulesManage)
                && request.value()["body"]["include_schedule_details"] == true;
            let mut found =
                deployments(&mut tx, &scope.binding.instance_id, show_plan, details).await?;
            if let Some(runs) = &runs {
                if request.value()["body"]["include_departures"] == true {
                    departures(&mut tx, &scope.binding.instance_id, &mut found, runs).await?;
                }
                for item in &mut found {
                    let id = item["deployment_id"].as_str().unwrap_or_default();
                    let last = last_result(&mut tx, id, &scope.binding.instance_id).await?;
                    let active = runs.iter().find(|run| run.live && run.deployment_id == id);
                    let active = active.map(|run| run.shown["run_id"].clone());
                    item["last_result"] = last.into();
                    item["active_run_id"] = active.into();
                }
            }
            Some(found)
        } else {
            None
        };
        let target = match request.value()["body"].get("publication_source") {
            Some(source) => Some(publication_target(&mut tx, source).await?),
            None => None,
        };
        drop(tx);

        let observed_at = timestamp(observed)?;
        let result = |runs: Option<&[Run]>, truncated: bool| {
            let mut value = json!({
                "space_id": scope.binding.space_id,
                "server_label": self.server_label,
                "observed_at": observed_at,
                "rights": rights,
                "deployments": deployments,
                "runs": runs.map(|runs| runs.iter().map(|run| &run.shown).collect::<Vec<_>>()),
                "runs_truncated": truncated,
            });
            if let Some(target) = &target {
                value["publication_target"] = target.clone();
            }
            value
        };
        let Some(mut runs) = runs else {
            return respond(request, result(None, false));
        };
        let mut size = Message::response_size(request, &result(Some(&runs), truncated))?;
        while size > MESSAGE_BYTES {
            // Finished runs come last, the oldest at the end.
            let Some(run) = runs.pop_if(|run| !run.live) else {
                return Err(Code("resource_limit"));
            };
            truncated = true;
            // With its comma. The final size is checked again with the message.
            size -= canonical_json(&run.shown)?.len() + usize::from(!runs.is_empty());
        }
        respond(request, result(Some(&runs), truncated))
    }

    /// Runs of this instance: those in progress, then the finished ones, latest
    /// first. Tell whether older ones are left out.
    async fn runs(
        &self,
        db: &mut SqliteConnection,
        instance: &str,
        context: bool,
        linked: bool,
    ) -> Check<(Vec<Run>, bool)> {
        // The server records an end after the engine. An open run may be over.
        let rows = sqlx::query(concat!(
            "WITH own AS (
                 SELECT s.rowid AS position, s.system_id, s.deployment_id, s.started_at_ms,
                        s.ended_at_ms, r.number, ",
            system!(),
            " AS label
                 FROM server_runs s JOIN server_deployment_revisions r
                   ON r.deployment_id = s.deployment_id AND r.revision = s.revision
                 WHERE json_extract(r.configuration_json, '$.mandate.instance_id') = ?),
             listed AS (
                 SELECT * FROM own WHERE ended_at_ms IS NULL
                 UNION ALL SELECT * FROM (SELECT * FROM own WHERE ended_at_ms IS NOT NULL
                     ORDER BY started_at_ms DESC, position DESC LIMIT ?))
             SELECT l.system_id, l.deployment_id, l.label, l.started_at_ms, l.number, e.invocation_id, ",
            facts!(),
            "
             FROM listed l ",
            journal!(),
            "
             ORDER BY l.started_at_ms DESC, l.position DESC"
        ))
        .bind(instance)
        .bind(MAX_RUNS as i64 + 1)
        .fetch_all(&mut *db)
        .await?;
        let mut runs = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row.try_get("system_id")?;
            let (status, live) = status(&row)?;
            let invocation: String = row.try_get("invocation_id")?;
            let requests = if live && status != "stopping" {
                self.requests(db, &id, &invocation).await?
            } else {
                Vec::new()
            };
            let deployment_id: String = row.try_get("deployment_id")?;
            let mut shown = json!({
                "run_id": id,
                "label": label(row.try_get("label")?, &id),
                "status": status,
                "report_summary": null,
                "requests": requests,
            });
            if context {
                shown["started_at_ms"] = row.try_get::<i64, _>("started_at_ms")?.into();
                shown["version"] = row.try_get::<i64, _>("number")?.into();
                if linked {
                    shown["deployment_id"] = json!(deployment_id);
                }
            }
            runs.push(Run {
                deployment_id,
                live,
                shown,
            });
        }
        // Stable: each part keeps its order.
        runs.sort_by_key(|run| !run.live);
        if runs.iter().filter(|run| run.live).count() > MAX_RUNS {
            return Err(Code("resource_limit"));
        }
        let truncated = runs.len() > MAX_RUNS;
        runs.truncate(MAX_RUNS);
        for run in runs.iter_mut().filter(|run| !run.live) {
            let id = run.shown["run_id"].as_str().unwrap_or_default();
            let report = self.report(db, id).await?;
            run.shown["report_summary"] = report.into();
        }
        Ok((runs, truncated))
    }

    async fn report(&self, db: &mut SqliteConnection, run: &str) -> Check<Option<String>> {
        let report = full_report(db, run).await?;
        Ok(report.and_then(|report| excerpt(&self.root(), &report)))
    }

    /// Open requests of a run in progress, once per thread. An answer that the
    /// engine received closes the request, as in Desktop.
    async fn requests(
        &self,
        db: &mut SqliteConnection,
        run: &str,
        invocation: &str,
    ) -> Check<Vec<Value>> {
        let rows = sqlx::query(
            "SELECT h.request_id, h.kind, h.payload_json, w.value AS work,
                    a.value ->> '$.id' AS activation, a.value ->> '$.instanceId' AS thread
             FROM engine_flow030_human_requests h
             JOIN engine_flow030_runs e USING (system_id, invocation_id)
             LEFT JOIN json_each(h.work_ids_json) w
             LEFT JOIN json_each(e.state_json, '$.activations') a
                  ON a.value ->> '$.id' = w.value
             WHERE h.system_id = ? AND h.invocation_id = ? AND h.resolution_json IS NULL
               AND NOT EXISTS (SELECT 1 FROM engine_flow030_human_submissions s
                    WHERE s.system_id = h.system_id AND s.invocation_id = h.invocation_id
                      AND s.request_id = h.request_id)
             ORDER BY h.rowid, w.key",
        )
        .bind(run)
        .bind(invocation)
        .fetch_all(db)
        .await?;
        let root = self.root();
        let mut requests = Vec::new();
        for row in rows {
            // Every request waits in a work of the run.
            let activation: Option<&str> = row.try_get("activation")?;
            let activation = activation.ok_or_else(unavailable)?;
            // An approval step has no agent. Its activation is then the thread.
            let thread = row.try_get::<Option<&str>, _>("thread")?;
            let payload = serde_json::from_str(row.try_get("payload_json")?).unwrap_or_default();
            let (kind, title) = attested(row.try_get("kind")?, &payload)?;
            let request = json!({
                "request_id": row.try_get::<&str, _>("request_id")?,
                "thread_id": thread_id(thread.unwrap_or(activation)),
                "kind": kind,
                "title": title.and_then(|title| excerpt(&root, title)),
            });
            // Two works may belong to the same thread.
            if !requests.contains(&request) {
                requests.push(request);
            }
        }
        if requests.len() > MAX_REQUESTS {
            return Err(Code("resource_limit"));
        }
        Ok(requests)
    }
}

impl<C> Inventory<C> {
    pub fn new(store: Arc<SpaceStore>, clock: C, server_label: String) -> Self {
        Self {
            store,
            clock,
            server_label,
        }
    }

    pub fn space_id(&self) -> &str {
        self.store.space().context().space_id().as_str()
    }

    fn root(&self) -> String {
        private_root(&self.store)
    }
}

/// Report of the last work that submitted one, as `results.report`. The engine
/// checked it against the schema of its agent.
pub(super) async fn full_report(db: &mut SqliteConnection, run: &str) -> Check<Option<String>> {
    let report = sqlx::query_scalar(
        "SELECT json_extract(output, '$.results.report') FROM (
             SELECT a.key AS position, a.value ->> '$.result.outputJson' AS output
             FROM engine_start030_requests q JOIN engine_flow030_runs e
                  ON e.system_id = q.system_id AND e.invocation_id = q.invocation_id,
                  json_each(e.state_json, '$.activations') a
             WHERE q.system_id = ? AND a.value ->> '$.result.kind' = 'completed')
         WHERE CASE WHEN json_valid(output)
                    THEN json_type(output, '$.results.report') = 'text' END
         ORDER BY position DESC LIMIT 1",
    )
    .bind(run)
    .fetch_optional(&mut *db)
    .await?;
    if report.is_some() {
        return Ok(report);
    }
    // A personal flow without agents can publish the output of its last
    // approved top-level command. Never interpret a tool response, intermediate
    // agent command or diagnostic as a report on the strength of its shape.
    let output: Option<String> = sqlx::query_scalar(
        "SELECT a.value ->> '$.result.outputJson'
         FROM server_runs s JOIN server_deployment_revisions r
              ON r.deployment_id = s.deployment_id AND r.revision = s.revision
         JOIN engine_start030_requests q ON q.system_id = s.system_id
         JOIN engine_flow030_runs e ON e.system_id = q.system_id AND e.invocation_id = q.invocation_id,
              json_each(e.state_json, '$.activations') a
         WHERE s.system_id = ? AND e.state_json ->> '$.verdict' = 'succeeded'
           AND r.configuration_json -> '$.plan.models' = '[]'
           AND a.value ->> '$.result.kind' = 'completed'
           AND a.value ->> '$.agent' IS NULL
           AND json_array_length(a.value, '$.step') = 1
           AND EXISTS (SELECT 1 FROM json_each(r.configuration_json, '$.plan.permissions') p
               WHERE p.value ->> '$.capability' = 'custom_scripts'
                 AND p.value ->> '$.approval_id' IS NOT NULL
                 AND p.value ->> '$.component' = 'flow/steps/' || (a.value ->> '$.step[0]'))
         ORDER BY a.key DESC LIMIT 1",
    )
    .bind(run)
    .fetch_optional(db)
    .await?;
    let Some(result) = output.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
        return Ok(None);
    };
    if result["outcome"] != "passed" || !result["data"]["exitCode"].is_i64() {
        return Ok(None);
    }
    Ok(result["data"]["output"].as_str().map(str::to_owned))
}

/// Path of the space, which no excerpt may show.
pub(super) fn private_root(store: &SpaceStore) -> String {
    store
        .space()
        .context()
        .root()
        .to_string_lossy()
        .into_owned()
}

/// One line, or `None` if nothing can be shown. A text whose start holds a path of
/// the server, under `root` or not, or a secret is left out, never partly hidden.
pub(super) fn excerpt(root: &str, text: &str) -> Option<String> {
    safe_excerpt(text, Some(root))
}

/// Publication can check the public text before the space root is known.
/// The inventory and control always repeat the check with the actual root.
pub(super) fn visible_title(text: &str) -> bool {
    text.chars().count() < EXCERPT_CHARS && safe_excerpt(text, None).as_deref() == Some(text)
}

fn safe_excerpt(text: &str, root: Option<&str>) -> Option<String> {
    let mut line = String::new();
    let mut length = 0;
    let words = text.split(|c: char| c.is_whitespace() || c.is_control());
    'words: for word in words.filter(|word| !word.is_empty()) {
        let space = (length > 0).then_some(' ');
        for c in space.into_iter().chain(word.chars()) {
            if length == CHECKED_CHARS {
                break 'words;
            }
            line.push(c);
            length += 1;
        }
    }
    let safe =
        !line.is_empty() && is_safe_text(&line) && !root.is_some_and(|root| line.contains(root));
    safe.then(|| {
        let shown: String = line.chars().take(EXCERPT_CHARS).collect();
        shown.trim_end().to_owned()
    })
}

/// Invocation and status of one run of this instance, as the inventory shows it.
pub(super) async fn run_status(
    db: &mut SqliteConnection,
    instance: &str,
    run: &str,
) -> Check<Option<(String, &'static str)>> {
    let row = sqlx::query(concat!(
        "SELECT e.invocation_id, ",
        facts!(),
        " FROM server_runs l JOIN server_deployment_revisions r
           ON r.deployment_id = l.deployment_id AND r.revision = l.revision ",
        journal!(),
        " WHERE l.system_id = ?
            AND json_extract(r.configuration_json, '$.mandate.instance_id') = ?"
    ))
    .bind(run)
    .bind(instance)
    .fetch_optional(db)
    .await?;
    row.map(|row| {
        let (status, _) = status(&row)?;
        Ok((row.try_get("invocation_id")?, status))
    })
    .transpose()
}

/// Status with the rules of Operate, and whether the run is in progress. A run
/// that no process owns, or whose end is recorded, never is.
fn status(row: &sqlx::sqlite::SqliteRow) -> Check<(&'static str, bool)> {
    let is = |name: &str| row.try_get::<bool, _>(name);
    if !is("recorded")? {
        return Err(unavailable());
    }
    let verdict: Option<&str> = row.try_get("verdict")?;
    let open = !is("ended")? && is("owned")? && !is("interrupted")?;
    if open && (verdict.is_none() || is("working")?) {
        let status = if is("stopping")? || is("stopped")? {
            "stopping"
        } else if is("paused")? && verdict.is_none() {
            "paused"
        } else {
            "active"
        };
        return Ok((status, true));
    }
    let status = match verdict {
        _ if is("interrupted")? => "interrupted",
        None | Some("interrupted") => "interrupted",
        Some("cancelled") if is("held")? => "interrupted",
        Some("cancelled") if is("stopped")? => "terminated",
        Some("cancelled" | "failed") => "failed",
        Some("succeeded") => "succeeded",
        Some(_) => return Err(unavailable()),
    };
    Ok((status, false))
}

/// Only these public identifiers and capability codes leave the approved plan.
/// Omit the whole summary if it would misrepresent a model or exceed its bounds.
fn launch_context(projection: &str) -> Option<Value> {
    #[derive(serde::Deserialize)]
    struct Model {
        provider_id: String,
        model_id: String,
    }
    #[derive(serde::Deserialize)]
    struct PermissionUse {
        capability: AgentCapability,
    }
    let (uses, permissions): (Vec<Model>, Vec<PermissionUse>) =
        serde_json::from_str(projection).ok()?;
    let literal = |id: &str| {
        (1..=56).contains(&id.len())
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    let mut models = BTreeSet::new();
    for model in uses {
        if !literal(&model.provider_id) || !literal(&model.model_id) {
            return None;
        }
        let name = format!("{} · {}", model.provider_id, model.model_id);
        if !is_label(&name) {
            return None;
        }
        models.insert(name);
        if models.len() > 8 {
            return None;
        }
    }
    let mut capabilities: BTreeSet<_> = permissions.into_iter().map(|p| p.capability).collect();
    if !models.is_empty() {
        capabilities.insert(AgentCapability::Models);
    }
    Some(json!({ "models": models, "capabilities": capabilities }))
}

/// Resolve one exact library/system pair, never by label. The current binding
/// and the end of the hold were checked in this snapshot. Walk restores backwards
/// from this space. Pick the preceding receipt before checking it, so a failed
/// or unrelated restore breaks the chain even when a space ID is reused.
/// The immutable mandate, plan and schedule never enter the returned target.
async fn publication_target(db: &mut SqliteConnection, source: &Value) -> Check<Value> {
    let target: Option<(String, i64)> = sqlx::query_as(
        "SELECT d.deployment_id, d.active_revision
         FROM server_deployments d
         JOIN server_deployment_revisions r
           ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
         CROSS JOIN server_space s
         WHERE d.system_key = ? AND d.state <> 'removed' AND d.mandate <> 'none'
           AND r.configuration_json ->> '$.mandate.account_id' = s.account_id
           AND r.configuration_json ->> '$.mandate.deployment_id' = d.deployment_id
           AND r.configuration_json ->> '$.mandate.deployment_revision' = r.revision
           AND ((r.configuration_json ->> '$.mandate.instance_id' = s.instance_id
                 AND r.configuration_json ->> '$.mandate.space_id' = s.space_id)
             OR (d.mandate = 'revoked' AND EXISTS (
                 WITH RECURSIVE chain(next_restore, space_id, instances) AS (
                     SELECT (SELECT max(rowid) FROM server_operations WHERE kind = 'space.restore'),
                            s.space_id, NULL
                     UNION ALL
                     SELECT (SELECT max(rowid) FROM server_operations
                             WHERE kind = 'space.restore' AND rowid < o.rowid),
                            o.receipt_json ->> '$.sourceSpaceId', o.receipt_json -> '$.formerInstances'
                     FROM chain c JOIN server_operations o ON o.rowid = c.next_restore
                     WHERE o.state = 'succeeded' AND o.target_id = c.space_id
                       AND json_type(o.receipt_json, '$.sourceSpaceId') = 'text'
                       AND json_array_length(o.receipt_json, '$.formerInstances') > 0
                       AND NOT EXISTS (
                           SELECT 1 FROM json_each(o.receipt_json, '$.formerInstances') f
                           WHERE f.type <> 'object'
                              OR f.value ->> '$.relayOrigin' IS NOT s.relay_origin
                              OR f.value ->> '$.accountId' IS NOT s.account_id
                              OR json_type(f.value, '$.instanceId') IS NOT 'text'
                              OR f.value ->> '$.instanceId' = ''
                       )
                 )
                 SELECT 1 FROM chain c, json_each(c.instances) former
                 WHERE c.space_id = r.configuration_json ->> '$.mandate.space_id'
                   AND former.value ->> '$.instanceId' = r.configuration_json ->> '$.mandate.instance_id'
             )))",
    )
    .bind(store::system_key(source)?)
    .fetch_optional(db)
    .await?;
    Ok(match target {
        Some((id, revision)) => json!({
            "kind": "update", "deployment_id": id, "expected_revision": revision,
        }),
        None => json!({ "kind": "new" }),
    })
}

/// Deployments with a mandate of this instance, revoked or not. Those of an
/// earlier association are not listed.
async fn deployments(
    db: &mut SqliteConnection,
    instance: &str,
    show_plan: bool,
    schedule_details: bool,
) -> Check<Vec<Value>> {
    // Those revoked before the space kept its mandates have none to read.
    let rows = sqlx::query(concat!(
        "SELECT ",
        system!(),
        " AS label, d.deployment_id, d.active_revision, d.state, r.number, r.plan_sha256,
                m.mandate_id,
                CASE WHEN ? AND d.mandate = 'active' THEN
                    json_extract(r.configuration_json, '$.plan.models', '$.plan.permissions')
                END AS projection
         FROM server_deployments d
         JOIN server_deployment_revisions r
           ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
         LEFT JOIN server_mandates m
           ON m.mandate_id = json_extract(r.configuration_json, '$.mandate.mandate_id')
          AND m.instance_id = json_extract(r.configuration_json, '$.mandate.instance_id')
          AND m.deployment_id = d.deployment_id AND m.deployment_revision = r.revision
          AND m.plan_sha256 = r.plan_sha256
         WHERE d.state <> 'removed'
           AND (d.mandate = 'active' OR (d.mandate = 'revoked' AND m.mandate_id IS NOT NULL))
           AND json_extract(r.configuration_json, '$.mandate.instance_id') = ?
         ORDER BY d.rowid LIMIT ?"
    ))
    .bind(show_plan)
    .bind(instance)
    .bind(MAX_DEPLOYMENTS as i64 + 1)
    .fetch_all(&mut *db)
    .await?;
    if rows.len() > MAX_DEPLOYMENTS {
        return Err(Code("resource_limit"));
    }
    let mut schedules = schedules(db, None).await?;
    let mut found = Vec::with_capacity(rows.len());
    for row in rows {
        let mandate: Option<&str> = row.try_get("mandate_id")?;
        let id: String = row.try_get("deployment_id")?;
        let suspended = row.try_get::<&str, _>("state")? == "suspended";
        let mut item = json!({
            "deployment_id": id,
            "revision": row.try_get::<i64, _>("active_revision")?,
            "version": row.try_get::<i64, _>("number")?,
            "state": if suspended { "suspended" } else { "active" },
            "label": label(row.try_get("label")?, &id),
            "plan_sha256": row.try_get::<&str, _>("plan_sha256")?,
            "mandate_id": mandate.ok_or_else(unavailable)?,
            "schedule": schedules.remove(&id).transpose()?.flatten().map(|s| s.shown(schedule_details)),
            "last_result": null,
            "active_run_id": null,
        });
        if let Some(context) = row
            .try_get::<Option<&str>, _>("projection")?
            .and_then(launch_context)
        {
            item["launch_context"] = context;
        }
        found.push(item);
    }
    Ok(found)
}

/// Refusals omit the instance ID. Use the mandate of the revision at
/// departure, even after a replacement or a deleted schedule. Never send raw
/// engine errors, or infer a historical cause from today's connection state.
async fn departures(
    db: &mut SqliteConnection,
    instance: &str,
    deployments: &mut [Value],
    runs: &[Run],
) -> Check<()> {
    let ids: Vec<_> = deployments.iter().map(|d| &d["deployment_id"]).collect();
    let rows = sqlx::query(
        "WITH recent AS (
            SELECT d.*, row_number() OVER (PARTITION BY d.deployment_id
                ORDER BY d.due_at_ms DESC, d.schedule_id) AS position
            FROM server_departures d JOIN server_deployment_revisions r
              ON r.deployment_id = d.deployment_id AND r.revision = d.revision
            WHERE d.state IN ('refused', 'failed', 'interrupted')
              AND d.deployment_id IN (SELECT value FROM json_each(?))
              AND json_extract(r.configuration_json, '$.mandate.instance_id') = ?
              AND (d.instance_id IS NULL OR d.instance_id = ?))
         SELECT * FROM recent WHERE position <= 3 ORDER BY position",
    )
    .bind(json!(ids).to_string())
    .bind(instance)
    .bind(instance)
    .fetch_all(db)
    .await?;
    let mut history: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for row in rows {
        let state: &str = row.try_get("state")?;
        let code: Option<&str> = row.try_get("code")?;
        let reason = match code {
            Some(
                code @ ("schedule_missed"
                | "deployment_busy"
                | "space_busy"
                | "deployment_suspended"
                | "mandate_expired"
                | "mandate_revoked"
                | "model_unavailable"
                | "connection_missing"
                | "mcp_unavailable"
                | "source_unavailable"),
            ) => code,
            Some("CONNECTION_REAUTH_REQUIRED") => "connection_reauth",
            _ => state,
        };
        let mut entry = json!({
            "first_due_at_ms": row.try_get::<i64, _>("first_due_at_ms")?,
            "due_at_ms": row.try_get::<i64, _>("due_at_ms")?,
            "reason": reason,
        });
        if matches!(reason, "deployment_busy" | "space_busy") {
            if let Some(id) = row.try_get::<Option<&str>, _>("system_id")? {
                if runs.iter().any(|run| run.live && run.shown["run_id"] == id) {
                    entry["blocking_run_id"] = id.into();
                }
            }
        }
        history
            .entry(row.try_get("deployment_id")?)
            .or_default()
            .push(entry);
    }
    for item in deployments {
        if let Some(entries) = history.remove(item["deployment_id"].as_str().unwrap_or_default()) {
            item["departures"] = entries.into();
        }
    }
    Ok(())
}

// More than one pending schedule is possible with older clients. Keep the
// nearest date visible but never present it as a unique target for editing.
struct NextSchedule {
    at: i64,
    timing: Timing,
    unique_id: Option<String>,
}

impl NextSchedule {
    fn shown(self, details: bool) -> Value {
        let mut shown = json!({ "next_at_ms": self.at, "time_zone": self.timing.time_zone() });
        if let Some(id) = self.unique_id.filter(|_| details) {
            shown["details"] = json!({ "schedule_id": id, "repeat": self.timing.repeat() });
        }
        shown
    }
}

/// Compare the same pending schedules that the author could see. Exhausted
/// one-shots no longer count. An ambiguous set never matches, even for clear.
pub(super) async fn expect_schedule(
    db: &mut SqliteConnection,
    deployment: &str,
    expected: Option<&str>,
) -> Check {
    let current = schedules(db, Some(deployment))
        .await?
        .remove(deployment)
        .transpose()?
        .flatten();
    let matches = match current {
        None => expected.is_none(),
        Some(next) => expected.is_some() && next.unique_id.as_deref() == expected,
    };
    super::check(matches, "stale_revision")
}

/// An unreadable schedule invalidates only its deployment.
async fn schedules(
    db: &mut SqliteConnection,
    target: Option<&str>,
) -> Check<BTreeMap<String, Check<Option<NextSchedule>>>> {
    let rows = sqlx::query(
        "SELECT d.deployment_id, b.schedule_id, a.timing_json, b.handled_through_ms,
                a.blueprint_id = r.blueprint_id AND a.number = r.number AS current
         FROM server_schedules b
         JOIN architect_launch_schedules a ON a.id = b.schedule_id
         JOIN server_deployments d ON d.deployment_id = b.deployment_id
         JOIN server_deployment_revisions r
           ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
         WHERE d.state <> 'removed' AND (? IS NULL OR d.deployment_id = ?)",
    )
    .bind(target)
    .bind(target)
    .fetch_all(db)
    .await?;
    let mut found: BTreeMap<String, Check<Option<NextSchedule>>> = BTreeMap::new();
    for row in rows {
        let entry = found
            .entry(row.try_get("deployment_id")?)
            .or_insert(Ok(None));
        let timing: Option<Timing> = serde_json::from_str(row.try_get("timing_json")?).ok();
        let current: bool = row.try_get("current")?;
        let Some(timing) = timing.filter(|_| current) else {
            *entry = Err(unavailable());
            continue;
        };
        let Ok(nearest) = entry else { continue };
        let Some(at) = timing.next_after(row.try_get("handled_through_ms")?) else {
            continue;
        };
        if let Some(previous) = nearest {
            previous.unique_id = None;
            if (at, timing.time_zone()) < (previous.at, previous.timing.time_zone()) {
                previous.at = at;
                previous.timing = timing;
            }
        } else {
            *nearest = Some(NextSchedule {
                at,
                timing,
                unique_id: Some(row.try_get("schedule_id")?),
            });
        }
    }
    Ok(found)
}

/// Result of the last finished run of a deployment, even if the list of runs no
/// longer holds it. Its runs never overlap, so the last one started is the last
/// one finished.
async fn last_result(
    db: &mut SqliteConnection,
    deployment: &str,
    instance: &str,
) -> Check<Option<&'static str>> {
    // Only the latest run can be in progress.
    let rows = sqlx::query(concat!(
        "SELECT ",
        facts!(),
        " FROM (
             SELECT s.*, s.rowid AS position FROM server_runs s JOIN server_deployment_revisions r
               ON r.deployment_id = s.deployment_id AND r.revision = s.revision
             WHERE s.deployment_id = ?
               AND json_extract(r.configuration_json, '$.mandate.instance_id') = ?
             ORDER BY s.started_at_ms DESC, s.rowid DESC LIMIT 2) l ",
        journal!(),
        "
         ORDER BY l.started_at_ms DESC, l.position DESC"
    ))
    .bind(deployment)
    .bind(instance)
    .fetch_all(db)
    .await?;
    for row in &rows {
        let (status, live) = status(row)?;
        if !live {
            return Ok(Some(status));
        }
    }
    Ok(None)
}

/// Kind of a request, and the text that the engine shows to a person. A plan has
/// no short one.
pub(super) fn attested<'a>(
    kind: &str,
    payload: &'a Value,
) -> Check<(&'static str, Option<&'a str>)> {
    let title = payload["title"].as_str();
    Ok(match kind {
        "question" => ("question", payload["question"].as_str()),
        "ask" => ("approval", title),
        "approval" => {
            let step = || payload["step"].as_array()?.last()?.as_str();
            ("approval", title.or_else(step))
        }
        "plan" => ("approval", None),
        _ => return Err(unavailable()),
    })
}

/// Stable identifier of a thread. Those of the engine are JSON, which the
/// contract does not accept as an identifier.
pub(super) fn thread_id(engine_id: &str) -> String {
    format!("thread-{}", sha256_hex(engine_id.as_bytes()))
}

/// Name of the published system, or `id` if the contract cannot carry it.
fn label(system: Option<&str>, id: &str) -> String {
    system
        .filter(|name| is_label(name))
        .unwrap_or(id)
        .to_owned()
}

/// Any inconsistency found by the contract comes from the space, not from the
/// request.
pub(super) fn respond(request: &Message, result: Value) -> Check<Message> {
    Message::response(request, result).map_err(|code| match code {
        Code("message_too_large") => Code("resource_limit"),
        _ => unavailable(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_context_omits_private_fields_and_never_partially_lists_models() {
        let model = |id: &str| {
            json!({"provider_id": "provider-demo", "model_id": id,
            "destination": "https://provider.example", "component": "agents/analyst"})
        };
        let permission =
            json!({"capability": "remote_mcp", "destination": "https://tools.example"});
        let summary = |models: Vec<Value>| {
            launch_context(&json!([models, [permission, permission]]).to_string())
        };
        let safe = model("model-demo");
        assert_eq!(
            summary(vec![safe.clone(), safe.clone()]),
            Some(json!({
                "models": ["provider-demo · model-demo"], "capabilities": ["models", "remote_mcp"]
            }))
        );
        for unsafe_id in [
            "https://model.example",
            "/tmp/file",
            "sk-abcdefghijklmnop",
            "run command",
        ] {
            assert_eq!(summary(vec![safe.clone(), model(unsafe_id)]), None);
        }
        assert_eq!(
            summary((0..9).map(|id| model(&format!("model-{id}"))).collect()),
            None
        );
    }
}
