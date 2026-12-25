//! Producer of one instance: polls the relay, answers sealed requests and reads
//! revocations. It does not depend on Desktop, on an async runtime or on a
//! window.
//!
//! It serves only the operations it implements **and** the host enables. The
//! default is none, and nothing in Macro Server enables any today. Publications,
//! schedules, launches, the inventory, stops and answers also need a service, given
//! with [`Producer::with_publications`], [`Producer::with_schedules`],
//! [`Producer::with_launches`], [`Producer::with_inventory`],
//! [`Producer::with_controls`], [`Producer::with_connections`] and [`Producer::with_providers`].
use super::{
    association::{Associated, PendingOffer},
    canonical::{date, decode_key, integer, items, millis, text, timestamp, typed, untyped},
    control::is_control,
    ensure,
    identity::{Binding, Usage},
    mandate::{admit_validation, Mandate, SpaceRights, SpaceRightsContext, SpaceRightsProof},
    message::Message,
    operation::{Capability, Operation},
    receipt::{inspect_retry, Attempt, Receipt},
    rights::{authorize, Actor, Device, Rights, RightsState, Scope},
    sealed::{open_request, seal_answer, Peers, SealedSuite},
    session::{
        verify, Challenge, OfferSubject, RelayOrigin, ServiceSession, SessionGrant, SessionSubject,
        SigningKey, Statement,
    },
    transport::{
        decode, negotiate, Access, Authorization, Delivery, DeliveryAnswer, RelayReply,
        RelayRequest, RelayTransport, Route,
    },
    Check, Code, CAPABILITIES_MS, CONTRACT,
};
use crate::deployment::{AgentCapability, Qualified};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

/// Functions whose effects exist in this module. Every other one needs an injected
/// service.
const IMPLEMENTED: [Capability; 3] = [
    Capability::Rights,
    Capability::Receipts,
    Capability::Mandates,
];
/// Pages of revocations read in one call.
const SYNC_PAGES: usize = 64;

/// Milliseconds since the Unix epoch.
pub trait Clock {
    fn now(&self) -> i64;
}

/// Register the public part of an offer. The host signs the typed challenge
/// separately so its private key never enters the space. The host must check
/// the configured origin and its own machine and space identifiers.
pub async fn register_offer(
    transport: &(impl RelayTransport + Sync),
    origin: &RelayOrigin,
    clock: &impl Clock,
    pending: &PendingOffer,
    space: &SigningKey,
    sign_machine: impl AsyncFnOnce(&OfferSubject, &Challenge) -> Check<String>,
) -> Check<OfferSession> {
    register_for(transport, origin, clock, pending, space, None, sign_machine).await
}

pub(super) async fn register_for(
    transport: &(impl RelayTransport + Sync),
    origin: &RelayOrigin,
    clock: &impl Clock,
    pending: &PendingOffer,
    space: &SigningKey,
    previous: Option<&str>,
    sign_machine: impl AsyncFnOnce(&OfferSubject, &Challenge) -> Check<String>,
) -> Check<OfferSession> {
    let offer = pending.public_offer();
    let subject = pending.subject();
    ensure(
        offer["space"]["signing_public_key"] == space.public_key(),
        "identity_mismatch",
    )?;
    // Check the complete public schema before sending any offer fields.
    Message::new(json!({
        "contract": CONTRACT, "type": "response", "operation": "association.read",
        "request_id": "request-offer", "account_id": "account-offer",
        "result": {"offer": offer, "offer_sha256": subject.offer_sha256}
    }))?;
    let live = || {
        let now = clock.now();
        ensure(
            date(&offer["issued_at"])? <= now && now < date(&offer["expires_at"])?,
            "association_expired",
        )
    };
    live()?;
    let link = Link {
        transport,
        origin,
        session_refused: &AtomicBool::new(false),
    };
    negotiate(&link.send(Route::Support, None, &[]).await?)?;
    let challenge: Challenge = link
        .exchange(Route::OfferChallenge, None, &json!({"contract": CONTRACT}))
        .await?;
    live()?;
    challenge.check(clock.now())?;
    let machine_signature = sign_machine(&subject, &challenge).await?;
    let (statement, route) = match previous {
        Some(instance) => (
            Statement::ReplacementOffer(subject.clone(), instance.into()),
            Route::ReplacementOffer { instance },
        ),
        None => (
            Statement::MachineOffer(subject.clone()),
            Route::OfferRegister,
        ),
    };
    verify(
        text(&offer["machine"]["signing_public_key"]),
        &statement.bytes(origin, &challenge)?,
        &machine_signature,
    )?;
    let space_signature = space.sign(
        &Statement::SpaceOffer(subject.clone()),
        origin,
        &challenge,
        clock.now(),
    )?;
    live()?;
    let mut reply: Value = link
        .exchange(
            route,
            None,
            &json!({
                "contract": CONTRACT, "challenge_id": challenge.challenge_id,
                "offer": offer, "offer_sha256": subject.offer_sha256,
                "machine_signature": machine_signature, "space_signature": space_signature
            }),
        )
        .await?;
    let token = super::session::Secret::parse(text(&reply["offer_token"]))?;
    reply
        .as_object_mut()
        .ok_or(Code("validation_failed"))?
        .remove("offer_token");
    ensure(
        reply
            == json!({
                "contract": CONTRACT, "association_id": subject.association_id,
                "offer_sha256": subject.offer_sha256
            }),
        "exchange_correlation",
    )?;
    live()?;
    Ok(OfferSession {
        origin: origin.clone(),
        subject,
        token,
    })
}

/// Temporary credential of a single signed offer. It grants no instance rights.
#[derive(Debug)]
pub struct OfferSession {
    origin: RelayOrigin,
    subject: OfferSubject,
    token: super::session::Secret,
}

impl OfferSession {
    /// One bounded poll. A repeated delivery after a lost response must
    /// contain the same confirmation, checked by PendingOffer.
    pub async fn poll(
        &self,
        transport: &(impl RelayTransport + Sync),
        pending: &mut PendingOffer,
        clock: &impl Clock,
    ) -> Check<Option<Associated>> {
        ensure(self.subject == pending.subject(), "identity_mismatch")?;
        let association = self.subject.association_id.as_str();
        let send = async |route: Route<'_>, body: Value| {
            let bytes = bytes(&body)?;
            transport
                .send(RelayRequest {
                    origin: &self.origin,
                    route,
                    session: Some(super::transport::Credential::Offer(&self.token)),
                    body: &bytes,
                })
                .await
                .map_err(|_| Code("unavailable"))
        };
        let reply = send(
            Route::OfferPoll { association },
            json!({"contract":CONTRACT}),
        )
        .await?;
        if reply.status == 204 {
            return Ok(None);
        }
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Confirmation {
            contract: String,
            delivery_id: String,
            message: Value,
        }
        let delivery: Confirmation = decode(&reply)?;
        ensure(
            delivery.contract == CONTRACT && super::session::is_opaque_id(&delivery.delivery_id),
            "validation_failed",
        )?;
        let request = Message::new(delivery.message)?;
        let decision = pending.confirm(&request, clock.now());
        let reply = send(Route::OfferDecision { association }, json!({
            "contract": CONTRACT, "delivery_id": delivery.delivery_id, "accepted": decision.is_ok()
        })).await?;
        decision?;
        let response = Message::new(decode(&reply)?)?;
        pending.complete(&response, clock.now()).map(Some)
    }
}

