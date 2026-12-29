//! Restart of an associated personal space: the durable identity, the models of
//! the owner and every service of the producer, over one open [`SpaceStore`].
//!
//! The installed service supplies the transport and imports the encryption key.
//! Publications and launches share the current settings of the owner.
//! Without a mandate and a relay offering the space proof, rights expire after 24 hours.
use super::{
    connections::SpaceConnections,
    controls::SpaceControls,
    ensure,
    host_client::ActiveOwner,
    identity::Usage,
    inventory::SpaceInventory,
    keys,
    launches::SpaceLaunches,
    operation::Capability,
    producer::{Clock, Instance, Producer, Step},
    providers::SpaceProviders,
    publications::SpacePublications,
    schedules::SpaceSchedules,
    sealed::SealedSuite,
    session::Secret,
    store::SpaceInstanceStore,
    transport::{RelayReply, RelayRequest, RelayTransport, TransportError},
    Check, Code, INSTANCE_REVOKED,
};
use crate::{
    connections::{
        access::{
            setup::{PersonalSetup, SetupError},
            PersonalModels,
        },
        mcp::McpCatalog,
        providers::{ProviderCatalog, ProviderError},
    },
    deployment::{
        Inspection, Launches, Perimeter, Publications, Qualified, ReceivedVersion, VersionInspector,
    },
    error::SpaceError,
    host::Kind,
    policy::{AdmissionError, ClosedReason, Policy, PolicyGate},
    recovery::StartupReport,
    store::SpaceStore,
};
use argentic_runtime::persistence::dto::EngineFailure;
use macro_engine::schedule::TickReport;
use std::{collections::BTreeSet, fmt, sync::Arc};
use tokio::sync::watch;

/// What the host knows of the space and qualified on this machine. None of it
/// comes from a delivery, and nothing has a default value.
#[derive(Debug, Clone)]
pub struct HostSettings {
    /// Machine and instance returned by the host over its own socket.
    pub owner: ActiveOwner,
    /// Name of the server in the association offer.
    pub server_label: String,
    /// Functions to announce. An empty set serves only the reads that need none.
    pub enabled: BTreeSet<Capability>,
    /// What the agents may use.
    pub qualified: Qualified,
}

/// Why the space does not start again. No exchange with the relay took place.
#[derive(Debug)]
pub enum ReopenError {
    /// The policy of the host, the association, the keys or the storage.
    Space(AdmissionError),
    /// The saved models of the owner.
    Models(ProviderError),
    /// The engine, or the reconciliation of its previous runs.
    Engine(EngineFailure),
    /// The space or its settings do not suit this producer.
    Refused(Code),
}

impl ReopenError {
    /// Stable code, from the contract of the part that refused.
    pub fn code(&self) -> &str {
        match self {
            Self::Space(error) => error.code(),
            Self::Models(error) => error.code(),
            Self::Engine(error) => &error.code,
            Self::Refused(code) => code.as_str(),
        }
    }
}

impl fmt::Display for ReopenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Space(error) => error.fmt(f),
            Self::Models(error) => error.fmt(f),
            Self::Engine(error) => error.fmt(f),
            Self::Refused(code) => code.fmt(f),
        }
    }
}

impl std::error::Error for ReopenError {}

impl<E: Into<AdmissionError>> From<E> for ReopenError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

impl From<ProviderError> for ReopenError {
    fn from(error: ProviderError) -> Self {
        Self::Models(error)
    }
}

impl From<EngineFailure> for ReopenError {
    fn from(error: EngineFailure) -> Self {
        Self::Engine(error)
    }
}

impl From<SetupError> for ReopenError {
    fn from(error: SetupError) -> Self {
        match error {
            SetupError::Admission(error) => Self::Space(error),
            SetupError::Provider(error) => Self::Models(error),
            SetupError::Refused(code) => Self::Refused(code),
        }
    }
}

impl From<Code> for ReopenError {
    fn from(code: Code) -> Self {
        Self::Refused(code)
    }
}

/// Bind one running producer to the exact open policy admitted at startup.
/// The planner still admits each departure separately under its database lock.
struct AdmissionWatch {
    gate: PolicyGate,
    admitted: Policy,
    closed: watch::Sender<bool>,
}

