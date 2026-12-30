//! Life of the process of an associated personal space, between systemd and
//! [`PersonalSpace`]: local readiness, identity from the host, restart, stop.
//!
//! [`qualified`] gives the ordinary command its [`Composition`]. It serves a space
//! whose owner is already associated. **Nothing here associates a space**, and no
//! exchange with the real Connect took place yet.
//!
//! `READY=1` only means that the storage is open and locked, that the policy
//! admits this owner and that a stop signal is now handled. The host waits for
//! it before it answers any space, so it cannot depend on the host. **It never
//! means that the relay or the producer works**: the status line and [`Event`]
//! say that separately.
use super::{
    ensure,
    host_client::ActiveOwner,
    hpke::Suite,
    https::HttpsRelay,
    keys,
    message::is_label,
    operation::Capability,
    personal::{admitted_policy, HostSettings, PersonalSpace, ReopenError},
    producer::{Clock, Step},
    revocation::Inquiry,
    sealed::SealedSuite,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    transport::RelayTransport,
    Check, Code, ACCOUNT_DELETED,
};
use crate::{
    connections::providers::ProviderError,
    deployment::{discard_transfers, AgentCapability},
    error::SpaceError,
    host::Kind,
    identity::ServerSpaceId,
    policy::{AdmissionError, PolicyGate},
    recovery::{is_withdrawn, reconcile, StartupReport},
    store::SpaceStore,
};
use argentic_runtime::api::interrupt_previous_runs;
use macro_engine::schedule::TickReport;
use sqlx::SqlitePool;
use std::{
    cell::Cell,
    env, fmt, fs,
    future::Future,
    io,
    os::{
        linux::net::SocketAddrExt,
        unix::{
            ffi::OsStrExt,
            net::{SocketAddr, UnixDatagram},
        },
    },
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    signal::unix::{signal, SignalKind},
    sync::watch,
};

const RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(30);
const CONFIRMING: &str = "STATUS=Access withdrawn. Confirming the stop to the relay.";

/// What this machine must provide to serve a space. The identity has a default,
/// because it only comes from the host.
pub trait Composition {
    type Relay: RelayTransport + Sync;
    type Suite: SealedSuite;

    /// Called after `READY=1`, and again while the host is unavailable.
    fn discover(&self, space: &ServerSpaceId) -> impl Future<Output = Check<ActiveOwner>> {
        ActiveOwner::discover(space)
    }
    /// Ask the host to withdraw the space of a deleted account.
    fn retire(&self, owner: &ActiveOwner, account_id: &str) -> impl Future<Output = Check> {
        owner.retire(account_id)
    }
    /// Name and functions qualified on this machine.
    fn settings(&self, owner: ActiveOwner) -> HostSettings;
    /// Client bound to the origin that the host gave.
    fn relay(&self, origin: &RelayOrigin) -> Check<Self::Relay>;
    /// Must not keep a copy of the private encryption key.
    fn import(&self, private: &[u8; 32]) -> Check<Self::Suite>;
}

/// Composition of the installed server. The caller handles `None`, that no build
/// for Linux returns any more.
pub fn qualified() -> Option<impl Composition> {
    Some(Installed)
}

/// The last two require a separate approval for every command and local address.
pub(super) const QUALIFIED: [AgentCapability; 5] = [
    AgentCapability::Models,
    AgentCapability::RemoteMcp,
    AgentCapability::PrivateFiles,
    AgentCapability::CustomScripts,
    AgentCapability::LocalNetwork,
];

/// The host over its own socket, HTTPS to the relay with public authorities, HPKE
/// of the package, and the functions of a personal space that are implemented.
struct Installed;

impl Composition for Installed {
    type Relay = HttpsRelay;
    type Suite = Suite;