/// Service-session handshake, independent of message encryption.
pub(super) async fn open_session(
    transport: &(impl RelayTransport + Sync),
    origin: &RelayOrigin,
    clock: &impl Clock,
    binding: &Binding,
    key: &SigningKey,
    generation: &str,
) -> Check<ServiceSession> {
    let link = Link {
        transport,
        origin,
        session_refused: &AtomicBool::new(false),
    };
    let extensions = super::transport::extensions(&link.send(Route::Support, None, &[]).await?)?;
    let instance = binding.instance_id.as_str();
    let body = json!({ "contract": CONTRACT });
    let challenge: Challenge = link
        .exchange(Route::SessionChallenge { instance }, None, &body)
        .await?;
    let subject = SessionSubject {
        account_id: binding.account_id.clone(),
        instance_id: binding.instance_id.clone(),
        space_id: binding.space_id.clone(),
        producer_generation: generation.to_owned(),
    };
    let started = clock.now();
    let signature = key.sign(
        &Statement::Session(subject.clone()),
        origin,
        &challenge,
        started,
    )?;
    let body = json!({
        "contract": CONTRACT,
        "challenge_id": challenge.challenge_id,
        "subject": subject,
        "signature": signature,
    });
    let grant: SessionGrant = link
        .exchange(Route::SessionOpen { instance }, None, &body)
        .await?;
    let mut session = ServiceSession::admit(&grant, &subject, started, clock.now())?;
    session.extensions = extensions;
    Ok(session)
}

/// Durable state of a device on this instance.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceRecord {
    pub rights: Rights,
    /// `None` once the device is revoked.
    pub encryption_key: Option<String>,
}

/// Change of rights to commit with its receipt.
#[derive(Debug, Clone, PartialEq)]
pub struct RightsCommit {
    pub actor: Device,
    /// Generation of the actor's rights when the request was authorized.
    pub actor_generation: i64,
    /// Generation of the target, 0 when it has no record.
    pub expected_generation: i64,
    pub target: DeviceRecord,
    pub receipt: Receipt,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Committed {
    Applied,
    /// Another attempt stored a receipt first. Nothing was written.
    Existing(Box<Receipt>),
    /// The rights of the actor or of the target changed. Nothing was written.
    Stale,
}

/// The state is unavailable. After a commit, its outcome is unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreError;

/// One entry of the revocation sequence.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Revocation {
    pub sequence: i64,
    pub operation_id: String,
    pub mandate_id: String,
    pub mandate_revision: i64,
    pub deployment_id: String,
    pub revoked_at: String,
}

/// Evidence checked against the same space again under the write lock.
pub struct SpaceProof<'a> {
    pub previous: &'a SpaceRights,
    pub request: &'a Message,
    pub response: &'a Message,
    pub context: SpaceRightsContext<'a>,
}

/// Durable state of the instance, implemented over the space database (C3).
/// Every `commit` or `apply` is a single transaction.
pub trait InstanceStore {
    fn device(
        &self,
        device: &Device,
    ) -> impl Future<Output = Result<Option<DeviceRecord>, StoreError>> + Send;

    fn receipt(
        &self,
        operation_id: &str,
    ) -> impl Future<Output = Result<Option<Receipt>, StoreError>> + Send;

    /// Compare the receipt and both generations again, then write the rights,
    /// the receipt and the pending publication together.
    fn commit_rights(
        &self,
        commit: RightsCommit,
    ) -> impl Future<Output = Result<Committed, StoreError>> + Send;

    /// Rights that Connect has not confirmed yet.
    fn unpublished_rights(&self) -> impl Future<Output = Result<Vec<Rights>, StoreError>> + Send;

    /// Forget a pending publication, unless a later generation replaced it.
    fn rights_published(
        &self,
        rights: &Rights,
    ) -> impl Future<Output = Result<(), StoreError>> + Send;

    /// Current agreement of the active deployment revision and the space clock floor.
    fn mandate(
        &self,
        deployment: &str,
    ) -> impl Future<Output = Result<Option<(Mandate, i64)>, StoreError>> + Send;

    /// Agreements in force of every deployment, expired ones included. Neither a
    /// revoked mandate nor one that an active revision no longer uses is listed.
    fn active_mandates(&self) -> impl Future<Output = Result<Vec<Mandate>, StoreError>> + Send;

    /// Latest time that the space ever recorded.
    fn clock_floor(&self) -> impl Future<Output = Result<i64, StoreError>> + Send;

    /// Last revocation applied, 0 at first.
    fn revocation_sequence(&self) -> impl Future<Output = Result<i64, StoreError>> + Send;

    /// Revoke the mandates and advance the sequence from `after`, together.
    /// Fail without writing when the stored sequence is not `after`.
    fn apply_revocations(
        &self,
        after: i64,
        revocations: Vec<Revocation>,
    ) -> impl Future<Output = Result<(), StoreError>> + Send;

    /// Read the durable revocation history, including previous connections.
    fn mandate_revoked(&self, id: &str) -> impl Future<Output = Result<bool, StoreError>> + Send;

    /// Unsupported stores must never silently discard a required proof.
    fn space_rights(&self) -> impl Future<Output = Result<SpaceRights, StoreError>> + Send {
        async { Err(StoreError) }
    }

    /// Date the space alone, without touching any mandate.
    fn renew_space(
        &self,
        _previous: &SpaceRights,
        _proof: &SpaceRightsProof,
        _context: SpaceRightsContext<'_>,
    ) -> impl Future<Output = Result<(), StoreError>> + Send {
        async { Err(StoreError) }
    }

    fn renew_with_rights(
        &self,
        _previous: &Mandate,
        _renewed: &Mandate,
        _proof: SpaceProof<'_>,
    ) -> impl Future<Output = Result<(), StoreError>> + Send {
        async { Err(StoreError) }
    }