impl AdmissionWatch {
    fn open(&self) -> bool {
        if *self.closed.borrow() {
            return false;
        }
        // Suspension closes departures, not the controls of existing work.
        // Accept only the direct suspension of this exact owner. A change of
        // account or an intervening replacement requires a fresh admission.
        if self.gate.storage().is_ok_and(|policy| {
            policy == self.admitted
                || (policy.closed() == Some(ClosedReason::Suspended)
                    && policy.kind() == self.admitted.kind()
                    && policy.account() == self.admitted.account()
                    && self.admitted.revision().checked_add(1) == Some(policy.revision()))
        }) {
            return true;
        }
        self.closed.send_replace(true);
        false
    }
}

struct AdmittedRelay<T> {
    inner: T,
    admission: Arc<AdmissionWatch>,
}

impl<T: RelayTransport + Sync> RelayTransport for AdmittedRelay<T> {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        if !self.admission.open() {
            return Err(TransportError::Offline);
        }
        let mut closed = self.admission.closed.subscribe();
        tokio::select! {
            biased;
            _ = closed.wait_for(|done| *done) => Err(TransportError::Interrupted),
            result = self.inner.send(request) => {
                // In particular, never dispatch a delivery returned after closure.
                if self.admission.open() { result } else { Err(TransportError::Interrupted) }
            }
        }
    }
}

/// A device may add the first provider while the service is already running.
/// Recheck credentials for each plan. An approved plan stays bound to its model.
struct PersonalInspector {
    models: PersonalModels,
    store: Arc<SpaceStore>,
    entry_reviews: bool,
    perimeter: Perimeter,
}

impl VersionInspector for PersonalInspector {
    fn matches_default(&self, name: &str) -> Check<bool> {
        crate::deployment::ModelAccess::default_model(&self.models)
            .map(|current| current.as_deref() == Some(name))
            .map_err(|_| Code("unavailable"))
    }

    async fn inspect(&self, version: ReceivedVersion<'_>) -> Check<Inspection> {
        let (providers, default_model) = self.models.publication_settings();
        let catalog = ProviderCatalog::open(&self.store, Kind::Owner, &providers)
            .await
            .map_err(|_| Code("unavailable"))?;
        // Also read again: a device declares and revokes its servers at any time.
        let servers = McpCatalog::open(&self.store, Kind::Owner)
            .await
            .map_err(|_| Code("unavailable"))?;
        catalog
            .with_default_model(default_model.as_deref())
            .inspector()
            .with_entry_reviews(self.entry_reviews)
            .with_mcp_servers(servers)
            .with_perimeter(self.perimeter)
            .inspect(version)
            .await
    }
}

/// Producer with the services of a personal space.
type PersonalProducer<T, H, C> = Producer<
    AdmittedRelay<T>,
    SpaceInstanceStore,
    H,
    C,
    SpacePublications<PersonalInspector, C>,
    SpaceSchedules<PersonalModels, C>,
    SpaceLaunches<PersonalModels, C>,
    SpaceInventory<C>,
    SpaceControls<PersonalModels, C>,
>;

/// Associated personal space, ready to run. Nothing was sent to the relay yet.
pub struct PersonalSpace<T, H, C> {
    producer: PersonalProducer<T, H, C>,
    admission: Arc<AdmissionWatch>,
    launches: Arc<Launches<PersonalModels, C>>,
    publications: Arc<Publications<PersonalInspector, C>>,
    store: Arc<SpaceStore>,
    sweep_interval: std::time::Duration,
}

