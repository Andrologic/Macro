//! Test-only adapter. No configurable address, public roots or real accounts.
use super::planner::*;
use super::*;
use reqwest::{Client, Response};
use std::io::{BufRead, BufReader};

#[derive(Clone)]
struct Local {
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
    store: Arc<SpaceStore>,
    ai: Arc<MacroAi<Local, TestClock>>,
    clock: TestClock,
    run: String,
}

impl Morning {
    async fn first(installation: &Installation, id: &'static str, service: Local) -> Self {
        let store = scheduled(installation, id).await;
        let clock = TestClock(Arc::new(AtomicI64::new(FIRST - 1)));
        let ai = MacroAi::open(store.clone(), service, clock.clone())
            .await
            .unwrap();
        ai.provision(&command("open-test")).await.unwrap();
        ai.set_limit(&command("limit-test"), 0, &limit(7))
            .await
            .unwrap();
        let run = depart(&store, &clock, FIRST).await;
        let morning = Self {
            id,
            store,
            ai,
            clock,
            run,
        };
        let answer = morning.answered("first").await;
        finish(&morning.store, &morning.run, Some(answer)).await;
        morning
    }

    fn request(&self, id: &str) -> CallRequest {
        CallRequest {
            system_id: self.run.clone(),
            ..request(id, 3)
        }
    }

    async fn answered(&self, id: &str) -> Vec<u8> {
        let CallOutcome::Answered { body, units } = self.ai.call(self.request(id)).await.unwrap()
        else {
            panic!("no answer")
        };
        assert_eq!(body, format!("{}/{id}", self.id).as_bytes());
        assert_eq!(units, Some(3));
        body
    }

    async fn restart(
        self,
        installation: &Installation,
        service: Local,
        expected: &[RunSummary],
    ) -> Self {
        let Self {
            id,
            store,
            ai,
            clock,
            run,
        } = self;
        drop(ai);
        Arc::try_unwrap(store).unwrap().close().await;
        let store = open_store(installation, id).await;
        let ai = MacroAi::open(store.clone(), service, clock.clone())
            .await
            .unwrap();
        recovered(&store, &clock, expected).await;
        Self {
            id,
            store,
            ai,
            clock,
            run,
        }
    }

    async fn usage(&self) -> (u64, u64, u64) {
        let used = self.ai.consumption().await.unwrap().unwrap();
        (used.measured_units, used.reserved_units, used.missing_units)
    }
}

#[tokio::test]
#[ignore = "requires Bun and OpenSSL for the local HTTPS fixture"]
async fn two_guests_over_https() {
    if !is_child("https::two_guests_over_https") {
        return;
    }
    use std::process::Stdio;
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
    let (a, b) = tokio::join!(
        Morning::first(&installation, A, service.clone()),
        Morning::first(&installation, B, service.clone())
    );
    let mut a = a
        .restart(
            &installation,
            service.clone(),
            &[(FIRST, Some(format!("{A}/first")), 3)],
        )
        .await;
    let mut b = b
        .restart(
            &installation,
            service.clone(),
            &[(FIRST, Some(format!("{B}/first")), 3)],
        )
        .await;
    assert_eq!((a.usage().await, b.usage().await), ((3, 0, 0), (3, 0, 0)));
    (a.run, b.run) = tokio::join!(
        depart(&a.store, &a.clock, SECOND),
        depart(&b.store, &b.clock, SECOND)
    );
    assert_eq!((a.usage().await, b.usage().await), ((0, 0, 0), (0, 0, 0)));
    a.answered("same-id").await;
    b.answered("same-id").await;
    assert!(matches!(
        a.ai.call(a.request("same-id")).await.unwrap(),
        CallOutcome::Replayed(_)
    ));

    // The first guest is withdrawn while the service holds a call of each one.
    let [running_a, running_b] = [&a, &b].map(|guest| {
        let ai = guest.ai.clone();
        let held = guest.request("held");
        tokio::spawn(async move { ai.call(held).await })
    });
    let held: Vec<String> =
        serde_json::from_slice(&service.control("held", json!({})).await).unwrap();
    let mut both = [A, B];
    both.sort_unstable();
    assert_eq!(held, both);
    assert_eq!((a.usage().await, b.usage().await), ((3, 3, 0), (3, 3, 0)));
    assert!(
        a.ai.withdraw(&command("close-test"))
            .await
            .unwrap()
            .service_confirmed
    );
    assert!(!running_a.is_finished() && !running_b.is_finished());
    // Its answer is dropped and its measure is kept. The other call still runs.
    service
        .control("release", json!({"space": A, "units": 2}))
        .await;
    assert!(matches!(
        running_a.await.unwrap(),
        Err(MacroAiError::Withdrawn)
    ));
    assert!(!running_b.is_finished());
    assert_eq!((a.usage().await, b.usage().await), ((5, 0, 0), (3, 3, 0)));
    service
        .control("release", json!({"space": B, "units": 1}))
        .await;
    let CallOutcome::Answered { body, units } = running_b.await.unwrap().unwrap() else {
        panic!("no answer")
    };
    assert_eq!(body, format!("{B}/held").as_bytes());
    assert_eq!(units, Some(1));
    assert_eq!((a.usage().await, b.usage().await), ((5, 0, 0), (4, 0, 0)));

    assert!(matches!(
        a.ai.call(a.request("second")).await,
        Err(MacroAiError::Withdrawn)
    ));
    b.answered("second").await;
    assert!(matches!(
        b.ai.call(b.request("third")).await,
        Err(MacroAiError::LimitReached { .. })
    ));
    assert_eq!((a.usage().await, b.usage().await), ((5, 0, 0), (7, 0, 0)));
    finish(&a.store, &a.run, None).await;
    finish(&b.store, &b.run, Some(body)).await;
    let a = a
        .restart(
            &installation,
            service.clone(),
            &[(FIRST, Some(format!("{A}/first")), 3), (SECOND, None, 5)],
        )
        .await;
    let b = b
        .restart(
            &installation,
            service.clone(),
            &[
                (FIRST, Some(format!("{B}/first")), 3),
                (SECOND, Some(format!("{B}/held")), 7),
            ],
        )
        .await;
    assert_eq!((a.usage().await, b.usage().await), ((5, 0, 0), (7, 0, 0)));
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}