    fn settings(&self, owner: ActiveOwner) -> HostSettings {
        HostSettings {
            owner,
            server_label: server_label(),
            // Each one has a service in `PersonalSpace`. A producer announces none
            // without its service.
            enabled: [
                Capability::Rights,
                Capability::Publication,
                Capability::Mandates,
                Capability::Receipts,
                Capability::Schedules,
                Capability::Lifecycle,
                Capability::Launch,
                Capability::Inventory,
                Capability::Details,
                Capability::Stop,
                Capability::Decisions,
                Capability::Providers,
                Capability::Connections,
            ]
            .into(),
            qualified: QUALIFIED.into(),
        }
    }
    fn relay(&self, origin: &RelayOrigin) -> Check<HttpsRelay> {
        // It only prepares the client. Another try with this origin cannot help.
        HttpsRelay::new(origin.clone()).map_err(|_| Code("validation_failed"))
    }
    fn import(&self, private: &[u8; 32]) -> Check<Suite> {
        Suite::import(private)
    }
}

/// Name of this machine for its owner, who may change it. It identifies nothing.
/// An association offer must use it too, so that both show the same name.
pub fn server_label() -> String {
    label_of(fs::read_to_string("/proc/sys/kernel/hostname").ok())
}

/// A name that the contract cannot carry must not keep a space closed.
fn label_of(hostname: Option<String>) -> String {
    hostname
        .map(|name| name.trim().to_owned())
        .filter(|name| is_label(name))
        .unwrap_or_else(|| "Macro Server".into())
}

/// Clock of the machine.
#[derive(Debug, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> i64 {
        // A clock before 1970 is behind every recorded instant, so it is refused.
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| elapsed.as_millis().try_into().ok())
            .unwrap_or(0)
    }
}

/// What the journal of the service should show. No event carries private data.
#[derive(Debug)]
pub enum Event {
    /// The host does not answer yet. Only the first failure is reported.
    HostUnavailable,
    /// The previous runs are reconciled. The relay was not contacted yet.
    Resumed(StartupReport),
    /// The relay answers, or no longer does. Only the changes are reported.
    Relay(Check),
    /// A mandate keeps its current expiry.
    NotRenewed(Code),
    /// Connect confirmed the revocation of this instance. No departure, mandate or
    /// connection remains, even after a restart. The stop is not confirmed yet.
    Withdrawn,
    /// Connect recorded the stop of the withdrawn space.
    Acknowledged,
    /// Connect confirmed the deletion of the account. The host is asked to withdraw
    /// the space, whose data it removes at the announced date.
    AccountDeleted,
    /// Pass of the planner that refused a departure or failed.
    Departures(TickReport),
}

/// Why the service ended without being asked to.
#[derive(Debug)]
pub enum ServiceError {
    /// The space, its policy or the identity given by the host.
    Refused(ReopenError),
    /// The running space ended: withdrawn policy, relay, interrupted cleanup, or
    /// `instance_revoked` or `account_deleted` once Connect knows that the withdrawn
    /// space stopped.
    Interrupted(Code),
    /// systemd or the signals.
    System(&'static str, io::Error),
}

/// What the service manager can expect from another start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outlook {
    /// This version cannot serve the space.
    Unsupported,
    /// Another start may succeed, or will tell why the space stays closed.
    Temporary,
    /// Someone must act first.
    Permanent,
}

impl ServiceError {
    /// Stable code, from the contract of the part that refused.
    pub fn code(&self) -> &str {
        match self {
            Self::Refused(error) => error.code(),
            Self::Interrupted(code) => code.as_str(),
            Self::System(..) => "SPACE_SYSTEM_FAILED",
        }
    }