    /// Close the space for good after Connect confirmed the revocation of its
    /// instance: no departure, mandate or connection survives, even a restart. A
    /// store that cannot do it must fail, so that nothing confirms the stop.
    fn withdraw(&self) -> impl Future<Output = Result<(), StoreError>> + Send {
        async { Err(StoreError) }
    }

    /// Replace `previous` with `renewed`. Fail without writing when the stored
    /// mandate or the revocation sequence changed.
    fn renew_mandate(
        &self,
        previous: &Mandate,
        renewed: &Mandate,
    ) -> impl Future<Output = Result<(), StoreError>> + Send;
}

impl From<StoreError> for Code {
    fn from(_: StoreError) -> Self {
        Self("unavailable")
    }
}

/// Last check of the relay for one delivery. The producer builds one for each
/// delivery, so an authorization never serves another request.
pub trait DeliveryAuthority: Send + Sync {
    /// Ask the relay to check the session and the rights once more, just before
    /// an effect. Return the time before which the effect must be committed.
    fn authorize(&self) -> impl Future<Output = Check<i64>> + Send;
}

/// Effects of the publication operations, supplied by the host.
pub trait PublicationService {
    /// Whether the service writes in the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened request. Every effect asks `authority` first, then
    /// reads the instance, the rights and the revocations again.
    fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> impl Future<Output = Check<Message>> + Send;
}

/// Default of a producer: no publication is served, whatever the host enables.
#[derive(Debug, Clone, Copy)]
pub struct NoPublications;

impl PublicationService for NoPublications {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        false
    }

    async fn handle(
        &self,
        _: &Message,
        _: Scope<'_>,
        _: &impl DeliveryAuthority,
    ) -> Check<Message> {
        Err(Code("capability_unavailable"))
    }
}

/// Effects of `schedule.create`, `schedule.clear`, `deployment.suspend` and
/// `deployment.resume`, supplied by the host of a personal space.
pub trait ScheduleService {
    /// Whether the service writes in the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened request. A new effect asks `authority` first, then
    /// reads the instance and the rights again in the transaction that writes it.
    fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> impl Future<Output = Check<Message>> + Send;
}

/// Default of a producer: no departure is changed, whatever the host enables.
#[derive(Debug, Clone, Copy)]
pub struct NoSchedules;

impl ScheduleService for NoSchedules {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        false
    }

    async fn handle(
        &self,
        _: &Message,
        _: Scope<'_>,
        _: &impl DeliveryAuthority,
    ) -> Check<Message> {
        Err(Code("capability_unavailable"))
    }
}

/// Effects of `run.launch`, supplied by the host of a personal space.
pub trait LaunchService {
    /// Whether the service starts work in the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened `run.launch`, or the `operation.read` of its receipt. A
    /// new launch asks `authority` once its version is ready, then reads the
    /// instance and the rights again in the transaction that records the run.
    fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> impl Future<Output = Check<Message>> + Send;
}

/// Default of a producer: nothing is launched, whatever the host enables.
#[derive(Debug, Clone, Copy)]
pub struct NoLaunches;

impl LaunchService for NoLaunches {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        false
    }

    async fn handle(
        &self,
        _: &Message,
        _: Scope<'_>,
        _: &impl DeliveryAuthority,
    ) -> Check<Message> {
        Err(Code("capability_unavailable"))
    }
}

/// Answer to `inventory.read` and `run.read`, supplied by the host of a personal space.
pub trait InventoryService {
    /// Whether the service reads the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened request. It has no effect to authorize, so the relay is
    /// not asked. The instance and the rights are read again in the transaction
    /// that reads the inventory.
    fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
    ) -> impl Future<Output = Check<Message>> + Send;
}

/// Default of a producer: no inventory is given, whatever the host enables.
#[derive(Debug, Clone, Copy)]
pub struct NoInventory;

impl InventoryService for NoInventory {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        false
    }

    async fn handle(&self, _: &Message, _: Scope<'_>) -> Check<Message> {
        Err(Code("capability_unavailable"))
    }
}

/// Effects of `run.stop`, `question.answer` and `approval.resolve`, supplied by the
/// host of a personal space.
pub trait ControlService {
    /// Whether the service acts on the runs of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened request, or the `operation.read` of its receipt. A new
    /// operation asks `authority`, then reads the instance, the rights and the
    /// journal of the engine again in the transaction that records it. An answer
    /// reaches the engine at most once, whatever is repeated or restarted.
    fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> impl Future<Output = Check<Message>> + Send;
}

/// Default of a producer: no run is stopped and no request answered, whatever the
/// host enables.
#[derive(Debug, Clone, Copy)]
pub struct NoControls;

impl ControlService for NoControls {
    fn serves(&self, _: &RelayOrigin, _: &Binding) -> bool {
        false
    }

    async fn handle(
        &self,
        _: &Message,
        _: Scope<'_>,
        _: &impl DeliveryAuthority,
    ) -> Check<Message> {
        Err(Code("capability_unavailable"))
    }
}

/// Answer of a [`ConnectionService`].
pub type ConnectionAnswer<'a> = Pin<Box<dyn Future<Output = Check<Message>> + Send + 'a>>;

/// Operations on the remote MCP connections, supplied by the host of a personal
/// space.
pub trait ConnectionService: Send + Sync {
    /// Whether the service writes in the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened and authorized request of `actor`. A change reads the
    /// policy, the association and the rights again in each of its transactions,
    /// and starts none from `execute_before` on.
    ///
    /// The request may hold a clear secret: never log it, and never put it or its
    /// digest in an answer, a receipt or an error.
    fn handle<'a>(
        &'a self,
        request: &'a Message,
        actor: &'a Device,
        execute_before: Option<i64>,
    ) -> ConnectionAnswer<'a>;
}

/// Answer of a [`ProviderService`].
pub type ProviderAnswer<'a> = Pin<Box<dyn Future<Output = Check<Message>> + Send + 'a>>;

/// Operations on the personal providers, supplied by the host of a personal space.
pub trait ProviderService: Send + Sync {
    /// Whether the service writes in the space of this exact association.
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool;

    /// Answer one opened and authorized request of `actor`. A change reads the
    /// policy, the association and the rights again in each of its transactions,
    /// and starts none from `execute_before` on. `None` when no relay is asked.
    ///
    /// The request may hold a clear key: never log it, and never put it or its
    /// digest in an answer, a receipt or an error.
    fn handle<'a>(
        &'a self,
        request: &'a Message,
        actor: &'a Device,
        execute_before: Option<i64>,
    ) -> ProviderAnswer<'a>;
}

