//! Publication of a version and activation of a deployment revision, following
//! `contracts/macro-pilot/v2/macro-server/contract.md`.
//!
//! The Connect producer serves these operations only when the host enables
//! publication and injects [`crate::connect::publications::SpacePublications`].
//! No command does so yet. [`ArchiveInspector`] blocks every plan. [`HostInspector`] qualifies
//! a first personal subset with the models declared by the host.
//!
//! Files hold a reception and SQLite holds every decision. A confirmation writes
//! the version, the revision, the mandate and the receipt in one transaction. It
//! starts no work and creates no schedule.
mod granted;
mod inspector;
pub use inspector::{ArchiveInspector, HostInspector, HostModel};
mod detail;
mod inventory;
mod masking;
pub(crate) use detail::Details;
pub(crate) use inventory::Inventory;
mod launch;
pub(crate) use launch::WORKING_FOLDERS;
pub use launch::{available_bytes, RESERVED_BYTES};
pub(crate) use launch::{recorded_control, recorded_launch, sweep, Owned, RecordedLaunch};
pub use launch::{
    ApprovedModel, LaunchRequest, Launched, Launches, ModelAccess, ScheduleRequest, Scheduled,
};
mod perimeter;
pub use perimeter::Perimeter;
mod plan;
mod private_files;
mod staging;
mod store;

pub use plan::{
    AgentCapability, Blocker, ConnectionUse, Inspection, ModelUse, PermissionUse, Provider,
    Qualified, ReceivedVersion, Requirements, VersionInspector,
};

use crate::{
    connect::{
        canonical::{
            configuration_digest, decode_base64, millis, parameters_digest, plan_digest, timestamp,
        },
        identity::{Binding, Usage},
        mandate::Mandate,
        message::Message,
        operation::Operation,
        producer::Clock,
        publication::{inspect_chunk, inspect_confirmation},
        receipt::{inspect_retry, Attempt, Receipt, ReceiptState},
        rights::{authorize, Actor, Device, Scope},
        Check, Code, MANDATE_MS,
    },
    store::SpaceStore,
};
use plan::{still_usable, Draft, Outcome, Secrets};
use serde_json::{json, Value};
use sqlx::{Sqlite, SqliteConnection, Transaction};
use staging::{Artifact, Prepared, Record, Staging, ARCHIVE, SETTINGS};
use std::{future::Future, sync::Arc};
use store::{Deployment, Family, Installed};
use tokio::sync::Mutex;

/// A reception without progress expires after this delay.
pub const TRANSFER_MS: i64 = 60 * 60_000;
/// Longest reception, whatever its progress.
pub const TRANSFER_MAX_MS: i64 = 24 * 60 * 60_000;
/// Longest time to confirm a plan.
pub const PLAN_MS: i64 = 30 * 60_000;
/// Receptions open together. Each one may hold two copies of its archive.
pub const MAX_TRANSFERS: usize = 4;

/// Last checks of the author before an effect, supplied by the producer.
pub trait Gate: Send + Sync {
    /// Ask the relay to check the session and the rights again. Return the time
    /// before which the effect must be committed.
    fn authorize(&self) -> impl Future<Output = Check<i64>> + Send;

    /// Check in the transaction of the effect that the device still has this
    /// generation of rights, or fail with `stale_rights`. Return the last
    /// revocation applied by the instance.
    fn recheck(
        &self,
        db: &mut SqliteConnection,
        device: &Device,
        rights_generation: i64,
    ) -> impl Future<Output = Check<i64>> + Send;
}

/// Author of a request that passed [`authorize`].
struct Caller<'a> {
    device: &'a Device,
    binding: &'a Binding,
    generation: i64,
}

/// Authorization of the relay for one effect.
struct Permit {
    started: i64,
    deadline: i64,
}

impl Permit {
    async fn ask(clock: &impl Clock, gate: &impl Gate) -> Check<Self> {
        let started = clock.now();
        let deadline = gate.authorize().await?;
        Ok(Self { started, deadline })
    }