    pub fn outlook(&self) -> Outlook {
        let code = match self {
            Self::System(..)
            | Self::Refused(
                ReopenError::Engine(_)
                | ReopenError::Space(AdmissionError::Space(SpaceError::Database(_)))
                | ReopenError::Models(ProviderError::Space(SpaceError::Database(_))),
            )
            // The policy changed while the space was running. A new start reads
            // it again: it serves the space, or refuses it for good.
            | Self::Interrupted(Code("forbidden")) => return Outlook::Temporary,
            Self::Refused(ReopenError::Refused(code)) | Self::Interrupted(code) => *code,
            Self::Refused(_) => return Outlook::Permanent,
        };
        match code.as_str() {
            "capability_unavailable" => Outlook::Unsupported,
            "revocations_pending" | "clock_untrusted" => Outlook::Temporary,
            _ if code.retryable() => Outlook::Temporary,
            _ => Outlook::Permanent,
        }
    }
}

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(error) => error.fmt(f),
            Self::Interrupted(code) => write!(f, "the running space ended: {code}"),
            Self::System(step, error) => write!(f, "{step}: {}", error.kind()),
        }
    }
}

impl std::error::Error for ServiceError {}

impl<E: Into<ReopenError>> From<E> for ServiceError {
    fn from(error: E) -> Self {
        Self::Refused(error.into())
    }
}

/// Serve an open space until `SIGTERM` or `SIGINT`, then close its storage. A
/// delivery already received is finished first.
///
/// Call it once per process, inside its runtime, with the constraints of
/// [`PersonalSpace::reopen`].
pub async fn serve<P: Composition, C>(
    store: SpaceStore,
    clock: C,
    composition: P,
    observe: impl Fn(Event),
) -> Result<(), ServiceError>
where
    C: Clock + Clone + Send + Sync + 'static,
{
    let policy = PolicyGate::new(store.space());
    serve_under(policy, store, clock, composition, observe).await
}

/// Only the tests give another policy than that of the installation.
async fn serve_under<P: Composition, C>(
    policy: Result<PolicyGate, AdmissionError>,
    store: SpaceStore,
    clock: C,
    composition: P,
    observe: impl Fn(Event),
) -> Result<(), ServiceError>
where
    C: Clock + Clone + Send + Sync + 'static,
{
    let store = Arc::new(store);
    let result = match policy {
        Ok(policy) => supervise(policy, &store, clock, composition, observe).await,
        Err(error) => Err(error.into()),
    };
    // Also after a refusal. Nothing depends on this message.
    let _ = notify("STOPPING=1");
    close(store.pool()).await;
    result
}