/// Outcome of one poll.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Idle,
    /// A sealed answer was sent. It may be a refusal.
    Answered,
    /// The delivery was refused without opening or trusting its content.
    Refused(Code),
    /// A mandate keeps its current expiry. The resident loop goes on and tries
    /// again later. A single [`Producer::step`] never gives this outcome.
    NotRenewed(Code),
    /// Connect confirmed the revocation of this instance, and the space is closed
    /// for good. The resident loop ends after it.
    Withdrawn,
    /// Connect recorded that the withdrawn space stopped its work.
    Acknowledged,
}

/// Verified identity and keys of the instance.
pub struct Instance<H> {
    pub origin: RelayOrigin,
    pub binding: Binding,
    pub signing_key: SigningKey,
    pub suite: H,
    /// New at each start of the process.
    pub producer_generation: String,
    /// Functions qualified by the host. Empty until a real qualification.
    pub enabled: BTreeSet<Capability>,
}

pub struct Producer<
    T,
    S,
    H,
    C,
    P = NoPublications,
    G = NoSchedules,
    L = NoLaunches,
    I = NoInventory,
    D = NoControls,
> {
    transport: T,
    store: S,
    publications: P,
    schedules: G,
    launches: L,
    inventory: I,
    controls: D,
    /// `None` serves no provider, whatever the host enables.
    providers: Option<Arc<dyn ProviderService>>,
    /// `None` serves no connection, whatever the host enables.
    connections: Option<Arc<dyn ConnectionService>>,
    clock: C,
    instance: Instance<H>,
    capabilities: BTreeSet<Capability>,
    /// What the agents may use. Nothing by default.
    agents: Qualified,
    session: Option<ServiceSession>,
    session_synced: bool,
    /// The relay answered 401 to the current session, even if the step went on.
    session_refused: AtomicBool,
}

impl<T, S, H, C> Producer<T, S, H, C>
where
    T: RelayTransport + Sync,
    S: InstanceStore,
    H: SealedSuite,
    C: Clock,
{
    /// Refuse keys that differ from those the association confirmed.
    pub fn new(transport: T, store: S, clock: C, instance: Instance<H>) -> Check<Self> {
        let binding = &instance.binding;
        binding.check()?;
        ensure(
            instance.signing_key.public_key() == binding.instance_signing_public_key
                && instance.suite.public_key() == binding.instance_encryption_public_key,
            "identity_mismatch",
        )?;
        let capabilities = IMPLEMENTED
            .into_iter()
            .filter(|capability| instance.enabled.contains(capability))
            .collect();
        Ok(Self {
            transport,
            store,
            publications: NoPublications,
            schedules: NoSchedules,
            launches: NoLaunches,
            inventory: NoInventory,
            controls: NoControls,
            providers: None,
            connections: None,
            clock,
            instance,
            capabilities,
            agents: Qualified::new(),
            session: None,
            session_synced: false,
            session_refused: AtomicBool::new(false),
        })
    }
}

impl<T, S, H, C, G, L, I, D> Producer<T, S, H, C, NoPublications, G, L, I, D> {
    /// Serve publications with this service. It is announced only if the host
    /// enabled the function too. A service of another association is refused.
    pub fn with_publications<P: PublicationService>(
        self,
        publications: P,
    ) -> Check<Producer<T, S, H, C, P, G, L, I, D>> {
        let instance = &self.instance;
        ensure(
            publications.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        let mut capabilities = self.capabilities;
        if instance.enabled.contains(&Capability::Publication) {
            capabilities.insert(Capability::Publication);
        }
        Ok(Producer {
            transport: self.transport,
            store: self.store,
            publications,
            schedules: self.schedules,
            launches: self.launches,
            inventory: self.inventory,
            controls: self.controls,
            providers: self.providers,
            connections: self.connections,
            clock: self.clock,
            instance: self.instance,
            capabilities,
            agents: self.agents,
            session: self.session,
            session_synced: self.session_synced,
            session_refused: self.session_refused,
        })
    }
}

impl<T, S, H, C, P, L, I, D> Producer<T, S, H, C, P, NoSchedules, L, I, D> {
    /// Change schedules and suspensions with this service. Each function is
    /// announced only if the host enabled it too, and never by a guest space: the
    /// contract refuses that announcement. A service of another association is
    /// refused.
    pub fn with_schedules<G: ScheduleService>(
        self,
        schedules: G,
    ) -> Check<Producer<T, S, H, C, P, G, L, I, D>> {
        let instance = &self.instance;
        ensure(
            schedules.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        let mut capabilities = self.capabilities;
        if instance.binding.usage == Usage::Personal {
            capabilities.extend(
                [Capability::Schedules, Capability::Lifecycle]
                    .into_iter()
                    .filter(|capability| instance.enabled.contains(capability)),
            );
        }
        Ok(Producer {
            transport: self.transport,
            store: self.store,
            publications: self.publications,
            schedules,
            launches: self.launches,
            inventory: self.inventory,
            controls: self.controls,
            providers: self.providers,
            connections: self.connections,
            clock: self.clock,
            instance: self.instance,
            capabilities,
            agents: self.agents,
            session: self.session,
            session_synced: self.session_synced,
            session_refused: self.session_refused,
        })
    }
}

impl<T, S, H, C, P, G, I, D> Producer<T, S, H, C, P, G, NoLaunches, I, D> {
    /// Start runs with this service. It is announced only if the host enabled the
    /// function too, and never by a guest space. A service of another association
    /// is refused.
    pub fn with_launches<L: LaunchService>(
        self,
        launches: L,
    ) -> Check<Producer<T, S, H, C, P, G, L, I, D>> {
        let instance = &self.instance;
        ensure(
            launches.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        let mut capabilities = self.capabilities;
        if instance.enabled.contains(&Capability::Launch)
            && instance.binding.usage == Usage::Personal
        {
            capabilities.insert(Capability::Launch);
        }
        Ok(Producer {
            transport: self.transport,
            store: self.store,
            publications: self.publications,
            schedules: self.schedules,
            launches,
            inventory: self.inventory,
            controls: self.controls,
            providers: self.providers,
            connections: self.connections,
            clock: self.clock,
            instance: self.instance,
            capabilities,
            agents: self.agents,
            session: self.session,
            session_synced: self.session_synced,
            session_refused: self.session_refused,
        })
    }
}

impl<T, S, H, C, P, G, L, D> Producer<T, S, H, C, P, G, L, NoInventory, D> {
    /// Give the inventory and the detail of the runs with this service. Each function
    /// is announced only if the host enabled it too, and never by a guest space. A
    /// service of another association is refused.
    pub fn with_inventory<I: InventoryService>(
        self,
        inventory: I,
    ) -> Check<Producer<T, S, H, C, P, G, L, I, D>> {
        let instance = &self.instance;
        ensure(
            inventory.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        let mut capabilities = self.capabilities;
        if instance.binding.usage == Usage::Personal {
            capabilities.extend(
                [Capability::Inventory, Capability::Details]
                    .into_iter()
                    .filter(|capability| instance.enabled.contains(capability)),
            );
        }
        Ok(Producer {
            transport: self.transport,
            store: self.store,
            publications: self.publications,
            schedules: self.schedules,
            launches: self.launches,
            inventory,
            controls: self.controls,
            providers: self.providers,
            connections: self.connections,
            clock: self.clock,
            instance: self.instance,
            capabilities,
            agents: self.agents,
            session: self.session,
            session_synced: self.session_synced,
            session_refused: self.session_refused,
        })
    }
}

impl<T, S, H, C, P, G, L, I> Producer<T, S, H, C, P, G, L, I, NoControls> {
    /// Stop runs and answer their requests with this service. Each function is
    /// announced only if the host enabled it too, and never by a guest space. A
    /// service of another association is refused.
    pub fn with_controls<D: ControlService>(
        self,
        controls: D,
    ) -> Check<Producer<T, S, H, C, P, G, L, I, D>> {
        let instance = &self.instance;
        ensure(
            controls.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        let mut capabilities = self.capabilities;
        if instance.binding.usage == Usage::Personal {
            let controls = [Capability::Stop, Capability::Decisions];
            capabilities.extend(
                controls
                    .into_iter()
                    .filter(|capability| instance.enabled.contains(capability)),
            );
        }
        Ok(Producer {
            transport: self.transport,
            store: self.store,
            publications: self.publications,
            schedules: self.schedules,
            launches: self.launches,
            inventory: self.inventory,
            controls,
            providers: self.providers,
            connections: self.connections,
            clock: self.clock,
            instance: self.instance,
            capabilities,
            agents: self.agents,
            session: self.session,
            session_synced: self.session_synced,
            session_refused: self.session_refused,
        })
    }
}

impl<T, S, H, C, P, G, L, I, D> Producer<T, S, H, C, P, G, L, I, D> {
    /// Announce what the host qualified for the agents. Give the same value to the
    /// publications and to the launches. A guest space announces none of it.
    pub fn with_agents(mut self, qualified: Qualified) -> Self {
        if self.instance.binding.usage == Usage::Personal {
            self.agents = qualified;
        }
        self
    }