    /// Last checks, in the transaction of the effect when there is one. Return
    /// the current time and the last revocation applied.
    async fn recheck(
        &self,
        db: &mut SqliteConnection,
        clock: &impl Clock,
        caller: &Caller<'_>,
        gate: &impl Gate,
    ) -> Check<(i64, i64)> {
        let floor = store::check_space(db, caller.binding).await?;
        let sequence = gate.recheck(db, caller.device, caller.generation).await?;
        let now = clock.now();
        // A clock set back would move the start of the mandate.
        check(
            now >= floor && now >= self.started && now < self.deadline,
            "unavailable",
        )?;
        Ok((now, sequence))
    }
}

/// Publications of one space. A second instance on the same space is refused.
pub struct Publications<I, C> {
    store: Arc<SpaceStore>,
    inspector: I,
    clock: C,
    qualified: Qualified,
    /// Held during a whole operation, so that files and rows never diverge.
    staging: Mutex<Staging>,
}

/// [`Publications::discard_all`] for a space whose services do not start.
pub(crate) async fn discard_transfers(store: &SpaceStore) -> Check {
    discard_receptions(store, &Staging::open(store)?).await
}

async fn discard_receptions(store: &SpaceStore, staging: &Staging) -> Check {
    let mut db = store.pool().acquire().await?;
    for id in staging.list()? {
        // An unreadable record names no copy, but its bytes must go too.
        if let Ok(Some(Record {
            artifact: Some(artifact),
            ..
        })) = staging.read(&id)
        {
            if !store::uses_artifact(&mut db, &artifact).await? {
                staging.discard(&artifact)?;
            }
        }
        staging.remove(&id)?;
    }
    Ok(())
}

impl<I: VersionInspector, C: Clock + Send + Sync> Publications<I, C> {
    /// Open the receptions of a space and remove the abandoned ones.
    pub async fn open(
        store: Arc<SpaceStore>,
        inspector: I,
        clock: C,
        qualified: Qualified,
    ) -> Check<Self> {
        let staging = Mutex::new(Staging::open(&store)?);
        let service = Self {
            store,
            inspector,
            clock,
            qualified,
            staging,
        };
        service.purge().await?;
        Ok(service)
    }