impl<T, H, C> PersonalSpace<T, H, C>
where
    T: RelayTransport + Sync,
    H: SealedSuite,
    C: Clock + Clone + Send + Sync + 'static,
{
    /// Check the policy and the association, then recover the keys, the models
    /// and the services. The runs of the previous process are interrupted and the
    /// receipts reconciled only once everything else is accepted. The report must
    /// be shown to the owner.
    ///
    /// The policy must be open for an owner, bound to the same relay and account
    /// as the space. A space on hold is refused.
    ///
    /// `import` receives the private encryption key and must not keep a copy of
    /// it. Its public key must be the one that the association confirmed.
    ///
    /// Call it once per process, after Argentic's
    /// `content_io::file_helper::initialize`. The caller keeps its own reference
    /// to `store`, to close it after [`Self::run`].
    pub async fn reopen(
        store: Arc<SpaceStore>,
        host: HostSettings,
        transport: T,
        clock: C,
        import: impl FnOnce(&[u8; 32]) -> Check<H>,
    ) -> Result<(Self, StartupReport), ReopenError> {
        let policy = PolicyGate::new(store.space())?;
        Self::reopen_under(policy, store, host, transport, clock, import).await
    }

    /// `policy` also admits every departure. Only the tests give another one than
    /// that of the installation, whose files belong to `root`.
    pub(super) async fn reopen_under(
        policy: PolicyGate,
        store: Arc<SpaceStore>,
        host: HostSettings,
        transport: T,
        clock: C,
        import: impl FnOnce(&[u8; 32]) -> Check<H>,
    ) -> Result<(Self, StartupReport), ReopenError> {
        let admitted = admitted_policy(&policy, &store).await?;
        let kind = admitted.kind();
        ensure(kind == Kind::Owner, "capability_unavailable")?;
        let (instance, binding) =
            SpaceInstanceStore::resume(&store, &host.owner.origin, &host.owner.instance_id).await?;
        ensure(
            binding.usage == Usage::Personal
                && binding.space_id == host.owner.space_id.as_str()
                && binding.machine_id == host.owner.machine_id
                && binding.machine_signing_public_key == host.owner.public_key,
            "identity_mismatch",
        )?;
        let (signing_key, suite) = keys::load(&store, Some(&binding), import).await?;

        // The launches follow the changes that a device makes with this setup.
        let setup = PersonalSetup::open_under(
            policy.clone(),
            store.clone(),
            instance.clone(),
            clock.clone(),
        )
        .await?;
        let models = setup.models().clone();
        let entry_reviews = [
            Capability::Decisions,
            Capability::Inventory,
            Capability::Receipts,
        ]
        .iter()
        .all(|capability| host.enabled.contains(capability));
        let inspector = PersonalInspector {
            models: models.clone(),
            store: store.clone(),
            entry_reviews,
            perimeter: Perimeter::of(&host.qualified),
        };
        let inventory = SpaceInventory::new(
            store.clone(),
            instance.clone(),
            clock.clone(),
            host.server_label,
        )?;
        let publications = Publications::open(
            store.clone(),
            inspector,
            clock.clone(),
            host.qualified.clone(),
        )
        .await?;
        let publications = Arc::new(publications);
        let admission = Arc::new(AdmissionWatch {
            gate: policy.clone(),
            admitted,
            closed: watch::channel(false).0,
        });
        let producer = Producer::new(
            AdmittedRelay {
                inner: transport,
                admission: admission.clone(),
            },
            instance.clone(),
            clock.clone(),
            Instance {
                origin: host.owner.origin,
                binding,
                signing_key,
                suite,
                producer_generation: format!("generation-{}", Secret::generate()?.expose()),
                enabled: host.enabled,
            },
        )?
        .with_inventory(inventory)?
        .with_publications(SpacePublications::new(
            publications.clone(),
            instance.clone(),
        ))?
        .with_providers(Arc::new(SpaceProviders::new(
            setup.clone(),
            instance.clone(),
        )))?
        .with_connections(Arc::new(SpaceConnections::new(setup, instance.clone())))?
        .with_agents(host.qualified.clone());

        let (launches, report) = Launches::open_under(
            policy,
            store.clone(),
            models,
            clock,
            host.qualified,
            entry_reviews,
        )
        .await?;
        let producer = producer
            .with_launches(SpaceLaunches::new(launches.clone(), instance.clone()))?
            .with_schedules(SpaceSchedules::new(launches.clone(), instance.clone()))?
            .with_controls(SpaceControls::new(launches.clone(), instance))?;
        Ok((
            Self {
                producer,
                publications,
                store,
                sweep_interval: std::time::Duration::from_secs(300),
                launches,
                admission,
            },
            report,
        ))
    }

    /// Functions that this space announces.
    pub fn capabilities(&self) -> &BTreeSet<Capability> {
        self.producer.capabilities()
    }

    /// Answer the relay and start the scheduled departures until `stop` is true
    /// or its sender disappears. Finish the current delivery and planner pass,
    /// then stop the engine and wait for its workers.
    ///
    /// See [`Producer::run_with_launches`] for the start without the relay. An
    /// initial refusal or failed sync prevents startup. A later withdrawal by the
    /// host stops the loop with `forbidden`, even during a long poll.
    ///
    /// Once Connect confirmed the revocation of the instance, the space is closed
    /// for good, its work is stopped, then the stop is confirmed until Connect
    /// records it. The result is then `instance_revoked`, or `account_deleted` if
    /// Connect also states it. If `stop` comes before,
    /// the next start confirms.
    /// Neither callback proves that the space is ready.
    pub async fn run(
        mut self,
        mut stop: watch::Receiver<bool>,
        mut report: impl FnMut(Check<Step>),
        scheduled: impl FnMut(TickReport),
    ) -> Check {
        if *stop.borrow() || stop.has_changed().is_err() {
            return Ok(());
        }
        ensure(self.admission.open(), "forbidden")?;
        let (shutdown, receiver) = watch::channel(false);
        let running =
            self.producer
                .run_with_launches(&self.launches, receiver, &mut report, scheduled);
        // Open already swept the staging area and the folders of no run. Retry
        // transient errors on the next pass, even when the device has gone
        // offline. Keep polling the planner and admission gate meanwhile.
        let maintenance = async {
            loop {
                tokio::time::sleep(self.sweep_interval).await;
                let _ = self.publications.purge().await;
                let _ = self.launches.purge().await;
            }
        };
        // Dropped before the producer confirms a withdrawal.
        let mut running = Box::pin(running);
        tokio::pin!(maintenance);
        let mut closed = self.admission.closed.subscribe();
        let mut check = tokio::time::interval(std::time::Duration::from_secs(1));
        let result = loop {
            tokio::select! {
                result = &mut running => break result,
                _ = &mut maintenance => unreachable!(),
                _ = stop.wait_for(|done| *done) => {},
                _ = closed.wait_for(|done| *done) => {},
                // Also observe closure during transport backoff and long polls.
                _ = check.tick() => if self.admission.open() { continue; },
            }
            shutdown.send_replace(true);
            break (&mut running).await;
        };
        drop(running);
        // The producer and planner can no longer admit starts. Never turn
        // incomplete cleanup into a successful stop.
        self.launches
            .shutdown()
            .await
            .map_err(|_| Code("unavailable"))?;
        if result == Err(INSTANCE_REVOKED) {
            // Unusable since the closure of the space. A failure to remove the
            // bytes does not delay the confirmation: any later start tries again.
            let _ = self.store.erase_revoked().await;
            let _ = self.publications.discard_all().await;
            let inquiry = self.producer.inquiry();
            let confirmed = inquiry.confirm(&mut stop, |outcome| {
                report(outcome.map(|()| Step::Acknowledged));
            });
            return tokio::select! {
                biased;
                result = confirmed => result,
                // The host closed the space too: this transport stays closed.
                _ = closed.wait_for(|done| *done) => Err(Code("forbidden")),
            };
        }
        ensure(!*self.admission.closed.borrow(), "forbidden")?;
        result
    }
}

/// Apply the rules of a departure without starting one: the database, its hold,
/// the policy and the account that both must name.
pub(super) async fn admitted_policy(
    policy: &PolicyGate,
    store: &SpaceStore,
) -> Result<Policy, AdmissionError> {
    let mut tx = store
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(SpaceError::from)?;
    let admission = policy.admit(&mut tx).await?;
    let snapshot = admission.policy().clone();
    tx.commit().await.map_err(SpaceError::from)?;
    admission.confirm()?;
    Ok(snapshot)
}

#[cfg(test)]
pub(super) mod tests;