    /// Manage the remote MCP connections with this service. It is announced only if
    /// the host enabled the function too, and never by a guest space. A service of
    /// another association is refused.
    pub fn with_connections(mut self, connections: Arc<dyn ConnectionService>) -> Check<Self> {
        let instance = &self.instance;
        ensure(
            connections.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        if instance.enabled.contains(&Capability::Connections)
            && instance.binding.usage == Usage::Personal
        {
            self.capabilities.insert(Capability::Connections);
        }
        self.connections = Some(connections);
        Ok(self)
    }

    /// Configure the personal providers with this service. It is announced only if
    /// the host enabled the function too, and never by a guest space. A service of
    /// another association is refused.
    pub fn with_providers(mut self, providers: Arc<dyn ProviderService>) -> Check<Self> {
        let instance = &self.instance;
        ensure(
            providers.serves(&instance.origin, &instance.binding),
            "identity_mismatch",
        )?;
        if instance.enabled.contains(&Capability::Providers)
            && instance.binding.usage == Usage::Personal
        {
            self.capabilities.insert(Capability::Providers);
        }
        self.providers = Some(providers);
        Ok(self)
    }
}

impl<T, S, H, C, P, G, L, I, D> Producer<T, S, H, C, P, G, L, I, D>
where
    T: RelayTransport + Sync,
    S: InstanceStore,
    H: SealedSuite,
    C: Clock,
    P: PublicationService,
    G: ScheduleService,
    L: LaunchService,
    I: InventoryService,
    D: ControlService,
{
    /// Functions announced and accepted by this producer.
    pub fn capabilities(&self) -> &BTreeSet<Capability> {
        &self.capabilities
    }

    /// Check the contract, then prove the key of the instance. An unsupported
    /// relay receives no proof.
    pub async fn connect(&mut self) -> Check {
        self.session = None;
        let session = open_session(
            &self.transport,
            &self.instance.origin,
            &self.clock,
            &self.instance.binding,
            &self.instance.signing_key,
            &self.instance.producer_generation,
        )
        .await?;
        self.session = Some(session);
        self.session_synced = false;
        *self.session_refused.get_mut() = false;
        Ok(())
    }

    /// Handle at most one delivery. The caller paces the calls and backs off
    /// after an error.
    pub async fn step(&mut self) -> Check<Step> {
        self.ensure_session().await?;
        let result = self.poll().await;
        self.forget_refused_session(&result);
        result
    }

    async fn poll(&self) -> Check<Step> {
        let instance = self.instance.binding.instance_id.as_str();
        let body = bytes(&json!({ "contract": CONTRACT }))?;
        let reply = self
            .send(Route::Poll { instance }, self.session.as_ref(), &body)
            .await?;
        if reply.status == 204 {
            return Ok(Step::Idle);
        }
        let delivery: Delivery = decode(&reply)?;
        ensure(delivery.contract == CONTRACT, "unsupported_version")?;
        let answered = self.answer(&delivery).await;
        let (step, body) = match &answered {
            Ok(envelope) => (
                Step::Answered,
                untyped(&DeliveryAnswer::Answered {
                    contract: CONTRACT,
                    message: envelope.value(),
                })?,
            ),
            Err(code) => (
                Step::Refused(*code),
                untyped(&DeliveryAnswer::Refused {
                    contract: CONTRACT,
                    code: code.wire(),
                })?,
            ),
        };
        let route = Route::Result {
            instance,
            delivery: &delivery.delivery_id,
        };
        let reply = self
            .send(route, self.session.as_ref(), &bytes(&body)?)
            .await?;
        if reply.status != 204 {
            decode::<Value>(&reply)?;
        }
        Ok(step)
    }

    /// Open, authorize and execute one request, then seal its answer. An error
    /// means that nothing could be sealed for a confirmed device.
    async fn answer(&self, delivery: &Delivery) -> Check<Message> {
        let envelope = Message::new(delivery.message.clone())?;
        let device = &delivery.actor;
        // An unknown device and a revoked one look the same.
        let record = self.store.device(device).await?.ok_or(Code("forbidden"))?;
        let key = record.encryption_key.as_deref().ok_or(Code("forbidden"))?;
        let peers = |now| Peers {
            device,
            binding: &self.instance.binding,
            device_key: key,
            now,
        };
        let request = open_request(&self.instance.suite, &envelope, peers(self.clock.now()))?;
        let answer = match self.execute(&request, delivery, &record.rights).await {
            Ok(answer) => answer,
            Err(code) => Message::refusal(&request, code)?,
        };
        seal_answer(&self.instance.suite, &answer, peers(self.clock.now()))
    }

    async fn execute(
        &self,
        request: &Message,
        delivery: &Delivery,
        rights: &Rights,
    ) -> Check<Message> {
        let actor = Actor::Session {
            device: delivery.actor.clone(),
            active: true,
        };
        let scope = Scope {
            actor: &actor,
            binding: &self.instance.binding,
            rights: Some(rights),
            capabilities: &self.capabilities,
        };
        authorize(request, scope)?;
        match request.operation() {
            Operation::CapabilitiesRead => Message::response(request, self.announce()?),
            Operation::RightsRead => Message::response(request, untyped(rights)?),
            Operation::MandateRead => {
                let (mandate, floor) = self
                    .store
                    .mandate(text(&request.body()["deployment_id"]))
                    .await?
                    .ok_or(Code("not_found"))?;
                let binding = &self.instance.binding;
                ensure(
                    mandate.account_id == binding.account_id
                        && mandate.instance_id == binding.instance_id
                        && mandate.space_id == binding.space_id,
                    "not_found",
                )?;
                let now = self.clock.now();
                let departures = if mandate.is_revoked() {
                    "revoked"
                } else {
                    ensure(
                        now >= floor && now >= mandate.validated_ms()?,
                        "unavailable",
                    )?;
                    if now < mandate.expires_ms()? {
                        "allowed"
                    } else {
                        "expired"
                    }
                };
                Message::response(
                    request,
                    json!({"mandate":mandate, "departures":departures, "observed_at":timestamp(now)?}),
                )
            }
            // The service also knows the launches that are not recorded yet.
            Operation::OperationRead
                if request.body()["operation"] == json!(Operation::RunLaunch)
                    && self.capabilities.contains(&Capability::Launch) =>
            {
                let authority = self.authority(&delivery.delivery_id);
                self.launches.handle(request, scope, &authority).await
            }
            // The service also reads the journal of the engine.
            Operation::OperationRead if self.controls_read(request) => {
                let authority = self.authority(&delivery.delivery_id);
                self.controls.handle(request, scope, &authority).await
            }
            Operation::OperationRead => {
                let body = request.body();
                let receipt = self
                    .store
                    .receipt(text(&body["operation_id"]))
                    .await?
                    .filter(|receipt| body["operation"] == json!(receipt.operation))
                    .ok_or(Code("not_found"))?;
                Message::response(request, json!({ "receipt": receipt }))
            }
            Operation::RightsSet => self.set_rights(request, delivery, rights).await,
            Operation::PublicationBegin
            | Operation::PublicationChunk
            | Operation::PublicationStatus
            | Operation::PublicationPrepare
            | Operation::PublicationConfirm
            | Operation::PublicationAbort => {
                let authority = self.authority(&delivery.delivery_id);
                self.publications.handle(request, scope, &authority).await
            }
            Operation::ConnectionsRead
            | Operation::ConnectionsAdd
            | Operation::ConnectionsAuthorize
            | Operation::ConnectionsRenew
            | Operation::ConnectionsRevoke => {
                let connections = self.connections.as_ref();
                let connections = connections.ok_or(Code("capability_unavailable"))?;
                let before = match request.operation() {
                    Operation::ConnectionsRead => None,
                    _ => Some(self.authority(&delivery.delivery_id).authorize().await?),
                };
                connections.handle(request, &delivery.actor, before).await
            }
            Operation::ScheduleCreate
            | Operation::ScheduleClear
            | Operation::DeploymentSuspend
            | Operation::DeploymentResume => {
                let authority = self.authority(&delivery.delivery_id);
                self.schedules.handle(request, scope, &authority).await
            }
            Operation::RunLaunch => {
                let authority = self.authority(&delivery.delivery_id);
                self.launches.handle(request, scope, &authority).await
            }
            Operation::RunStop | Operation::QuestionAnswer | Operation::ApprovalResolve => {
                let authority = self.authority(&delivery.delivery_id);
                self.controls.handle(request, scope, &authority).await
            }
            Operation::InventoryRead | Operation::RunRead => {
                self.inventory.handle(request, scope).await
            }
            Operation::ProvidersRead
            | Operation::ProvidersConfigure
            | Operation::ProvidersRenew
            | Operation::ProvidersRevoke => {
                let providers = self.providers.as_ref();
                let providers = providers.ok_or(Code("capability_unavailable"))?;
                let before = match request.operation() {
                    Operation::ProvidersRead => None,
                    _ => Some(self.authority(&delivery.delivery_id).authorize().await?),
                };
                providers.handle(request, &delivery.actor, before).await
            }
            _ => Err(Code("capability_unavailable")),
        }
    }

    /// Whether this receipt belongs to a function of the control service.
    fn controls_read(&self, request: &Message) -> bool {
        Operation::of(&request.body()["operation"])
            .filter(|operation| is_control(*operation))
            .and_then(|operation| operation.policy().capability)
            .is_some_and(|capability| self.capabilities.contains(&capability))
    }

    /// The plan of a publication still decides for each version.
    fn announce(&self) -> Check<Value> {
        let now = self.clock.now();
        let agents = [
            AgentCapability::Models,
            AgentCapability::RemoteMcp,
            AgentCapability::PrivateFiles,
            AgentCapability::CustomScripts,
            AgentCapability::LocalNetwork,
            AgentCapability::BrowserAutomation,
        ]
        .map(|capability| {
            let (state, reason) = match capability {
                AgentCapability::BrowserAutomation => ("unavailable", Some("deferred")),
                _ if !self.agents.contains(&capability) => ("unavailable", Some("not_qualified")),
                _ if capability.needs_approval() => ("approval_required", None),
                _ => ("available", None),
            };
            json!({ "capability": capability, "state": state, "reason": reason })
        });
        Ok(json!({
            "instance_id": self.instance.binding.instance_id,
            "usage": self.instance.binding.usage,
            "producer_generation": self.instance.producer_generation,
            "observed_at": timestamp(now)?,
            "expires_at": timestamp(now + CAPABILITIES_MS)?,
            "capabilities": self.capabilities,
            "agent_capabilities": agents,
        }))
    }

    async fn set_rights(
        &self,
        request: &Message,
        delivery: &Delivery,
        rights: &Rights,
    ) -> Check<Message> {
        let actor = &delivery.actor;
        let body = request.body();
        let stored = self.store.receipt(text(&body["operation_id"])).await?;
        if inspect_retry(stored.as_ref(), request, actor)? == Attempt::Replay {
            return replay(request, &stored);
        }
        let target = Device {
            account_id: actor.account_id.clone(),
            session_id: text(&body["session_id"]).to_owned(),
            device_id: text(&body["device_id"]).to_owned(),
        };
        let expected = integer(&body["expected_generation"])?;
        let current = self.store.device(&target).await?;
        ensure(
            current.map_or(0, |record| record.rights.generation) == expected,
            "stale_revision",
        )?;
        let encryption_key = body["device_encryption_public_key"]
            .as_str()
            .map(str::to_owned);
        if let Some(key) = &encryption_key {
            let binding = &self.instance.binding;
            let reused = [
                &binding.machine_signing_public_key,
                &binding.instance_signing_public_key,
                &binding.instance_encryption_public_key,
            ]
            .contains(&key);
            ensure(decode_key(key).is_some() && !reused, "validation_failed")?;
        }
        let permissions: Vec<_> = typed(&body["permissions"])?;
        let granted = Rights {
            account_id: target.account_id,
            session_id: target.session_id,
            device_id: target.device_id,
            instance_id: self.instance.binding.instance_id.clone(),
            generation: expected + 1,
            state: if permissions.is_empty() {
                RightsState::Revoked
            } else {
                RightsState::Granted
            },
            permissions,
        };
        let deadline = self.authority(&delivery.delivery_id).authorize().await?;
        let now = self.clock.now();
        ensure(now < deadline, "unavailable")?;
        let receipt = Receipt::applied(request, actor, now, untyped(&granted)?)?;
        let commit = RightsCommit {
            actor: actor.clone(),
            actor_generation: rights.generation,
            expected_generation: expected,
            target: DeviceRecord {
                rights: granted,
                encryption_key,
            },
            receipt: receipt.clone(),
        };
        match self.store.commit_rights(commit).await? {
            Committed::Applied => {
                Message::response(request, json!({ "receipt": receipt, "replayed": false }))
            }
            Committed::Existing(receipt) => {
                let stored = Some(*receipt);
                inspect_retry(stored.as_ref(), request, actor)?;
                replay(request, &stored)
            }
            Committed::Stale => Err(Code("stale_rights")),
        }
    }

    fn authority<'a>(&'a self, delivery: &'a str) -> RelayAuthority<'a, T> {
        RelayAuthority {
            link: self.link(),
            session: self.session.as_ref(),
            instance: &self.instance.binding.instance_id,
            delivery,
        }
    }

    fn link(&self) -> Link<'_, T> {
        Link {
            transport: &self.transport,
            origin: &self.instance.origin,
            session_refused: &self.session_refused,
        }
    }