    /// Answer one opened request. The scope comes from verified state, never from
    /// the message. An error becomes a refusal that promises nothing.
    pub async fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        gate: &impl Gate,
    ) -> Check<Message> {
        authorize(request, scope)?;
        let (Actor::Session { device, .. }, Some(rights)) = (scope.actor, scope.rights) else {
            return Err(Code("forbidden"));
        };
        let caller = Caller {
            device,
            binding: scope.binding,
            generation: rights.generation,
        };
        let body = &request.value()["body"];
        let staging = self.staging.lock().await;
        let mut db = self.store.pool().acquire().await?;
        let floor = store::check_space(&mut db, caller.binding).await?;
        let now = self.clock.now().max(floor);
        if let Some(id) = body["operation_id"].as_str() {
            if request.operation() == Operation::OperationRead {
                let receipt = readable(store::receipt(&mut db, Family::Publication, id).await)?
                    .filter(|receipt| json!(receipt.operation) == body["operation"])
                    .ok_or(Code("not_found"))?;
                return Message::response(request, json!({ "receipt": receipt }));
            }
            if let Some(answer) = replay(&mut db, Family::Publication, request, device).await? {
                return Ok(answer);
            }
        }
        drop(db);
        match request.operation() {
            Operation::PublicationBegin => self.begin(&staging, request, &caller, gate, now).await,
            Operation::PublicationChunk => self.chunk(&staging, request, &caller, gate, now).await,
            Operation::PublicationStatus => {
                let record = self.live(&staging, body, now).await?;
                Message::response(request, record.transfer)
            }
            Operation::PublicationPrepare => {
                self.prepare(&staging, request, &caller, gate, now).await
            }
            Operation::PublicationConfirm => {
                self.confirm(&staging, request, &caller, gate, now).await
            }
            Operation::PublicationAbort => self.abort(&staging, request, &caller, gate).await,
            _ => Err(Code("capability_unavailable")),
        }
    }

    /// Stored receipt of a publication operation, for `operation.read`. The
    /// caller checks the rights first.
    pub async fn receipt(&self, operation_id: &str) -> Check<Option<Receipt>> {
        let mut db = self.store.pool().acquire().await?;
        readable(store::receipt(&mut db, Family::Publication, operation_id).await)
    }

    /// Remove expired or unconfirmed receptions, the bytes of finished ones and
    /// the copies that no version uses. To call at regular intervals. Return the
    /// number of receptions removed.
    pub async fn purge(&self) -> Check<usize> {
        let staging = self.staging.lock().await;
        self.purge_locked(&staging)
            .await
            .map(|(removed, _)| removed)
    }

    /// Remove every reception of a withdrawn space, and the copies that no version
    /// uses. The receipts stay. Nothing can continue or confirm them any more.
    pub(crate) async fn discard_all(&self) -> Check {
        discard_receptions(&self.store, &*self.staging.lock().await).await
    }

    /// Return the removed receptions and those that still accept bytes or a plan.
    async fn purge_locked(&self, staging: &Staging) -> Check<(usize, usize)> {
        let mut db = self.store.pool().acquire().await?;
        let floor: i64 = sqlx::query_scalar("SELECT clock_floor_ms FROM server_space")
            .fetch_one(&mut *db)
            .await?;
        let now = self.clock.now().max(floor);
        let (mut removed, mut open) = (0, 0);
        for id in staging.list()? {
            // An unreadable record is kept and counts as open.
            let record = match staging.read(&id) {
                Ok(record) => record,
                Err(_) => {
                    open += 1;
                    continue;
                }
            };
            if let Some(record) = record {
                let outcome = store::outcome(&mut db, &id).await?;
                let expired = now >= expiry(&record)?;
                if !expired && store::begun(&mut db, &id).await? {
                    match outcome {
                        Some(state) => settle(staging, record, state)?,
                        None if record.state() == "aborted" => staging.drop_files(&id)?,
                        None => open += 1,
                    }
                    // Left by a copy or a write that never finished.
                    let _ = staging.drop_temporary(&id);
                    continue;
                }
                if let Some(artifact) = &record.artifact {
                    if !store::uses_artifact(&mut db, artifact).await? {
                        staging.discard(artifact)?;
                    }
                }
            }
            staging.remove(&id)?;
            removed += 1;
        }
        Ok((removed, open))
    }

    async fn begin(
        &self,
        staging: &Staging,
        request: &Message,
        caller: &Caller<'_>,
        gate: &impl Gate,
        now: i64,
    ) -> Check<Message> {
        let body = &request.value()["body"];
        let (_, open) = self.purge_locked(staging).await?;
        check(open < MAX_TRANSFERS, "resource_limit")?;
        let target = &body["target"];
        let part = |name: &str| {
            json!({
                "bytes": body[name]["bytes"],
                "sha256": body[name]["sha256"],
                "next_offset": 0,
                "last_chunk": null,
            })
        };
        let record = Record {
            created_at_ms: now,
            source: body["source"].clone(),
            deployment_id: match target["deployment_id"].as_str() {
                Some(id) => id.to_owned(),
                None => staging::random_id("deployment-")?,
            },
            base_revision: target["expected_revision"].as_i64(),
            transfer: json!({
                "publication_id": staging::publication_id()?,
                "state": "receiving",
                "archive": part(ARCHIVE),
                "settings": part(SETTINGS),
                "expires_at": timestamp(now + TRANSFER_MS)?,
            }),
            prepared: None,
            artifact: None,
        };
        check_target(
            &mut *self.store.pool().acquire().await?,
            &record,
            caller.binding.usage,
        )
        .await?;
        let permit = self.permit(gate).await?;
        // Without its receipt, this reception is removed by the next purge.
        staging.create(&record)?;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let (now, _) = self.recheck(&mut tx, caller, gate, &permit).await?;
        check_target(&mut tx, &record, caller.binding.usage).await?;
        let receipt = Receipt::applied(request, caller.device, now, record.transfer.clone())?;
        commit(tx, request, &receipt, record.id(), now).await
    }

    async fn chunk(
        &self,
        staging: &Staging,
        request: &Message,
        caller: &Caller<'_>,
        gate: &impl Gate,
        now: i64,
    ) -> Check<Message> {
        let body = &request.value()["body"];
        let mut record = self.load(staging, body).await?;
        if inspect_chunk(&record.transfer, request, now)? == Attempt::Replay {
            return Message::response(request, record.transfer);
        }
        let permit = self.permit(gate).await?;
        self.recheck(
            &mut *self.store.pool().acquire().await?,
            caller,
            gate,
            &permit,
        )
        .await?;
        let part = body["part"].as_str().unwrap_or_default();
        let bytes = body["data"]
            .as_str()
            .and_then(decode_base64)
            .ok_or(Code("integrity_failed"))?;
        let offset = body["offset"].as_u64().ok_or(Code("validation_failed"))?;
        staging.append(record.id(), part, offset, &bytes)?;
        let next = offset + bytes.len() as u64;
        let received = &mut record.transfer[part];
        received["next_offset"] = next.into();
        received["last_chunk"] = json!({
            "offset": body["offset"], "bytes": body["bytes"], "sha256": body["sha256"],
        });
        if received["bytes"] == next {
            let expected = received["sha256"].clone();
            if staging.digest(record.id(), part).await? != expected {
                // The wrong bytes may be anywhere. Only a new reception helps.
                record.transfer["state"] = "aborted".into();
                staging.write(&record)?;
                let _ = staging.drop_files(record.id());
                return Err(Code("integrity_failed"));
            }
        }
        let complete = [ARCHIVE, SETTINGS]
            .iter()
            .all(|part| record.transfer[part]["next_offset"] == record.transfer[part]["bytes"]);
        if complete {
            record.transfer["state"] = "complete".into();
        }
        extend(&mut record, now)?;
        // Checked first, then durable, then confirmed.
        let response = Message::response(request, record.transfer.clone())?;
        staging.write(&record)?;
        Ok(response)
    }

    async fn prepare(
        &self,
        staging: &Staging,
        request: &Message,
        caller: &Caller<'_>,
        gate: &impl Gate,
        now: i64,
    ) -> Check<Message> {
        let body = &request.value()["body"];
        let mut record = self.live(staging, body, now).await?;
        match record.state() {
            "complete" | "prepared" => {}
            "confirmed" => return Err(Code("stale_revision")),
            "aborted" => return Err(Code("transfer_expired")),
            _ => return Err(Code("validation_failed")),
        }
        let configuration = &body["configuration"];
        let found = self
            .inspector
            .inspect(ReceivedVersion {
                archive: &staging.file(record.id(), ARCHIVE)?,
                settings: &staging.file(record.id(), SETTINGS)?,
                configuration,
                source: &record.source,
                usage: caller.binding.usage,
            })
            .await?;
        extend(&mut record, now)?;
        let outcome = {
            let mut db = self.store.pool().acquire().await?;
            let current = check_target(&mut db, &record, caller.binding.usage).await?;
            let draft = Draft {
                record: &record,
                binding: caller.binding,
                configuration,
                current: current.as_ref(),
                qualified: &self.qualified,
                now,
                expires_at: expiry(&record)?.min(now + PLAN_MS),
            };
            let outcome = draft.build(&mut db, found).await?;
            if let Outcome::Ready { plan, .. } = &outcome {
                check_version(&mut db, &record, plan).await?;
            }
            outcome
        };
        let (plan, default_model) = match outcome {
            Outcome::Ready {
                plan,
                default_model,
            } => (plan, default_model),
            Outcome::Blocked(blockers) => {
                let result = json!({
                    "outcome": "blocked",
                    "publication_id": record.id(),
                    "blockers": blockers,
                });
                return Message::response(request, result);
            }
        };
        // Applies every rule of the contract to the plan before it is stored.
        let response = Message::response(
            request,
            json!({ "outcome": "ready", "plan_sha256": plan_digest(&plan)?, "plan": plan }),
        )?;
        let permit = self.permit(gate).await?;
        self.recheck(
            &mut *self.store.pool().acquire().await?,
            caller,
            gate,
            &permit,
        )
        .await?;
        record.transfer["state"] = "prepared".into();
        record.prepared = Some(Prepared {
            configuration: configuration.clone(),
            plan,
            default_model,
        });
        staging.write(&record)?;
        Ok(response)
    }

    async fn confirm(
        &self,
        staging: &Staging,
        request: &Message,
        caller: &Caller<'_>,
        gate: &impl Gate,
        now: i64,
    ) -> Check<Message> {
        let body = &request.value()["body"];
        let mut record = self.load(staging, body).await?;
        if now >= expiry(&record)? {
            // The plan expired too. Setting the clock back must not revive it.
            store::advance_clock(&mut *self.store.pool().acquire().await?, now).await?;
            return Err(Code("transfer_expired"));
        }
        check(record.state() != "aborted", "transfer_expired")?;
        // Refuse before the copy. The same checks decide in the transaction.
        let mut refused = {
            let mut db = self.store.pool().acquire().await?;
            let checked = self
                .inspect(&mut db, request, &record, caller.binding, now)
                .await;
            definitive(checked)?
        };
        if refused.is_none() {
            refused = definitive(self.copy_version(staging, &mut record).await)?;
        }
        if refused.is_none() {
            refused = definitive(
                self.recheck_models(staging, &record, caller.binding.usage)
                    .await,
            )?;
        }
        let permit = self.permit(gate).await?;
        let _plans = self.store.command_plans.write().await;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let (now, sequence) = self.recheck(&mut tx, caller, gate, &permit).await?;
        if refused.is_none() {
            let checked = self
                .inspect(&mut tx, request, &record, caller.binding, now)
                .await;
            refused = definitive(checked)?;
        }
        // Also with a refusal: a plan refused as expired stays expired.
        store::advance_clock(&mut tx, now).await?;
        let deployment = body["deployment_id"].as_str().unwrap_or_default();
        if let Some(code) = refused {
            // A definitive answer, so that a repeated request gets the same one.
            let receipt = rejected(request, caller.device, now, code)?;
            return commit(tx, request, &receipt, deployment, now).await;
        }
        let result = activate(
            &mut tx,
            &record,
            caller.binding,
            permit.started,
            now,
            sequence,
        );
        let receipt = Receipt::applied(request, caller.device, now, result.await?)?;
        let response = commit(tx, request, &receipt, deployment, now).await?;
        // The deployment is active. A purge finishes this if it fails.
        let _ = settle(staging, record, "confirmed");
        Ok(response)
    }

    /// Re-resolve model aliases against the live catalogue before acquiring
    /// SQLite's write lock. A reused name can now point at another endpoint.
    async fn recheck_models(&self, staging: &Staging, record: &Record, usage: Usage) -> Check {
        let prepared = record.prepared.as_ref().ok_or(Code("plan_changed"))?;
        let found = self
            .inspector
            .inspect(ReceivedVersion {
                archive: &staging.file(record.id(), ARCHIVE)?,
                settings: &staging.file(record.id(), SETTINGS)?,
                configuration: &prepared.configuration,
                source: &record.source,
                usage,
            })
            .await?;
        check(
            matches!(found, Inspection::Ready(needs)
            if needs.default_model == prepared.default_model && launch::matches_plan(&needs, &prepared.plan)),
            "plan_changed",
        )
    }

    /// Every condition of an activation, read again from the target.
    async fn inspect(
        &self,
        db: &mut SqliteConnection,
        request: &Message,
        record: &Record,
        binding: &Binding,
        now: i64,
    ) -> Check {
        check(record.state() != "confirmed", "stale_revision")?;
        let prepared = record.prepared.as_ref().ok_or(Code("plan_changed"))?;
        let plan = &prepared.plan;
        let current = store::deployment(db, &record.deployment_id).await?;
        inspect_confirmation(
            request,
            plan,
            current.as_ref().map(|current| current.revision),
            now,
        )?;
        check(
            plan["space_id"] == *binding.space_id && plan["usage"] == json!(binding.usage),
            "plan_changed",
        )?;
        check_record(record, prepared)?;
        if let Some(name) = &prepared.default_model {
            check(self.inspector.matches_default(name)?, "plan_changed")?;
        }
        check_target(db, record, binding.usage).await?;
        still_usable(db, plan, binding.usage, &self.qualified, Secrets::Planned).await?;
        check_version(db, record, plan).await
    }

    /// Give the library its own copy, or check the one it already has. Until the
    /// transaction, nothing refers to a new copy.
    async fn copy_version(&self, staging: &Staging, record: &mut Record) -> Check {
        let plan = &record.prepared.as_ref().ok_or(Code("plan_changed"))?.plan;
        let mut db = self.store.pool().acquire().await?;
        let blueprint = store::blueprint(&mut db, &record.source).await?;
        if let Some(blueprint) = &blueprint {
            if let Some(kept) = store::kept_version(&mut db, blueprint, plan).await? {
                return staging.verify(&kept, plan_digests(plan)).await;
            }
        }
        let artifact = match &record.artifact {
            Some(known)
                if blueprint
                    .as_ref()
                    .is_none_or(|id| *id == known.blueprint_id) =>
            {
                known.clone()
            }
            known => {
                if let Some(known) = known {
                    staging.discard(known)?;
                }
                let artifact = Artifact {
                    blueprint_id: blueprint.map_or_else(staging::uuid, Ok)?,
                    artifact_id: staging::uuid()?,
                };
                record.artifact = Some(artifact.clone());
                staging.write(record)?;
                artifact
            }
        };
        let plan = &record.prepared.as_ref().ok_or(Code("plan_changed"))?.plan;
        staging
            .publish(record.id(), &artifact, plan_digests(plan))
            .await
    }

    async fn abort(
        &self,
        staging: &Staging,
        request: &Message,
        caller: &Caller<'_>,
        gate: &impl Gate,
    ) -> Check<Message> {
        let record = self.load(staging, &request.value()["body"]).await?;
        // An activation is undone by another revision, never by an abort.
        check(record.state() != "confirmed", "stale_revision")?;
        let permit = self.permit(gate).await?;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let (now, _) = self.recheck(&mut tx, caller, gate, &permit).await?;
        let result = json!({ "publication_id": record.id(), "state": "aborted" });
        let receipt = Receipt::applied(request, caller.device, now, result)?;
        let response = commit(tx, request, &receipt, record.id(), now).await?;
        let _ = settle(staging, record, "aborted");
        Ok(response)
    }

    /// Reception named by a request, in the state SQLite gives it.
    async fn load(&self, staging: &Staging, body: &Value) -> Check<Record> {
        let id = body["publication_id"].as_str().unwrap_or_default();
        let mut db = self.store.pool().acquire().await?;
        check(store::begun(&mut db, id).await?, "not_found")?;
        let mut record = staging.read(id)?.ok_or(Code("transfer_expired"))?;
        if let Some(state) = store::outcome(&mut db, id).await? {
            record.transfer["state"] = state.into();
        }
        Ok(record)
    }

    /// As [`Self::load`], without the expired receptions.
    async fn live(&self, staging: &Staging, body: &Value, now: i64) -> Check<Record> {
        let record = self.load(staging, body).await?;
        check(now < expiry(&record)?, "transfer_expired")?;
        Ok(record)
    }

    async fn permit(&self, gate: &impl Gate) -> Check<Permit> {
        Permit::ask(&self.clock, gate).await
    }

    async fn recheck(
        &self,
        db: &mut SqliteConnection,
        caller: &Caller<'_>,
        gate: &impl Gate,
        permit: &Permit,
    ) -> Check<(i64, i64)> {
        permit.recheck(db, &self.clock, caller, gate).await
    }
}

