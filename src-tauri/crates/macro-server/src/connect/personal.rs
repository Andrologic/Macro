//! Restart of an associated personal space: the durable identity, the models of
//! the owner and every service of the producer, over one open [`SpaceStore`].
//!
//! **No command calls this module yet.** The host supplies the transport and the
//! import of the [`SealedSuite`]. No encryption is chosen here.
//!
//! What this module does not do:
//! - renew the rights of the space. [`Producer::run`] renews the mandates, but no
//!   answer of Connect dates the rights again. The departures therefore stop with
//!   `rights_expired` 24 hours after the association, whatever the mandates say;
//! - interrupt the runs of the engine when it stops. They go on until they end or
//!   until the process does. The next start then marks them as interrupted;
//! - follow a change of the models or of their connections. The catalogue of the
//!   publications is read once, so such a change needs another start;
//! - stop the loop when the host closes the admission. Departures and schedules
//!   read the policy each time, but the host must stop the process.
use super::{
    controls::SpaceControls,
    ensure,
    identity::Usage,
    inventory::SpaceInventory,
    keys,
    launches::SpaceLaunches,
    operation::Capability,
    producer::{Clock, Instance, Producer, Step},
    publications::SpacePublications,
    schedules::SpaceSchedules,
    sealed::SealedSuite,
    session::{RelayOrigin, Secret},
    store::SpaceInstanceStore,
    transport::RelayTransport,
    Check, Code,
};
use crate::{
    connections::{
        access::PersonalModels,
        providers::{ProviderCatalog, ProviderError},
    },
    deployment::{HostInspector, Launches, ModelAccess, Publications, Qualified},
    error::SpaceError,
    host::Kind,
    policy::{AdmissionError, PolicyGate},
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
    /// Relay configured on this server.
    pub origin: RelayOrigin,
    /// Instance that the host bound to the space.
    pub instance_id: String,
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

impl From<Code> for ReopenError {
    fn from(code: Code) -> Self {
        Self::Refused(code)
    }
}

/// Producer with the services of a personal space.
type PersonalProducer<T, H, C> = Producer<
    T,
    SpaceInstanceStore,
    H,
    C,
    SpacePublications<HostInspector, C>,
    SpaceSchedules<PersonalModels, C>,
    SpaceLaunches<PersonalModels, C>,
    SpaceInventory<C>,
    SpaceControls<PersonalModels, C>,
>;

/// Associated personal space, ready to run. Nothing was sent to the relay yet.
pub struct PersonalSpace<T, H, C> {
    producer: PersonalProducer<T, H, C>,
    launches: Arc<Launches<PersonalModels, C>>,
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
        let kind = admitted_kind(&policy, &store).await?;
        ensure(kind == Kind::Owner, "capability_unavailable")?;
        let (instance, binding) =
            SpaceInstanceStore::resume(&store, &host.origin, &host.instance_id).await?;
        ensure(binding.usage == Usage::Personal, "identity_mismatch")?;
        let (signing_key, suite) = keys::load(&store, Some(&binding), import).await?;

        let (models, settings) = PersonalModels::restore(store.clone(), kind).await?;
        let inspector = ProviderCatalog::open(&store, kind, &models.declarations()?)
            .await?
            .with_default_model(settings.default_model())
            .inspector();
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
        let producer = Producer::new(
            transport,
            instance.clone(),
            clock.clone(),
            Instance {
                origin: host.origin,
                binding,
                signing_key,
                suite,
                producer_generation: format!("generation-{}", Secret::generate()?.expose()),
                enabled: host.enabled,
            },
        )?
        .with_inventory(inventory)?
        .with_publications(SpacePublications::new(
            Arc::new(publications),
            instance.clone(),
        ))?;

        let (launches, report) =
            Launches::open_under(policy, store, models, clock, host.qualified).await?;
        let producer = producer
            .with_launches(SpaceLaunches::new(launches.clone(), instance.clone()))?
            .with_schedules(SpaceSchedules::new(launches.clone(), instance.clone()))?
            .with_controls(SpaceControls::new(launches.clone(), instance))?;
        Ok((Self { producer, launches }, report))
    }

    /// Functions that this space announces.
    pub fn capabilities(&self) -> &BTreeSet<Capability> {
        self.producer.capabilities()
    }

    /// Answer the relay and start the scheduled departures until `stop` is true
    /// or its sender disappears. A delivery or a pass already started ends first.
    ///
    /// See [`Producer::run_with_launches`] for the start without the relay. An
    /// error means that the relay refused, or that its revocations could not be
    /// read: no departure was started. `report` and `scheduled` receive every
    /// outcome, and neither of them proves that the space is ready.
    pub async fn run(
        mut self,
        stop: watch::Receiver<bool>,
        report: impl FnMut(Check<Step>),
        scheduled: impl FnMut(TickReport),
    ) -> Check {
        self.producer
            .run_with_launches(&self.launches, stop, report, scheduled)
            .await
    }
}

/// Apply the rules of a departure without starting one: the database, its hold,
/// the policy and the account that both must name.
async fn admitted_kind(policy: &PolicyGate, store: &SpaceStore) -> Result<Kind, AdmissionError> {
    let mut tx = store
        .pool()
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(SpaceError::from)?;
    let admission = policy.admit(&mut tx).await?;
    let kind = admission.policy().kind();
    tx.commit().await.map_err(SpaceError::from)?;
    admission.confirm()?;
    Ok(kind)
}

#[cfg(test)]
mod tests;