    /// Send to Connect the rights changed since the last call.
    pub async fn publish_rights(&mut self) -> Check<usize> {
        let pending = self.store.unpublished_rights().await?;
        for rights in &pending {
            let body = json!({ "rights": rights });
            self.request(Operation::RightsPublish, body).await?;
            self.store.rights_published(rights).await?;
        }
        Ok(pending.len())
    }

    /// Read and apply every known revocation. To call on each reconnection and
    /// every [`super::transport::REVOCATION_POLL_MS`].
    pub async fn sync_revocations(&mut self) -> Check<i64> {
        for _ in 0..SYNC_PAGES {
            let after = self.store.revocation_sequence().await?;
            // Only acknowledge the durable prefix. A page received but not
            // committed must remain pending at the relay.
            let body = json!({ "after_sequence": after, "applied_through_sequence": after });
            let (_, response) = self.request(Operation::MandateSync, body).await?;
            let result = response.result();
            let revocations: Vec<Revocation> = items(&result["revocations"])
                .iter()
                .map(typed)
                .collect::<Check<_>>()?;
            if !revocations.is_empty() {
                self.store.apply_revocations(after, revocations).await?;
            }
            if result["complete"] == true {
                return integer(&result["through_sequence"]);
            }
        }
        Err(Code("revocations_pending"))
    }