/// The installation to create does not exist, or the one to update did not
/// change. Return the latter.
async fn check_target(
    db: &mut SqliteConnection,
    record: &Record,
    usage: Usage,
) -> Check<Option<Deployment>> {
    let system = store::system_key(&record.source)?;
    if record.base_revision.is_none() {
        check(!store::is_deployed(db, &system).await?, "stale_revision")?;
        // Rechecked under BEGIN IMMEDIATE at confirmation. Suspended systems
        // still occupy a slot, while replacing an existing revision costs none.
        if usage == Usage::Invited {
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM server_deployments WHERE state <> 'removed'",
            )
            .fetch_one(&mut *db)
            .await?;
            check(count < 5, "resource_limit")?;
        }
        return Ok(None);
    }
    let current = store::deployment(db, &record.deployment_id)
        .await?
        .filter(|current| current.system_key == system)
        .ok_or(Code("not_found"))?;
    check(
        Some(current.revision) == record.base_revision,
        "stale_revision",
    )?;
    Ok(Some(current))
}

/// The rest of the record, which the activation also uses, still matches the
/// plan. The digest confirmed by the user only covers the plan.
fn check_record(record: &Record, prepared: &Prepared) -> Check {
    let (plan, transfer) = (&prepared.plan, &record.transfer);
    let deployment = &plan["deployment"];
    check(
        plan["configuration_sha256"] == configuration_digest(&prepared.configuration)?
            && plan["source"] == record.source
            && deployment["deployment_id"] == *record.deployment_id
            && deployment["base_revision"].as_i64() == record.base_revision
            && plan["version"]["archive_sha256"] == transfer[ARCHIVE]["sha256"]
            && plan["version"]["settings_sha256"] == transfer[SETTINGS]["sha256"],
        "integrity_failed",
    )
}

