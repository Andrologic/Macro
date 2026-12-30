//! Test-only adapter. No configurable address, public roots or real accounts.
use super::engine::{Exchange, GuestEngine, Unseal};
use super::planner::*;
use super::*;
use macro_engine::schedule::Outcome;
use reqwest::{Client, Response};
use std::io::{BufRead, BufReader};

#[derive(Clone)]
pub(super) struct Local {
    client: Client,
    origin: String,
}

impl Local {
    async fn access(
        &self,
        action: &str,
        instance: &ServiceInstance,
    ) -> Result<Response, ServiceFailure> {
        self.client
            .post(format!("{}/{action}", self.origin))
            .body(
                json!({"account":instance.account_id,"instance":instance.instance_id,
                "space":instance.space_id,"origin":instance.relay_origin})
                .to_string(),
            )
            .send()
            .await
            .and_then(Response::error_for_status)
            .map_err(|_| ServiceFailure::AccessRejected)
    }

    /// Command of the test to the fixture, which no guest sends.
    async fn control(&self, action: &str, body: serde_json::Value) -> Vec<u8> {
        self.client
            .post(format!("{}/{action}", self.origin))
            .body(body.to_string())
            .send()
            .await
            .and_then(Response::error_for_status)
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .to_vec()
    }
}

impl MacroAiService for Local {
    fn destination(&self) -> &str {
        &self.origin
    }

    async fn open_access(
        &self,
        _: &str,
        instance: &ServiceInstance,
    ) -> Result<ServiceCredential, ServiceFailure> {
        let bytes = self
            .access("open", instance)
            .await?
            .bytes()
            .await
            .map_err(|_| ServiceFailure::Unavailable)?;
        Ok(ServiceCredential::new(bytes.to_vec()))
    }

    async fn close_access(&self, instance: &ServiceInstance) -> Result<(), ServiceFailure> {
        self.access("close", instance).await.map(|_| ())
    }

    async fn call(
        &self,
        access: &SecretValue,
        call: ServiceCall<'_>,
    ) -> Result<ServiceAnswer, ServiceFailure> {
        let unknown = ServiceFailure::Interrupted { units: None };
        let response = self
            .client
            .post(format!("{}/call", self.origin))
            .bearer_auth(
                std::str::from_utf8(access.expose()).map_err(|_| ServiceFailure::AccessRejected)?,
            )
            .body(
                json!({"id":call.call_id, "maximum":call.maximum_units, "unit":call.unit,
                "content":std::str::from_utf8(call.body).unwrap()})
                .to_string(),
            )
            .send()
            .await
            .map_err(|_| unknown)?
            .error_for_status()
            .map_err(|_| unknown)?;
        let reply: serde_json::Value =
            serde_json::from_slice(&response.bytes().await.map_err(|_| unknown)?)
                .map_err(|_| unknown)?;
        Ok(ServiceAnswer {
            body: reply["reply"].as_str().ok_or(unknown)?.as_bytes().to_vec(),
            units: reply["units"].as_u64(),
        })
    }
}

struct Morning {
    id: &'static str,
    /// Input of the runs, which the simulated model repeats in its report.
    orders: u32,
    store: Arc<SpaceStore>,
    ai: Arc<MacroAi<Local, TestClock>>,
    engine: Arc<GuestEngine>,
    clock: TestClock,
}

impl Morning {
    async fn new(
        installation: &Installation,
        id: &'static str,
        orders: u32,
        service: Local,
    ) -> Self {
        let store = scheduled(installation, id).await;
        let clock = TestClock(Arc::new(AtomicI64::new(FIRST - 1)));
        let ai = MacroAi::open(store.clone(), service, clock.clone())
            .await
            .unwrap();
        ai.provision(&command("open-test")).await.unwrap();
        ai.set_limit(&command("limit-test"), 0, &limit(10))
            .await
            .unwrap();
        let engine = GuestEngine::open(&store, &ai, &clock, orders).await;
        Self {
            id,
            orders,
            store,
            ai,
            engine,
            clock,
        }
    }