/// Close the connections one after the other, so that the last one empties and
/// removes the journal of SQLite. A dropped connection returns to its pool in a
/// task. Closing the pool before that would close several at once, and each would
/// leave the journal to the others. The next start would still read it.
async fn close(pool: &SqlitePool) {
    let returned = async {
        while pool.num_idle() < pool.size() as usize {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    };
    let _ = tokio::time::timeout(RETRY, returned).await;
    pool.close().await;
}

async fn supervise<P: Composition, C>(
    policy: PolicyGate,
    store: &Arc<SpaceStore>,
    clock: C,
    composition: P,
    observe: impl Fn(Event),
) -> Result<(), ServiceError>
where
    C: Clock + Clone + Send + Sync + 'static,
{
    if is_withdrawn(store).await.map_err(|_| Code("unavailable"))? {
        return conclude(policy, store, clock, composition, observe).await;
    }
    // A space that cannot run must never look ready.
    let admitted = admitted_policy(&policy, store).await?;
    ensure(admitted.kind() == Kind::Owner, "capability_unavailable")?;

    // Before `READY=1`, `SIGTERM` stops the process at once, as a crash would.
    // From here on, it is only a request.
    let mut stop =
        stop_signals().map_err(|error| ServiceError::System("watching the stop signals", error))?;
    // systemd and the host wait for this message, so failing to send it is a failure.
    notify("READY=1\nSTATUS=Local storage open. Not connected to the relay.")
        .map_err(|error| ServiceError::System("notifying systemd", error))?;

    let space_id = store.space().context().space_id();
    let Some(owner) = discover(&composition, space_id, &mut stop, &observe).await? else {
        return Ok(());
    };
    let relay = composition.relay(owner.origin())?;
    let settings = composition.settings(owner.clone());
    let import = |private: &[u8; 32]| composition.import(private);
    let (space, report) =
        PersonalSpace::reopen_under(policy, store.clone(), settings, relay, clock, import).await?;
    observe(Event::Resumed(report));

    // `None` until the first outcome, so nothing claims a connection before it.
    let reachable = Cell::new(None);
    let relay_event = |outcome: Check| {
        if reachable.replace(Some(outcome)) != Some(outcome) {
            let _ = notify(match outcome {
                Ok(()) => "STATUS=Connected to the relay.",
                Err(_) => "STATUS=The relay does not answer. Trying again.",
            });
            observe(Event::Relay(outcome));
        }
    };
    let withdrawn = Cell::new(false);
    let result = space
        .run(
            stop.clone(),
            |outcome| match outcome {
                Ok(Step::NotRenewed(code)) => observe(Event::NotRenewed(code)),
                Ok(Step::Withdrawn) => {
                    withdrawn.set(true);
                    let _ = notify(CONFIRMING);
                    observe(Event::Withdrawn);
                }
                Ok(Step::Acknowledged) => observe(Event::Acknowledged),
                // Keep the status of the withdrawal.
                Err(code) if withdrawn.get() => observe(Event::Relay(Err(code))),
                other => relay_event(other.map(drop)),
            },
            |tick| {
                if tick.clock_untrusted || !tick.refused.is_empty() || !tick.failures.is_empty() {
                    observe(Event::Departures(tick));
                }
            },
        )
        .await;
    if result == Err(ACCOUNT_DELETED) {
        let account = admitted.account().ok_or(Code("identity_mismatch"))?;
        let account = &account.account_id;
        return retire(&composition, &owner, account, &mut stop, &observe).await;
    }
    result.map_err(ServiceError::Interrupted)
}

/// Ask the host until it withdraws the space, then give [`ACCOUNT_DELETED`]. The host
/// stops this process meanwhile, and `Ok` only means that the stop came first. If the
/// host did not record the request, the next start asks Connect, then the host, again.
async fn retire(
    composition: &impl Composition,
    owner: &ActiveOwner,
    account_id: &str,
    stop: &mut watch::Receiver<bool>,
    observe: &impl Fn(Event),
) -> Result<(), ServiceError> {
    observe(Event::AccountDeleted);
    let mut delay = RETRY;
    loop {
        let attempt = async {
            let outcome = composition.retire(owner, account_id).await;
            if outcome == Err(Code("unavailable")) {
                if delay == RETRY {
                    observe(Event::HostUnavailable);
                }
                tokio::time::sleep(delay).await;
                return None;
            }
            Some(outcome)
        };
        tokio::select! {
            biased;
            _ = stop.wait_for(|done| *done) => return Ok(()),
            outcome = attempt => if let Some(outcome) = outcome {
                let ended = outcome.err().unwrap_or(ACCOUNT_DELETED);
                return Err(ServiceError::Interrupted(ended));
            },
        }
        delay = (delay * 2).min(LONGEST_RETRY);
    }
}

/// Start of a space that Connect withdrew, whose confirmation may have been lost.
/// Only confirm its stop again, which also tells whether the account was deleted
/// since. Neither the producer nor the engine starts.
///
/// `READY=1` does not mean here that the space can work: the host answers no unit
/// before it, and the identity comes from the host.
async fn conclude<P: Composition>(
    policy: PolicyGate,
    store: &Arc<SpaceStore>,
    clock: impl Clock,
    composition: P,
    observe: impl Fn(Event),
) -> Result<(), ServiceError> {
    let kind = policy.storage()?.kind();
    ensure(kind == Kind::Owner, "capability_unavailable")?;
    // The process of these runs is gone. Record it before confirming anything.
    interrupt_previous_runs(store.pool()).await?;
    reconcile(store).await.map_err(|_| Code("unavailable"))?;
    // Opening the storage already erased the secrets of the connections.
    let _ = discard_transfers(store).await;

    let mut stop =
        stop_signals().map_err(|error| ServiceError::System("watching the stop signals", error))?;
    notify(&format!("READY=1\n{CONFIRMING}"))
        .map_err(|error| ServiceError::System("notifying systemd", error))?;
    observe(Event::Withdrawn);
    let space_id = store.space().context().space_id();
    let Some(owner) = discover(&composition, space_id, &mut stop, &observe).await? else {
        return Ok(());
    };
    let (_, binding) = SpaceInstanceStore::resume(store, &owner.origin, &owner.instance_id).await?;
    owner.check(&binding)?;
    let import = |private: &[u8; 32]| composition.import(private);
    let (key, _) = keys::load(store, Some(&binding), import).await?;
    let relay = composition.relay(owner.origin())?;
    let inquiry = Inquiry {
        transport: &relay,
        origin: &owner.origin,
        key: &key,
        binding: &binding,
        clock: &clock,
    };
    let failing = Cell::new(false);
    let result = inquiry
        .confirm(&mut stop, |outcome| match outcome {
            Ok(()) => observe(Event::Acknowledged),
            Err(code) if !failing.replace(true) => observe(Event::Relay(Err(code))),
            Err(_) => {}
        })
        .await;
    if result == Err(ACCOUNT_DELETED) {
        let account = &binding.account_id;
        return retire(&composition, &owner, account, &mut stop, &observe).await;
    }
    result.map_err(ServiceError::Interrupted)
}

/// Ask the host until it answers. It may still be starting the other spaces.
/// Return `None` if the stop comes first: this request changes nothing.
async fn discover(
    composition: &impl Composition,
    space: &ServerSpaceId,
    stop: &mut watch::Receiver<bool>,
    observe: &impl Fn(Event),
) -> Check<Option<ActiveOwner>> {
    let mut delay = RETRY;
    loop {
        let attempt = async {
            match composition.discover(space).await {
                Err(Code("unavailable")) => {
                    if delay == RETRY {
                        observe(Event::HostUnavailable);
                    }
                    tokio::time::sleep(delay).await;
                    None
                }
                answer => Some(answer),
            }
        };
        tokio::select! {
            biased;
            _ = stop.wait_for(|done| *done) => return Ok(None),
            answer = attempt => if let Some(answer) = answer {
                return answer.map(Some);
            },
        }
        delay = (delay * 2).min(LONGEST_RETRY);
    }
}

/// True once `SIGTERM` or `SIGINT` was received. systemd is told at once, because
/// the current delivery may take a while. A second signal changes nothing:
/// `TimeoutStopSec` bounds the stop.
fn stop_signals() -> io::Result<watch::Receiver<bool>> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let (stop, receiver) = watch::channel(false);
    tokio::spawn(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
        let _ = notify("STOPPING=1\nSTATUS=Finishing the current work.");
        stop.send_replace(true);
    });
    Ok(receiver)
}

/// Tell systemd about a state. Without `NOTIFY_SOCKET`, nobody waits for it.
fn notify(state: &str) -> io::Result<()> {
    let Some(path) = env::var_os("NOTIFY_SOCKET") else {
        return Ok(());
    };
    let address = match path.as_bytes().strip_prefix(b"@") {
        Some(name) => SocketAddr::from_abstract_name(name)?,
        None => SocketAddr::from_pathname(&path)?,
    };
    // A full notification queue must not block the runtime or delay SIGTERM.
    // Readiness errors are fatal. Later status changes are best effort.
    let socket = UnixDatagram::unbound()?;
    socket.set_nonblocking(true)?;
    socket.send_to_addr(state.as_bytes(), &address).map(drop)
}

#[cfg(test)]
mod tests;