/// Digests of the archive and of the settings the user confirmed.
fn plan_digests(plan: &Value) -> [&str; 2] {
    ["archive_sha256", "settings_sha256"]
        .map(|name| plan["version"][name].as_str().unwrap_or_default())
}

/// The library does not hold this version number with another content.
async fn check_version(db: &mut SqliteConnection, record: &Record, plan: &Value) -> Check {
    if let Some(blueprint) = store::blueprint(db, &record.source).await? {
        store::kept_version(db, &blueprint, plan).await?;
    }
    Ok(())
}

/// Write the version, the revision and the mandate. Return the result of the
/// receipt.
async fn activate(
    db: &mut SqliteConnection,
    record: &Record,
    binding: &Binding,
    validated: i64,
    now: i64,
    sequence: i64,
) -> Check<Value> {
    let Prepared {
        configuration,
        plan,
        default_model,
    } = record.prepared.as_ref().ok_or(Code("plan_changed"))?;
    let current = store::deployment(db, &record.deployment_id).await?;
    let mut blueprint = store::blueprint(db, &record.source).await?;
    let known = match &blueprint {
        Some(blueprint) => store::kept_version(db, blueprint, plan).await?.is_some(),
        None => false,
    };
    if !known {
        let artifact = record.artifact.as_ref().ok_or_else(unavailable)?;
        check(
            blueprint
                .as_ref()
                .is_none_or(|id| *id == artifact.blueprint_id),
            "unavailable",
        )?;
        store::keep_version(db, artifact, plan, &staging::uuid()?, &timestamp(now)?).await?;
        blueprint = Some(artifact.blueprint_id.clone());
    }
    let blueprint = blueprint.ok_or_else(unavailable)?;
    // A revoked mandate never comes back. This agreement creates another one.
    let previous: Option<Mandate> = current
        .as_ref()
        .filter(|current| current.mandate_active)
        .map(|current| serde_json::from_value(current.installed.mandate.clone()))
        .transpose()
        .map_err(|_| unavailable())?;
    let plan_sha256 = plan_digest(plan)?;
    let revision = record.base_revision.unwrap_or(0) + 1;
    let (mandate_id, mandate_revision) = match previous {
        Some(previous) => (previous.mandate_id, previous.revision + 1),
        None => (staging::random_id("mandate-")?, 1),
    };
    let mandate = json!({
        "mandate_id": mandate_id,
        "revision": mandate_revision,
        "account_id": binding.account_id,
        "instance_id": binding.instance_id,
        "space_id": binding.space_id,
        "deployment_id": record.deployment_id,
        "deployment_revision": revision,
        "plan_sha256": plan_sha256,
        "state": "active",
        "validated_at": timestamp(validated)?,
        "expires_at": timestamp(validated + MANDATE_MS)?,
        "revoked_at": null,
        "applied_through_sequence": sequence,
    });
    let installed = Installed {
        format: store::INSTALLED.to_owned(),
        configuration: configuration.clone(),
        plan: plan.clone(),
        mandate: mandate.clone(),
        default_model: default_model.clone(),
    };
    let system = store::system_key(&record.source)?;
    store::activate(db, &system, &blueprint, &plan_sha256, &installed).await?;
    let scheduled = match &current {
        Some(current) => {
            store::retarget_schedule(
                db,
                &record.deployment_id,
                &current.blueprint_id,
                record.source["version"]
                    .as_i64()
                    .ok_or(Code("validation_failed"))?,
            )
            .await?
        }
        None => false,
    };
    Ok(json!({
        "publication_id": record.id(),
        "plan_sha256": plan_sha256,
        "deployment": {
            "deployment_id": record.deployment_id,
            "revision": revision,
            "version": record.source["version"],
            "state": if current.is_some_and(|current| current.suspended) {
                "suspended"
            } else {
                "active"
            },
            "schedule": if scheduled { "preserved" } else { "none" },
            "run_started": false,
        },
        "mandate": mandate,
    }))
}