    async fn depart(&self, due: i64) -> Outcome {
        depart(&self.store, &self.clock, &self.engine, due).await
    }

    async fn started(&self, due: i64) -> String {
        match self.depart(due).await {
            Outcome::Started { system_id } => system_id,
            other => panic!("{other:?}"),
        }
    }

    /// Report that the simulated model submits in its second answer.
    fn report(&self, run: &str) -> Option<String> {
        Some(format!("{}/{run}/2: {} orders", self.id, self.orders))
    }

    /// Wait for the end of the run, then return its model requests.
    async fn finished(&self) -> Vec<Exchange> {
        self.engine.finished().await;
        self.engine.exchanges()
    }

    /// Call sent by the test for a run of Argentic that is still active.
    async fn probe(&self, run: &str, id: &str) -> Result<CallOutcome, MacroAiError> {
        let system_id = run.into();
        let request = CallRequest {
            system_id,
            ..request(id, 3)
        };
        self.ai.call(request).await
    }

    /// Close everything, then open the same root as a new process would.
    async fn restart(self, installation: &Installation, service: Local) -> Self {
        let Self {
            id,
            orders,
            store,
            ai,
            engine,
            clock,
        } = self;
        let before = recorded(&store).await;
        engine.close().await;
        drop(ai);
        Arc::try_unwrap(store).unwrap().close().await;
        let store = open_store(installation, id).await;
        let ai = MacroAi::open(store.clone(), service, clock.clone())
            .await
            .unwrap();
        let engine = GuestEngine::open(&store, &ai, &clock, orders).await;
        resumed(&store, &clock, &engine).await;
        assert_eq!(recorded(&store).await, before);
        assert_eq!(engine.exchanges(), []);
        Self {
            id,
            orders,
            store,
            ai,
            engine,
            clock,
        }
    }

    async fn usage(&self) -> (u64, u64, u64) {
        let used = self.ai.consumption().await.unwrap().unwrap();
        (used.measured_units, used.reserved_units, used.missing_units)
    }
}

/// Run summary of a morning whose report was submitted.
fn delivered(due: i64, report: Option<String>, units: i64) -> RunSummary {
    (due, "succeeded".into(), report, units)
}

