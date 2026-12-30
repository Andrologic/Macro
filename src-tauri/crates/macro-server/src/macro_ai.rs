//! Macro AI for a guest space: its own service access and its daily limit. The
//! contract is `docs/macro-server/macro-ai.md`.
//!
//! **Not connected.** Only a test host lets a run reach [`MacroAi`], and no adapter
//! to the real service exists. [`NoMacroAi`] refuses everything, and so does a
//! space without a limit. No path leads from here to a personal provider.
//!
//! A call reserves its maximum in SQLite before it is sent. The measure of the
//! service then replaces the reservation. Without a measure, the reservation
//! stays counted and is reported as missing.
use crate::{
    connect::{canonical::sha256_hex, producer::Clock},
    connections::{ConnectionRef, Operation, WriteReason},
    error::SpaceError,
    host::{Account, Kind},
    policy::{AdmissionError, ClosedReason, Policy, PolicyGate},
    store::SpaceStore,
};
use serde_json::json;
use sqlx::SqliteConnection;
use std::{fmt, sync::Arc};

mod access;
mod ledger;
mod service;

pub use service::{
    MacroAiService, NoMacroAi, ServiceAnswer, ServiceCall, ServiceCredential, ServiceFailure,
    ServiceInstance,
};

type Result<T, E = MacroAiError> = std::result::Result<T, E>;

/// Why Macro AI is refused. Messages never contain an identifier or a content.
#[derive(Debug)]
pub enum MacroAiError {
    /// The space of the owner uses personal providers only.
    Forbidden,
    /// The access was withdrawn from this space, for good.
    Withdrawn,
    /// The instance has no usable access.
    AccessRequired,
    /// The run does not exist in this space or has ended.
    RunNotActive,
    /// Nobody set the daily limit.
    LimitUnset,
    /// The rest of the day cannot cover the maximum of the call.
    LimitReached { renews_at_ms: i64 },
    /// Calls since the last renewal were counted in another unit.
    UnitChanged { renews_at_ms: i64 },
    /// The limit changed since the caller read it.
    LimitConflict,
    /// The call is still running or already has another outcome.
    MeasureConflict,
    /// The service did not process the request.
    Unavailable,
    /// The service refused the access of this instance.
    AccessRejected,
    /// The service may have processed the request, but its answer is lost.
    OutcomeUnknown,
    /// The host policy, the identity or the storage refused.
    Admission(AdmissionError),
}

impl MacroAiError {
    /// Stable code, for the receipts and for Operate.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Forbidden => "provider_forbidden",
            Self::Withdrawn => "MACRO_AI_WITHDRAWN",
            Self::AccessRequired => "MACRO_AI_ACCESS_REQUIRED",
            Self::RunNotActive => "RUN_NOT_ACTIVE",
            Self::LimitUnset => "MACRO_AI_LIMIT_UNSET",
            Self::LimitReached { .. } => "MACRO_AI_LIMIT_REACHED",
            Self::UnitChanged { .. } => "MACRO_AI_UNIT_CHANGED",
            Self::LimitConflict => "MACRO_AI_LIMIT_CONFLICT",
            Self::MeasureConflict => "MACRO_AI_MEASURE_CONFLICT",
            Self::Unavailable => "MACRO_AI_UNAVAILABLE",
            Self::AccessRejected => "MACRO_AI_ACCESS_REJECTED",
            Self::OutcomeUnknown => "MACRO_AI_OUTCOME_UNKNOWN",
            Self::Admission(error) => error.code(),
        }
    }
}

impl fmt::Display for MacroAiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Forbidden => "Macro AI is reserved for guest spaces",
            Self::Withdrawn => "the Macro AI access of this space was withdrawn",
            Self::AccessRequired => "this space has no usable Macro AI access",
            Self::RunNotActive => "the run is not active",
            Self::LimitUnset => "the daily Macro AI limit is not set",
            Self::LimitReached { .. } => "the daily Macro AI limit is reached",
            Self::UnitChanged { .. } => "the unit of the Macro AI limit changed during the day",
            Self::LimitConflict => "the Macro AI limit changed in the meantime",
            Self::MeasureConflict => "the call cannot receive this measure",
            Self::Unavailable => "Macro AI is unavailable",
            Self::AccessRejected => "Macro AI refused the access of this space",
            Self::OutcomeUnknown => "the answer of Macro AI was lost",
            Self::Admission(error) => return error.fmt(f),
        })
    }
}

impl std::error::Error for MacroAiError {}

impl<E: Into<AdmissionError>> From<E> for MacroAiError {
    fn from(error: E) -> Self {
        Self::Admission(error.into())
    }
}

impl From<ServiceFailure> for MacroAiError {
    fn from(failure: ServiceFailure) -> Self {
        match failure {
            ServiceFailure::Unavailable => Self::Unavailable,
            ServiceFailure::AccessRejected => Self::AccessRejected,
            ServiceFailure::Interrupted { .. } => Self::OutcomeUnknown,
        }
    }
}

