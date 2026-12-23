//! `run.launch` of the contract, with the receipt of its remote author.
use super::{receipt::recorded_launch, refused, Cause, LaunchRequest, Launches, ModelAccess};
use crate::{
    connect::{
        canonical::{canonical_json, parameters_digest},
        identity::Binding,
        message::Message,
        operation::Operation,
        producer::{Clock, DeliveryAuthority},
        receipt::{inspect_retry, Receipt},
        rights::{authorize, Actor, Device, Rights, Scope},
        store::SpaceInstanceStore,
        Check, Code, DEPLOYMENT_BUSY,
    },
    deployment::{check, store, unavailable, Permit},
};
use argentic_runtime::persistence::{dto::EngineFailure, Result};
use serde_json::json;
use sqlx::SqliteConnection;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, OnceLock, PoisonError},
};
use tokio::sync::oneshot;

/// Launch of a remote author. It owns what the last checks need, because the
/// launch goes on without its caller once the relay authorized it.
pub(super) struct Remote {
    pub request: LaunchRequest,
    /// Digest of the contract, instead of the one of a local command.
    pub params_sha256: String,
    device: Device,
    binding: Binding,
    rights: Rights,
    instance: SpaceInstanceStore,
    relay: Mutex<Option<Asking>>,
    permit: OnceLock<Permit>,
    /// Run that occupies the deployment, for the refusal.
    active_run: Mutex<Option<String>>,
}

/// The caller owns the connection to the relay, not the task of the launch.
struct Asking {
    ready: oneshot::Sender<()>,
    answer: oneshot::Receiver<Check<Permit>>,
}

impl Remote {
    /// Ask the relay, once the version is ready. Nothing starts if the caller
    /// left before the answer.
    pub async fn ask(&self) -> Result<()> {
        let asking = self.relay.lock().ok().and_then(|mut relay| relay.take());
        let permit = async {
            let Asking { ready, answer } = asking.ok_or_else(unavailable)?;
            ready.send(()).map_err(|()| unavailable())?;
            answer.await.map_err(|_| unavailable())?
        };
        let permit = permit.await.map_err(refused)?;
        self.permit.set(permit).map_err(|_| refused(unavailable()))
    }

    /// Last checks of the author, in the transaction of the run.
    pub async fn recheck(&self, db: &mut SqliteConnection, now: i64) -> Result<()> {
        let checked = async {
            store::check_space(db, &self.binding).await?;
            self.instance
                .recheck_rights(db, &self.device, &self.rights)
                .await
        };
        checked.await.map_err(refused)?;
        self.check_permit(now)
    }

    pub fn check_permit(&self, now: i64) -> Result<()> {
        // The mandate check compares the time with the last one observed.
        let valid = self
            .permit
            .get()
            .is_some_and(|permit| now >= permit.started && now < permit.deadline);
        check(valid, "unavailable").map_err(refused)
    }

    pub fn occupied_by(&self, run: Option<String>) {
        if let Ok(mut active) = self.active_run.lock() {
            *active = run;
        }
    }
}

/// Remote operations that this process has not finished yet. Before the commit of
/// a launch, nothing else tells that a run may still appear.
#[derive(Default, Clone)]
pub(super) struct Launching(Arc<Mutex<BTreeMap<String, usize>>>);

/// Registration of one attempt, until it is dropped.
pub(super) struct Attempting(Launching, String);

impl Launching {
    pub fn enter(&self, id: &str) -> Attempting {
        *self.map().entry(id.to_owned()).or_default() += 1;
        Attempting(self.clone(), id.to_owned())
    }

    /// Whether more attempts than those of the caller are in progress.
    pub fn exceeds(&self, id: &str, own: usize) -> bool {
        self.map().get(id).is_some_and(|count| *count > own)
    }