#[tokio::test]
#[ignore = "requires Bun and OpenSSL for the local HTTPS fixture"]
async fn argentic_reports_in_two_guests_over_https() {
    if !is_child("https::argentic_reports_in_two_guests_over_https") {
        return;
    }
    use std::process::Stdio;
    assert_eq!(
        argentic_runtime::content_io::file_helper::initialize().unwrap(),
        None
    );
    let mut child = Process::new("bun")
        .env_remove("LD_PRELOAD")
        .current_dir(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../dev/macro-server/relay"
        ))
        .arg("macroAi.ts")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let line = BufReader::new(child.stdout.take().unwrap())
        .lines()
        .next()
        .unwrap()
        .unwrap();
    let (port, pem): (u16, String) = serde_json::from_str(&line).unwrap();
    let service = Local {
        origin: format!("https://127.0.0.1:{port}"),
        client: Client::builder()
            .no_proxy()
            .https_only(true)
            .tls_built_in_root_certs(false)
            .add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes()).unwrap())
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap(),
    };
    let installation = installation();
    let _unseal = Unseal(installation.spaces().to_owned());

    // First morning: the planner starts Argentic, which writes both reports.
    let a = Morning::new(&installation, A, 3, service.clone()).await;
    let b = Morning::new(&installation, B, 5, service.clone()).await;
    let (first_a, first_b) = tokio::join!(a.started(FIRST), b.started(FIRST));
    for guest in [&a, &b] {
        assert_eq!(guest.finished().await, [Ok(Some(3)), Ok(Some(3))]);
        assert_eq!(guest.usage().await, (6, 0, 0));
        assert_eq!(guest.engine.product_refusal().await, "provider_forbidden");
    }
    let first_a = delivered(FIRST, a.report(&first_a), 6);
    let first_b = delivered(FIRST, b.report(&first_b), 6);
    assert_eq!(recorded(&a.store).await, [first_a.clone()]);
    assert_eq!(recorded(&b.store).await, [first_b.clone()]);
    let a = a.restart(&installation, service.clone()).await;
    let b = b.restart(&installation, service.clone()).await;

    // Second morning: the service holds the last request of each run.
    for guest in [A, B] {
        service.control("hold", json!({ "space": guest })).await;
    }
    let (run_a, run_b) = tokio::join!(a.started(SECOND), b.started(SECOND));
    let held: Vec<String> =
        serde_json::from_slice(&service.control("held", json!({})).await).unwrap();
    let mut both = [A, B];
    both.sort_unstable();
    assert_eq!(held, both);
    assert_eq!((a.usage().await, b.usage().await), ((3, 3, 0), (3, 3, 0)));

    // The same identifier belongs to one space, and the rest is too small.
    for (guest, run) in [(&a, &run_a), (&b, &run_b)] {
        let CallOutcome::Answered { body, units } = guest.probe(run, "same-id").await.unwrap()
        else {
            panic!("no answer")
        };
        assert_eq!(body, format!("{}/same-id", guest.id).as_bytes());
        assert_eq!(units, Some(3));
        assert!(matches!(
            guest.probe(run, "same-id").await.unwrap(),
            CallOutcome::Replayed(CallState::Measured { units: 3 })
        ));
        assert!(matches!(
            guest.probe(run, "over").await,
            Err(MacroAiError::LimitReached { .. })
        ));
        assert_eq!(guest.usage().await, (6, 3, 0));
    }

    // The first guest is withdrawn while Argentic waits in both spaces.
    assert!(
        a.ai.withdraw(&command("close-test"))
            .await
            .unwrap()
            .service_confirmed
    );
    assert!(matches!(
        a.probe(&run_a, "withdrawn").await,
        Err(MacroAiError::Withdrawn)
    ));
    service
        .control("release", json!({"space": A, "units": 2}))
        .await;
    // Argentic never gets this answer, so its run fails. The measure is kept.
    assert_eq!(a.finished().await, [Ok(Some(3)), Err("MACRO_AI_WITHDRAWN")]);
    let failed_a = (SECOND, "failed".to_owned(), None, 8);
    assert_eq!(
        recorded(&a.store).await,
        [first_a.clone(), failed_a.clone()]
    );
    assert_eq!((a.usage().await, b.usage().await), ((8, 0, 0), (6, 3, 0)));
    service
        .control("release", json!({"space": B, "units": 1}))
        .await;
    assert_eq!(b.finished().await, [Ok(Some(3)), Ok(Some(1))]);
    let second_b = delivered(SECOND, b.report(&run_b), 7);
    assert_eq!(
        recorded(&b.store).await,
        [first_b.clone(), second_b.clone()]
    );
    assert_eq!((a.usage().await, b.usage().await), ((8, 0, 0), (7, 0, 0)));

    // Third morning, once the host closed the policy of the withdrawn guest.
    let a = a.restart(&installation, service.clone()).await;
    let b = b.restart(&installation, service.clone()).await;
    let closed = policy(A, "guest", Some("machineAuthorizationWithdrawn"));
    installation.write_policy(A, &closed);
    let (refused, run_b) = tokio::join!(a.depart(THIRD), b.started(THIRD));
    let Outcome::Failed { code } = refused else {
        panic!("{refused:?}")
    };
    assert_eq!(code, "SPACE_ADMISSION_CLOSED");
    assert_eq!(a.finished().await, []);
    assert_eq!(b.finished().await, [Ok(Some(3)), Ok(Some(3))]);
    assert_eq!((a.usage().await, b.usage().await), ((0, 0, 0), (6, 0, 0)));
    let a = a.restart(&installation, service.clone()).await;
    let b = b.restart(&installation, service.clone()).await;
    assert_eq!(recorded(&a.store).await, [first_a, failed_a]);
    let third_b = delivered(THIRD, b.report(&run_b), 6);
    assert_eq!(recorded(&b.store).await, [first_b, second_b, third_b]);
    for guest in [a, b] {
        guest.engine.close().await;
    }
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}