    /// Extend a mandate of this space, always after the known revocations are
    /// applied. The answer of Connect does not name the space, so the scope is
    /// checked here, before any exchange. A clock behind the latest recorded time
    /// asks for nothing.
    ///
    /// Only a separate, negotiated proof can also refresh the space.
    /// Device rights always retain their own expiry.
    pub async fn renew_mandate(&mut self, mandate: &Mandate) -> Check<Mandate> {
        let binding = &self.instance.binding;
        ensure(
            mandate.account_id == binding.account_id
                && mandate.instance_id == binding.instance_id
                && mandate.space_id == binding.space_id,
            "mandate_scope",
        )?;
        mandate.check()?;
        ensure(!mandate.is_revoked(), "mandate_revoked")?;
        let applied = self.sync_revocations().await?;
        ensure(
            !self.store.mandate_revoked(&mandate.mandate_id).await?,
            "mandate_revoked",
        )?;
        self.ensure_session().await?;
        let rights = if self
            .session
            .as_ref()
            .is_some_and(|s| s.extensions.space_rights)
        {
            Some(self.store.space_rights().await?)
        } else {
            None
        };
        // Read the floor first: the planner may raise it at any time.
        let floor = self.store.clock_floor().await?;
        let started = self.clock.now();
        ensure(started >= floor, "clock_untrusted")?;
        let mut body = json!({
            "mandate_id": mandate.mandate_id,
            "mandate_revision": mandate.revision,
            "deployment_id": mandate.deployment_id,
            "deployment_revision": mandate.deployment_revision,
            "plan_sha256": mandate.plan_sha256,
            "applied_through_sequence": applied,
        });
        if let Some(space) = &rights {
            body["space_rights"] = json!({
                "space_id": space.space_id, "rights_generation": space.rights_generation,
            });
        }
        // Never renegotiate between choosing the request shape and sending it.
        let result = self.send_message(Operation::MandateValidate, body).await;
        self.forget_refused_session(&result);
        let (request, response) = result?;
        let sequence = self.store.revocation_sequence().await?;
        let now = self.clock.now();
        let renewed = admit_validation(mandate, &request, &response, started, now, sequence)?;
        if let Some(previous) = &rights {
            let context = SpaceRightsContext {
                relay_origin: self.instance.origin.as_str(),
                started,
                now,
                last_observed: floor,
                applied_through: sequence,
            };
            super::mandate::admit_space_rights(previous, &request, &response, &context)?;
            let proof = SpaceProof {
                previous,
                request: &request,
                response: &response,
                context,
            };
            self.store
                .renew_with_rights(mandate, &renewed, proof)
                .await?;
        } else {
            self.store.renew_mandate(mandate, &renewed).await?;
        }
        Ok(renewed)
    }

