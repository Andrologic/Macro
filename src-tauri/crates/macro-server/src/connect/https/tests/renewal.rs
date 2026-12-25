//! The resident producer and its real database, against the real service of
//! `services/macro-connect` over HTTPS, on one controlled clock. Desktop is away.
use super::*;
use crate::connect::{
    association::PendingOffer,
    association_store::tests::{installed_space, restart_owner},
    canonical::timestamp,
    keys,
    mandate::{evaluate_departure, DepartureScope, Mandate},
    operation::Capability,
    producer::{register_offer, Clock, Instance, InstanceStore, Producer, Step},
    sealed::SealedSuite,
    session::{SigningKey, Statement},
    store::SpaceInstanceStore,
    MANDATE_MS,
};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::atomic::{AtomicI64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

#[derive(Clone, Default)]
struct Skewed(Arc<AtomicI64>);
impl Clock for Skewed {
    fn now(&self) -> i64 {
        let wall = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        wall.as_millis() as i64 + self.0.load(Ordering::Relaxed)
    }
}

struct Peer {
    child: Child,
    input: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    clock: Skewed,
}
impl Peer {
    fn start(clock: Skewed) -> Self {
        let mut child = Command::new("bun")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
            .arg("services/macro-connect/test/renewal-peer.ts")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        Self {
            child,
            input,
            lines,
            clock,
        }
    }
    fn next(&mut self) -> Value {
        serde_json::from_str(&self.lines.next().unwrap().unwrap()).unwrap()
    }
    fn send(&mut self, line: &str) {
        writeln!(self.input, "{line}").unwrap();
    }
    fn ask(&mut self, line: &str) -> Value {
        self.send(line);
        self.next()
    }
    /// Move both ends together. TLS still uses real time.
    // Absolute deadlines keep the time spent running reports out of the
    // planner's one-minute tolerance, even on a slow machine.
    fn advance_to(&mut self, target: i64) {
        let elapsed = target - self.clock.now();
        assert!(elapsed > 0);
        self.ask(&format!("advance {elapsed}"));
        self.clock.0.fetch_add(elapsed, Ordering::Relaxed);
    }
}

#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn renew_for_weeks_against_macro_connect() {
    crate::connect::initialize_test_file_helper();
    let clock = Skewed::default();
    let mut peer = Peer::start(clock.clone());
    let (url, pem): (String, String) = serde_json::from_value(peer.next()).unwrap();
    let origin = RelayOrigin::parse(&url).unwrap();
    let builder = Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes()).unwrap());
    let client = HttpsRelay::build(origin.clone(), builder).unwrap();

    // Associate the space with the real service.
    let (machine, _) = SigningKey::generate().unwrap();
    let suite = Suite::generate().unwrap();
    let (_spaces, store) = installed_space().await;
    let key = keys::initialize(&store, &suite.export().unwrap())
        .await
        .unwrap();
    let now = clock.now();
    let mut offer = PendingOffer::new(json!({
        "association_id": "association-renewal",
        "machine": {"machine_id": "machine-renewal", "label": "Synthetic server",
            "signing_public_key": machine.public_key(), "platform": "ubuntu-24.04", "architecture": "aarch64"},
        "space": {"space_id": crate::support::A, "usage": "personal",
            "signing_public_key": key.public_key(), "encryption_public_key": suite.public_key()},
        "issued_at": timestamp(now).unwrap(), "expires_at": timestamp(now + 600_000).unwrap()
    }), Secret::generate().unwrap()).unwrap();
    let sign = async |subject: &crate::connect::session::OfferSubject,
                      challenge: &crate::connect::session::Challenge| {
        let statement = Statement::MachineOffer(subject.clone());
        machine.sign(&statement, &origin, challenge, clock.now())
    };
    let channel = register_offer(&client, &origin, &clock, &offer, &key, sign)
        .await
        .unwrap();
    peer.send(&offer.fragment());
    let associated = loop {
        if let Some(associated) = channel.poll(&client, &mut offer, &clock).await.unwrap() {
            break associated;
        }
    };
    drop((offer, key, suite, channel));
    let instance = associated.binding().instance_id.clone();
    configure_owner_models(&store).await;
    let store = restart_owner(store, &origin, &associated, clock.now()).await;
    let (instances, binding) = SpaceInstanceStore::resume(&store, &origin, &instance)
        .await
        .unwrap();
    let (signing_key, suite) = keys::load(&store, Some(&binding), Suite::import)
        .await
        .unwrap();

    let store = Arc::new(store);
    let provider = provider::Provider::working();
    let started = clock.now();
    let mut due = started + 37 * HOUR;
    let launches = daily::schedule(
        store.clone(),
        instances.clone(),
        &origin,
        &associated,
        &provider,
        clock.clone(),
        due,
    )
    .await;
    let mut planner = launches.planner().unwrap();
    let initial = instances.active_mandates().await.unwrap().pop().unwrap();
    assert!(due > initial.validated_ms().unwrap() + DAY);
    let mandate_id = &initial.mandate_id;
    let deployment = &initial.deployment_id;
    let scope = DepartureScope {
        account_id: binding.account_id.clone(),
        instance_id: instance,
        space_id: binding.space_id.clone(),
        deployment_id: deployment.clone(),
        deployment_revision: initial.deployment_revision,
        plan_sha256: initial.plan_sha256.clone(),
    };
    let reader = instances.clone();
    let state = async || {
        let mandate: Option<Mandate> = reader.active_mandates().await.unwrap().pop();
        let rights = reader.space_rights().await.unwrap().rights_validated_at_ms;
        (mandate, rights)
    };
    // Both conditions of a departure, on what the database holds.
    let departs = async |now: i64| {
        let (mandate, rights) = state().await;
        mandate.is_some_and(|it| evaluate_departure(&it, &scope, now, now).is_ok())
            && now < rights + MANDATE_MS
    };
    let mut producer = Producer::new(
        client,
        instances,
        clock.clone(),
        Instance {
            origin: origin.clone(),
            binding,
            signing_key,
            suite,
            producer_generation: "generation-renewal".into(),
            enabled: [Capability::Rights, Capability::Mandates].into(),
        },
    )
    .unwrap();
    // One pass of the resident loop, up to its first empty poll.
    let mut pass = async || {
        let (end, receiver) = tokio::sync::watch::channel(false);
        let mut refused = Vec::new();
        let run = producer.run(receiver, |outcome| match outcome {
            Ok(Step::NotRenewed(code)) => refused.push(code.as_str()),
            Ok(Step::Idle) => {
                let _ = end.send(true);
            }
            // The first request after a restart of the service may be cut.
            other => eprintln!("producer: {other:?}"),
        });
        tokio::time::timeout(Duration::from_secs(30), run)
            .await
            .expect("producer timed out")
            .expect("producer stopped unexpectedly");
        refused
    };

    // Three weeks online, with restarts of the service.
    for turn in 0..42 {
        let before = clock.now();
        assert!(departs(before).await, "turn {turn}");
        assert_eq!(pass().await, [] as [&str; 0], "turn {turn}");
        let (mandate, rights) = state().await;
        assert!(rights >= before && rights <= clock.now());
        assert!(mandate.unwrap().validated_ms().unwrap() >= before);
        if turn % 14 == 13 {
            peer.ask("restart");
        }
        // The report falls one hour after the second validation of each day.
        if turn >= 3 && turn % 2 == 1 {
            peer.advance_to(due);
            daily::report_due(&mut planner, &store, due).await;
            due += DAY;
        }
        peer.advance_to(started + (turn + 1) * 12 * HOUR);
    }
    assert_eq!(peer.ask("counts"), json!([0, 42]));
    assert!(clock.now() > started + 20 * DAY);

    // The source stops: exactly 24 hours from the last validation remain.
    let last = state().await;
    peer.ask("source down");
    assert_eq!(pass().await, ["unavailable"]);
    assert_eq!(state().await, last);
    let end = last.1.min(last.0.as_ref().unwrap().validated_ms().unwrap()) + DAY;
    assert!(departs(end - 1).await);
    assert!(!departs(end).await);
    peer.advance_to(due);
    assert_eq!(pass().await, ["unavailable"]);
    assert_eq!(state().await, last);
    assert!(!departs(clock.now()).await);

    daily::refused(&mut planner, due, "mandate_expired").await;
    due += DAY;

    // Only the active account can restore eligibility for the next departure.
    peer.ask("source up");
    peer.ask("account inactive");
    assert_eq!(pass().await, ["forbidden"]);
    assert_eq!(state().await, last);
    peer.ask("account active");
    assert!(pass().await.is_empty());
    assert!(departs(clock.now()).await);

    peer.advance_to(due - 12 * HOUR);
    assert!(pass().await.is_empty());
    assert!(departs(due).await);
    // A revocation made while the server was away comes before any renewal. Then
    // only the space is dated, which allows no departure.
    let questions = peer.ask("counts")[1].clone();
    peer.advance_to(due);
    assert_eq!(
        peer.ask(&format!("revoke {mandate_id} {deployment}")),
        "pending"
    );
    assert!(pass().await.is_empty());
    let (mandate, rights) = state().await;
    assert!(mandate.is_none() && rights >= due && rights <= clock.now());
    assert_eq!(
        peer.ask("counts")[1],
        json!(questions.as_i64().unwrap() + 1)
    );
    daily::refused(&mut planner, due, "mandate_revoked").await;

    // Four days without any mandate, then a day without the source.
    let idle = clock.now();
    for turn in 1..=8 {
        peer.advance_to(idle + turn * 12 * HOUR);
        let before = clock.now();
        assert!(pass().await.is_empty(), "idle turn {turn}");
        assert!(state().await.1 >= before);
    }
    let last = state().await;
    peer.ask("source down");
    peer.advance_to(last.1 + DAY + HOUR);
    assert_eq!(pass().await, ["unavailable"]);
    peer.ask("source up");
    peer.ask("account inactive");
    assert_eq!(pass().await, ["forbidden"]);
    assert_eq!(state().await, last);
    peer.ask("account active");
    let before = clock.now();
    assert!(pass().await.is_empty());
    assert!(state().await.1 >= before);
    assert!(!departs(clock.now()).await);
    assert_eq!(provider.requests().len(), 40);
    let totals: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_runs),
                (SELECT count(*) FROM engine_flow030_runs),
                (SELECT count(DISTINCT due_at_ms) FROM architect_launch_schedule_runs)",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(totals, (20, 20, 20));
    peer.send("end");
    assert!(peer.child.wait().unwrap().success());
}