/// Administrative command, whose author was already checked by the caller.
/// Repeating it gives the same result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Command {
    pub operation_id: String,
    pub actor_id: String,
}

/// Daily limit of the space. **Every value is a product decision.** There is no
/// default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DailyLimit {
    /// Unit of the measures of the service.
    pub unit: String,
    pub ceiling: u64,
    /// Any past renewal. The next ones have the same wall time.
    pub renewed_at_ms: i64,
    /// IANA name of the zone of that wall time.
    pub time_zone: String,
}

/// Consumption of the whole space since the last renewal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Consumption {
    pub limit_revision: i64,
    pub unit: String,
    pub ceiling: u64,
    pub renewed_at_ms: i64,
    pub renews_at_ms: i64,
    pub measured_units: u64,
    /// Maximum of the calls in progress.
    pub reserved_units: u64,
    /// Maximum of the calls without a measure. An estimate, to show as such.
    pub missing_units: u64,
    pub missing_calls: u64,
    pub remaining_units: u64,
}

/// One call of a run, reviews included.
#[derive(Clone)]
pub struct CallRequest {
    /// Chosen by the caller and used for one call only.
    pub call_id: String,
    pub system_id: String,
    /// Highest possible consumption, in the unit of the limit.
    pub maximum_units: u64,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallState {
    /// Admitted, without an outcome yet.
    Reserved,
    Measured {
        units: u64,
    },
    /// Counted for its maximum, because the consumption is unknown.
    Missing,
    /// Certainly not processed. Counted for nothing.
    Released,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallOutcome {
    Answered {
        body: Vec<u8>,
        /// `None` if the measure is missing.
        units: Option<u64>,
    },
    /// This call was already admitted. Nothing was sent, and the answer is not
    /// kept.
    Replayed(CallState),
}

/// State of a withdrawal. The space is blocked in both cases.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Withdrawal {
    /// False while Macro AI has not confirmed. Repeat the command later.
    pub service_confirmed: bool,
}

/// Macro AI access of one space.
pub struct MacroAi<S, C> {
    store: Arc<SpaceStore>,
    gate: PolicyGate,
    service: S,
    clock: C,
    /// One request for an access at a time.
    opening: tokio::sync::Mutex<()>,
}

impl<S, C> MacroAi<S, C>
where
    S: MacroAiService,
    C: Clock + Send + Sync + 'static,
{
    /// Take over the calls and the withdrawal of a previous process. Call it once
    /// per process, before any run. It never contacts the service.
    pub async fn open(store: Arc<SpaceStore>, service: S, clock: C) -> Result<Arc<Self>> {
        let gate = PolicyGate::new(store.space())?;
        let mut db = store.pool().acquire().await?;
        ledger::interrupt(&mut db).await?;
        let withdrawn = access::withdrawal(&mut db).await?.is_some();
        drop(db);
        if withdrawn {
            access::revoke_others(&store, None).await?;
        }
        Ok(Arc::new(Self {
            store,
            gate,
            service,
            clock,
            opening: tokio::sync::Mutex::new(()),
        }))
    }

    /// Give the instance its access, unless it already has one.
    pub async fn provision(&self, command: &Command) -> Result<()> {
        self.open_access(command, false).await
    }

    /// Replace the access, for instance after [`MacroAiError::AccessRejected`].
    pub async fn renew(&self, command: &Command) -> Result<()> {
        self.open_access(command, true).await
    }

    async fn open_access(&self, command: &Command, replace: bool) -> Result<()> {
        let _opening = self.opening.lock().await;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let instance = self.instance(&mut tx).await?;
        self.check_open()?;
        let mut connection = access::connection(&instance, self.service.destination());
        let params = json!(["macro-ai-access/1", connection.binding_sha256, replace]);
        let params_sha256 = sha256_hex(params.to_string().as_bytes());
        let done = ledger::receipt(
            &mut tx,
            command,
            "connection.write",
            &connection.id,
            &params_sha256,
        )
        .await?
        .is_some();
        let usable = access::refresh(&mut tx, &mut connection).await?;
        tx.rollback().await?;
        if done || (usable && !replace) {
            return Ok(());
        }
        let credential = self
            .service
            .open_access(&command.operation_id, &instance)
            .await?;
        let operation = Operation {
            id: command.operation_id.clone(),
            actor: command.actor_id.clone(),
            params_sha256,
        };
        let receipt = self
            .store
            .write_secret(
                &operation,
                &connection,
                WriteReason::Reconnection,
                credential.expose(),
            )
            .await?;
        // Also drops the new access if a withdrawal happened in the meantime.
        access::revoke_others(&self.store, Some(&connection.id)).await?;
        let mut db = self.store.pool().acquire().await?;
        if access::withdrawal(&mut db).await?.is_some() {
            return Err(MacroAiError::Withdrawn);
        }
        receipt
            .succeeded
            .then_some(())
            .ok_or_else(|| SpaceError::VaultUnavailable.into())
    }

    /// Withdraw the access for good. The local effect comes first and does not
    /// depend on the service. The caller also stops the runs of the space.
    pub async fn withdraw(&self, command: &Command) -> Result<Withdrawal> {
        const KIND: &str = "macro_ai.withdraw";
        // A withdrawn space may have no readable policy any more.
        if matches!(self.gate.storage(), Ok(policy) if policy.kind() != Kind::Guest) {
            return Err(MacroAiError::Forbidden);
        }
        let params = sha256_hex(KIND.as_bytes());
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let known = ledger::receipt(&mut tx, command, KIND, "macro-ai", &params).await?;
        if known.is_none() {
            let now = ledger::observe_clock(&mut tx, self.clock.now()).await?;
            let body = json!({ "state": "withdrawn" });
            ledger::record(&mut tx, command, KIND, "macro-ai", &params, &body, now).await?;
            sqlx::query(
                "INSERT INTO server_macro_ai_withdrawal (singleton, withdrawn_at_ms) VALUES (1, ?)
                 ON CONFLICT DO NOTHING",
            )
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        let confirmed = access::withdrawal(&mut tx).await? == Some(true);
        let bound = bound_instance(&mut tx).await?.1;
        tx.commit().await?;
        // A failure of the vault must not prevent the service from being told.
        let revoked = access::revoke_others(&self.store, None).await;
        // An access being opened must not reach the service after its closing.
        let _opening = self.opening.lock().await;
        let service_confirmed = match bound {
            _ if confirmed => true,
            // Never associated, so the service cannot know it.
            None => true,
            Some(instance) => self.service.close_access(&instance).await.is_ok(),
        };
        if service_confirmed && !confirmed {
            sqlx::query("UPDATE server_macro_ai_withdrawal SET service_confirmed = 1")
                .execute(self.store.pool())
                .await?;
        }
        revoked?;
        Ok(Withdrawal { service_confirmed })
    }

    /// Replace the daily limit and return its revision. `expected_revision` is
    /// zero for the first one. Reserved for the operator, never for a guest.
    pub async fn set_limit(
        &self,
        command: &Command,
        expected_revision: i64,
        limit: &DailyLimit,
    ) -> Result<i64> {
        self.guest()?;
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let revision =
            ledger::set_limit(&mut tx, command, expected_revision, limit, self.clock.now()).await?;
        tx.commit().await?;
        Ok(revision)
    }

    /// Consumption to show in Operate, or `None` without a limit.
    pub async fn consumption(&self) -> Result<Option<Consumption>> {
        let mut tx = self.store.pool().begin().await?;
        ledger::read(&mut tx, self.clock.now()).await
    }

    /// Record the measure of a call that ended without one.
    pub async fn record_measure(&self, call_id: &str, units: u64) -> Result<()> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        ledger::measure(&mut tx, call_id, units).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Send one call of an active run. A caller that stops waiting does not stop
    /// it, so its measure is still recorded.
    ///
    /// An error never leads to another provider. Whether to try again, with a new
    /// `call_id`, belongs to the caller.
    pub async fn call(self: &Arc<Self>, request: CallRequest) -> Result<CallOutcome> {
        let (this, call_id) = (self.clone(), request.call_id.clone());
        match tokio::spawn(async move { this.call_once(&request).await }).await {
            Ok(result) => result,
            Err(_) => {
                self.settle(&call_id, CallState::Missing).await?;
                Err(MacroAiError::OutcomeUnknown)
            }
        }
    }

    async fn call_once(&self, request: &CallRequest) -> Result<CallOutcome> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let admitted = self.admit(&mut tx, request).await;
        // Also after a refusal, which only wrote the time it was based on.
        // Setting the clock back must not renew the limit.
        tx.commit().await?;
        let (connection, unit) = match admitted? {
            Admitted::New(connection, unit) => (connection, unit),
            Admitted::Known(state) => return Ok(CallOutcome::Replayed(state)),
        };
        // The policy again, then the exact generation read by the admission.
        let access = match self.guest() {
            Ok(_) => self
                .store
                .read_secret(&connection)
                .await
                .map_err(Into::into),
            Err(error) => Err(error),
        };
        let access = match access {
            Ok(access) => access,
            Err(error) => {
                self.settle(&request.call_id, CallState::Released).await?;
                return Err(error);
            }
        };
        let call = ServiceCall {
            call_id: &request.call_id,
            system_id: &request.system_id,
            body: &request.body,
            maximum_units: request.maximum_units,
            unit: &unit,
        };
        let result = self.service.call(&access, call).await;
        drop(access);
        let measured = |units: Option<u64>| {
            units.map_or(CallState::Missing, |units| CallState::Measured { units })
        };
        let ended = match &result {
            Ok(answer) => measured(answer.units),
            Err(ServiceFailure::Interrupted { units }) => measured(*units),
            Err(ServiceFailure::Unavailable | ServiceFailure::AccessRejected) => {
                CallState::Released
            }
        };
        self.settle(&request.call_id, ended).await?;
        let answer = result?;
        // The access may have been withdrawn during the call.
        self.guest()?;
        let mut db = self.store.pool().acquire().await?;
        if access::withdrawal(&mut db).await?.is_some() {
            return Err(MacroAiError::Withdrawn);
        }
        Ok(CallOutcome::Answered {
            body: answer.body,
            units: answer.units,
        })
    }

    /// Every check of a call and its reservation, which is the last write.
    async fn admit(&self, tx: &mut SqliteConnection, request: &CallRequest) -> Result<Admitted> {
        let named = |text: &str| !text.is_empty() && text.len() <= 256;
        if !named(&request.call_id) || !named(&request.system_id) || request.maximum_units == 0 {
            return Err(SpaceError::InvalidRequest.into());
        }
        let instance = self.instance(tx).await?;
        if let Some(state) = ledger::known_call(tx, request).await? {
            return Ok(Admitted::Known(state));
        }
        let now = ledger::observe_clock(tx, self.clock.now()).await?;
        let active: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM server_runs
                            WHERE system_id = ? AND ended_at_ms IS NULL)",
        )
        .bind(&request.system_id)
        .fetch_one(&mut *tx)
        .await?;
        if !active {
            return Err(MacroAiError::RunNotActive);
        }
        let mut connection = access::connection(&instance, self.service.destination());
        if !access::refresh(tx, &mut connection).await? {
            return Err(MacroAiError::AccessRequired);
        }
        let unit = ledger::reserve(tx, request, now).await?;
        Ok(Admitted::New(connection, unit))
    }

    async fn settle(&self, call_id: &str, ended: CallState) -> Result<()> {
        let mut db = self.store.pool().acquire().await?;
        ledger::settle(&mut db, call_id, ended).await.map(drop)
    }

    /// Policy of a guest that may finish its current work. As for the engine, a
    /// suspension only prevents new departures. A withdrawal prevents calls.
    fn guest(&self) -> Result<Policy> {
        let policy = self.gate.storage()?;
        if policy.kind() != Kind::Guest {
            return Err(MacroAiError::Forbidden);
        }
        match policy.closed() {
            None | Some(ClosedReason::Suspended) => Ok(policy),
            Some(reason) => Err(AdmissionError::Closed(reason).into()),
        }
    }

    /// A new access also needs an open admission.
    fn check_open(&self) -> Result<()> {
        match self.gate.storage()?.closed() {
            None => Ok(()),
            Some(reason) => Err(AdmissionError::Closed(reason).into()),
        }
    }

    /// Instance of this space, if the host and the database agree on it.
    async fn instance(&self, tx: &mut SqliteConnection) -> Result<ServiceInstance> {
        let policy = self.guest()?;
        let (hold, instance) = bound_instance(tx).await?;
        if hold != "none" {
            return Err(AdmissionError::Held.into());
        }
        let instance = instance.ok_or(AdmissionError::AccountMismatch)?;
        if instance.space_id != self.store.space().context().space_id().as_str() {
            return Err(SpaceError::ForeignDatabase.into());
        }
        let account = Account {
            relay_origin: instance.relay_origin.clone(),
            account_id: instance.account_id.clone(),
        };
        if policy.account() != Some(&account) {
            return Err(AdmissionError::AccountMismatch.into());
        }
        if access::withdrawal(tx).await?.is_some() {
            return Err(MacroAiError::Withdrawn);
        }
        Ok(instance)
    }
}

enum Admitted {
    New(ConnectionRef, String),
    Known(CallState),
}

/// Hold of the space, and its instance once it is associated.
async fn bound_instance(tx: &mut SqliteConnection) -> Result<(String, Option<ServiceInstance>)> {
    type Row = (
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let row: Option<Row> = sqlx::query_as(
        "SELECT space_id, hold, relay_origin, account_id, instance_id FROM server_space",
    )
    .fetch_optional(tx)
    .await?;
    let (space_id, hold, relay_origin, account_id, instance_id) =
        row.ok_or(SpaceError::ForeignDatabase)?;
    let instance = match (relay_origin, account_id, instance_id) {
        (Some(relay_origin), Some(account_id), Some(instance_id)) => Some(ServiceInstance {
            space_id,
            relay_origin,
            account_id,
            instance_id,
        }),
        _ => None,
    };
    Ok((hold, instance))
}