/// Store a receipt with its effect. The answer is checked before the commit.
async fn commit(
    mut tx: Transaction<'_, Sqlite>,
    request: &Message,
    receipt: &Receipt,
    target: &str,
    now: i64,
) -> Check<Message> {
    let response = Message::response(request, json!({ "receipt": receipt, "replayed": false }))?;
    store::record(&mut tx, receipt, target, now).await?;
    tx.commit().await?;
    Ok(response)
}

/// To a reader, an operation of another kind does not exist here.
fn readable(found: Check<Option<Receipt>>) -> Check<Option<Receipt>> {
    match found {
        Err(Code("operation_conflict")) => Ok(None),
        found => found,
    }
}

/// Stored answer of a repeated request.
async fn replay(
    db: &mut SqliteConnection,
    family: Family,
    request: &Message,
    device: &Device,
) -> Check<Option<Message>> {
    let id = request.value()["body"]["operation_id"]
        .as_str()
        .unwrap_or_default();
    let stored = store::receipt(db, family, id).await?;
    match inspect_retry(stored.as_ref(), request, device)? {
        Attempt::Execute => Ok(None),
        Attempt::Replay => {
            Message::response(request, json!({ "receipt": stored, "replayed": true })).map(Some)
        }
    }
}

fn rejected(request: &Message, actor: &Device, now: i64, code: Code) -> Check<Receipt> {
    let at = timestamp(now)?;
    Ok(Receipt {
        operation_id: request.value()["body"]["operation_id"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        operation: request.operation(),
        actor: actor.clone(),
        instance_id: request.instance_id().map(str::to_owned),
        parameters_sha256: parameters_digest(request.value())?,
        state: ReceiptState::Rejected,
        recorded_at: at.clone(),
        completed_at: Some(at),
        result: Value::Null,
        failure: Some(code.wire().to_owned()),
    })
}

/// Separate a definitive refusal from a failure that may be temporary.
fn definitive(checked: Check) -> Check<Option<Code>> {
    match checked {
        Ok(()) => Ok(None),
        Err(code) if code.retryable() || code.as_str() == "resource_limit" => Err(code),
        Err(code) => Ok(Some(code)),
    }
}

/// Make the files follow a decision already in SQLite. The record stays until it
/// expires, for `publication.status`.
fn settle(staging: &Staging, mut record: Record, state: &str) -> Check {
    if record.state() != state {
        record.transfer["state"] = state.into();
        staging.write(&record)?;
    }
    staging.drop_files(record.id())
}

fn expiry(record: &Record) -> Check<i64> {
    millis(record.transfer["expires_at"].as_str().unwrap_or_default())
}

/// Progress keeps a reception open, up to its longest duration.
fn extend(record: &mut Record, now: i64) -> Check {
    let end = (now + TRANSFER_MS).min(record.created_at_ms + TRANSFER_MAX_MS);
    record.transfer["expires_at"] = timestamp(end.max(expiry(record)?))?.into();
    Ok(())
}

fn unavailable() -> Code {
    Code("unavailable")
}

fn check(condition: bool, code: &'static str) -> Check {
    condition.then_some(()).ok_or(Code(code))
}