    fn map(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, usize>> {
        // A count is always valid, even after a panic elsewhere.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for Attempting {
    fn drop(&mut self) {
        let mut map = self.0.map();
        if let Some(count) = map.get_mut(&self.1) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.1);
            }
        }
    }
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Answer one opened `run.launch`, or the `operation.read` of its receipt. The
    /// scope comes from verified state, never from the message.
    ///
    /// A definitive refusal leaves neither a run nor a receipt. Once the run is
    /// committed, the answer is always a receipt, or `unavailable` if it cannot be
    /// read. A caller that leaves after the authorization does not stop the launch.
    pub async fn handle_launch(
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
        match request.operation() {
            Operation::RunLaunch => {}
            Operation::OperationRead if body["operation"] == json!(Operation::RunLaunch) => {
                return self.read_launch(request, scope.binding, id).await;
            }
            _ => return Err(Code("capability_unavailable")),
        }

        // Before any read, so that a reader never misses this attempt.
        let attempting = self.launching.enter(id);
        let mut db = self.store.pool().acquire().await?;
        store::check_space(&mut db, scope.binding).await?;
        store::check_connect_id(&mut db, id).await?;
        // A repetition has no effect, so the relay has nothing to authorize.
        if let Some(receipt) = self.current_receipt(&mut db, id, 1).await? {
            return replay(request, &receipt, device);
        }
        drop(db);

        let invalid = || Code("validation_failed");
        let (ready, is_ready) = oneshot::channel();
        let (permit, answer) = oneshot::channel();
        let remote = Arc::new(Remote {
            request: LaunchRequest {
                operation_id: id.to_owned(),
                actor_id: canonical_json(&json!(device))?,
                deployment_id: body["deployment_id"]
                    .as_str()
                    .ok_or_else(invalid)?
                    .to_owned(),
                revision: body["expected_revision"].as_i64().ok_or_else(invalid)?,
            },
            params_sha256: parameters_digest(request.value())?,
            device: device.clone(),
            binding: scope.binding.clone(),
            rights: rights.clone(),
            instance: instance.clone(),
            relay: Mutex::new(Some(Asking { ready, answer })),
            permit: OnceLock::new(),
            active_run: Mutex::default(),
        });
        let (this, request) = (self.clone(), request.clone());
        let launch = tokio::spawn(async move {
            let _attempting = attempting;
            this.launch_remote(&request, remote).await
        });
        // An error means that the launch ended without needing the relay.
        if is_ready.await.is_ok() {
            let started = self.clock.now();
            let deadline = authority.authorize().await;
            let _ = permit.send(deadline.map(|deadline| Permit { started, deadline }));
        }
        launch.await.map_err(|_| unavailable())?
    }

    async fn read_launch(&self, request: &Message, binding: &Binding, id: &str) -> Check<Message> {
        // Read first: an attempt that ends in between has left its rows.
        let expected = self.launching.exceeds(id, 0);
        let mut db = self.store.pool().acquire().await?;
        store::check_space(&mut db, binding).await?;
        let found = match self.current_receipt(&mut db, id, 0).await {
            // To a reader, an operation of another kind does not exist here.
            Err(Code("operation_conflict")) => None,
            found => found?,
        };
        match found {
            Some(receipt) => Message::response(request, json!({ "receipt": receipt })),
            // The run may still be recorded.
            None if expected => Err(unavailable()),
            None => Err(Code("not_found")),
        }
    }

    /// Receipt as it can be shown now. `own` counts the attempts of the caller.
    async fn current_receipt(
        &self,
        db: &mut SqliteConnection,
        id: &str,
        own: usize,
    ) -> Check<Option<Receipt>> {
        use super::receipt::RecordedLaunch::Started;
        let found = recorded_launch(db, id).await?;
        if let Some(Started { pending, .. }) = found {
            if self.launching.exceeds(id, own) {
                return Ok(Some(pending));
            }
            // The start may have ended since the first read. No other begins.
            let found = recorded_launch(db, id).await?;
            return Ok(found.map(|found| found.concluded()));
        }
        Ok(found.map(|found| found.concluded()))
    }

    async fn launch_remote(&self, request: &Message, remote: Arc<Remote>) -> Check<Message> {
        let _starting = self.starting.lock().await;
        let id = &remote.request.operation_id;
        // Another attempt may have ended while this one waited.
        let mut db = self.store.pool().acquire().await?;
        if let Some(found) = recorded_launch(&mut db, id).await? {
            return replay(request, &found.concluded(), &remote.device);
        }
        drop(db);
        let result = self.start(&Cause::Remote(remote.clone())).await;

        // SQLite decides. The write lock is only granted once an uncertain commit
        // is settled.
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        if result.is_err() {
            // As for a local command, the refusal rolled back the time it was
            // based on.
            store::advance_clock(&mut tx, self.clock.now()).await?;
        }
        let found = recorded_launch(&mut tx, id).await?;
        tx.commit().await?;
        match (found, result) {
            (Some(found), _) => {
                let receipt = found.concluded();
                Message::response(request, json!({ "receipt": receipt, "replayed": false }))
            }
            (None, Ok(_)) => Err(unavailable()),
            (None, Err(error)) if error.code == DEPLOYMENT_BUSY.as_str() => {
                let active = remote.active_run.lock().map_err(|_| unavailable())?;
                Message::deployment_busy(request, active.as_deref())
            }
            (None, Err(error)) => Err(refusal_code(&error)),
        }
    }
}

pub(super) fn replay(request: &Message, receipt: &Receipt, device: &Device) -> Check<Message> {
    // With a receipt, the only decisions are a replay and a conflict.
    inspect_retry(Some(receipt), request, device)?;
    Message::response(request, json!({ "receipt": receipt, "replayed": true }))
}

/// Code for the author. The storage and the admission of the space may recover,
/// and an uncertain commit proves nothing. Any other reason is final.
fn refusal_code(error: &EngineFailure) -> Code {
    let code = error.code.as_str();
    if error.pointer == "usage" {
        return Code("capability_unavailable");
    }
    match Code::known(code) {
        // A capability of the version is missing, not the launch function.
        Some(Code("capability_unavailable")) => Code("validation_failed"),
        Some(known) => known,
        None if matches!(code, "STORAGE" | "UNCERTAIN") || code.starts_with("SPACE_") => {
            unavailable()
        }
        None => Code("validation_failed"),
    }
}

/// Failure in the receipt of a run that was recorded. The operation never starts
/// it again, so no code may suggest it.
pub(super) fn final_failure(error: &EngineFailure) -> Code {
    let code = refusal_code(error);
    if code.retryable() {
        Code("validation_failed")
    } else {
        code
    }
}