    /// Whether the relay can date the rights of the space without a mandate.
    #[cfg(target_os = "linux")]
    fn can_renew_space(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|session| session.extensions.space_renewal)
    }

    /// Refresh the rights of a space that has no mandate to renew, always after
    /// the known revocations are applied. No departure starts from this alone.
    #[cfg(target_os = "linux")]
    async fn renew_space(&mut self) -> Check {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Answer {
            contract: String,
            space_rights: SpaceRightsProof,
        }
        let applied = self.sync_revocations().await?;
        self.ensure_session().await?;
        ensure(self.can_renew_space(), "unavailable")?;
        let previous = self.store.space_rights().await?;
        let floor = self.store.clock_floor().await?;
        let started = self.clock.now();
        ensure(started >= floor, "clock_untrusted")?;
        let body = json!({
            "contract": CONTRACT,
            "applied_through_sequence": applied,
            "space_rights": {
                "space_id": previous.space_id, "rights_generation": previous.rights_generation,
            },
        });
        let route = Route::SpaceRights {
            instance: &self.instance.binding.instance_id,
        };
        let result = self.exchange(route, self.session.as_ref(), &body).await;
        self.forget_refused_session(&result);
        let answer: Answer = result?;
        ensure(answer.contract == CONTRACT, "unsupported_version")?;
        let context = SpaceRightsContext {
            relay_origin: self.instance.origin.as_str(),
            started,
            now: self.clock.now(),
            last_observed: floor,
            applied_through: self.store.revocation_sequence().await?,
        };
        let proof = &answer.space_rights;
        super::mandate::admit_space_proof(&previous, proof, &context)?;
        self.store.renew_space(&previous, proof, context).await?;
        Ok(())
    }

    /// Send a message readable by Connect as this instance, and match its answer.
    async fn request(&mut self, operation: Operation, body: Value) -> Check<(Message, Message)> {
        self.ensure_session().await?;
        let result = self.send_message(operation, body).await;
        self.forget_refused_session(&result);
        result
    }

    async fn send_message(&self, operation: Operation, body: Value) -> Check<(Message, Message)> {
        let binding = &self.instance.binding;
        let request = Message::new(json!({
            "contract": CONTRACT,
            "type": "request",
            "request_id": request_id()?,
            "account_id": binding.account_id,
            "instance_id": binding.instance_id,
            "operation": operation,
            "body": body,
        }))?;
        let route = Route::Message {
            instance: &binding.instance_id,
        };
        let value = self
            .exchange(route, self.session.as_ref(), request.value())
            .await?;
        let answer = Message::new(value)?;
        request.validate_exchange(&answer)?;
        if let Some(code) = answer.error_code() {
            return Err(code);
        }
        Ok((request, answer))
    }

    fn needs_session(&mut self) -> bool {
        *self.session_refused.get_mut()
            || self
                .session
                .as_ref()
                .is_none_or(|session| session.needs_renewal(self.clock.now()))
    }

    async fn ensure_session(&mut self) -> Check {
        if self.needs_session() {
            self.connect().await?;
        }
        Ok(())
    }

    /// The next call proves the key again after the relay refused the session.
    fn forget_refused_session<R>(&mut self, result: &Check<R>) {
        if matches!(result, Err(Code("unauthorized" | "session_revoked"))) {
            self.session = None;
        }
    }

    async fn exchange<R: DeserializeOwned>(
        &self,
        route: Route<'_>,
        session: Option<&ServiceSession>,
        body: &Value,
    ) -> Check<R> {
        self.link().exchange(route, session, body).await
    }

    async fn send(
        &self,
        route: Route<'_>,
        session: Option<&ServiceSession>,
        body: &[u8],
    ) -> Check<RelayReply> {
        self.link().send(route, session, body).await
    }
}

/// Exchanges with the configured relay, without the store or the private keys.
struct Link<'a, T> {
    transport: &'a T,
    origin: &'a RelayOrigin,
    session_refused: &'a AtomicBool,
}

impl<T: RelayTransport + Sync> Link<'_, T> {
    async fn exchange<R: DeserializeOwned>(
        &self,
        route: Route<'_>,
        session: Option<&ServiceSession>,
        body: &Value,
    ) -> Check<R> {
        decode(&self.send(route, session, &bytes(body)?).await?)
    }

    async fn send(
        &self,
        route: Route<'_>,
        session: Option<&ServiceSession>,
        body: &[u8],
    ) -> Check<RelayReply> {
        ensure(
            (route.access() == Access::Session) == session.is_some(),
            "unauthorized",
        )?;
        let request = RelayRequest {
            origin: self.origin,
            route,
            session: session.map(super::transport::Credential::Instance),
            body,
        };
        let reply = self
            .transport
            .send(request)
            .await
            .map_err(|_| Code("unavailable"))?;
        if session.is_some() && reply.status == 401 {
            self.session_refused.store(true, Ordering::Relaxed);
        }
        Ok(reply)
    }
}

/// Authorization of one delivery by the relay, in the current service session.
struct RelayAuthority<'a, T> {
    link: Link<'a, T>,
    session: Option<&'a ServiceSession>,
    instance: &'a str,
    delivery: &'a str,
}

impl<T: RelayTransport + Sync> DeliveryAuthority for RelayAuthority<'_, T> {
    async fn authorize(&self) -> Check<i64> {
        let route = Route::Authorize {
            instance: self.instance,
            delivery: self.delivery,
        };
        let body = json!({ "contract": CONTRACT });
        let answer: Authorization = self
            .link
            .exchange(route, self.session, &body)
            .await
            // A refused service session says nothing about the device.
            .map_err(|code| match code {
                Code("unauthorized") => Code("unavailable"),
                other => other,
            })?;
        ensure(answer.contract == CONTRACT, "unsupported_version")?;
        millis(&answer.execute_before).map_err(|_| Code("validation_failed"))
    }
}

fn replay(request: &Message, stored: &Option<Receipt>) -> Check<Message> {
    Message::response(request, json!({ "receipt": stored, "replayed": true }))
}

fn bytes(value: &Value) -> Check<Vec<u8>> {
    super::canonical::canonical_json(value).map(String::into_bytes)
}

fn request_id() -> Check<String> {
    Ok(format!(
        "request-{}",
        super::session::Secret::generate()?.expose()
    ))
}

#[cfg(target_os = "linux")]
mod resident;
