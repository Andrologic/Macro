//! Test-only adapter. No configurable address, public roots or real accounts.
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

async fn ready(
    installation: &Arc<Installation>,
    id: &'static str,
    service: Local,
) -> Arc<MacroAi<Local, TestClock>> {
    let Guest {
        store, clock, ai, ..
    } = Guest::bare(installation, id, "guest").await;
    drop(ai);
    let ai = MacroAi::open(store, service, clock).await.unwrap();
    ai.provision(&command("open-test")).await.unwrap();
    ai.set_limit(&command("limit-test"), 0, &limit(6))
        .await
        .unwrap();
    ai
}

async fn answered(ai: &Arc<MacroAi<Local, TestClock>>, id: &str, space: &str) {
    let CallOutcome::Answered { body, units } = ai.call(request(id, 3)).await.unwrap() else {
        panic!("no answer")
    };
    assert_eq!(body, space.as_bytes());
    assert_eq!(units, Some(3));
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
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    };
    let installation = installation();
    let a = ready(&installation, A, service.clone()).await;
    let b = ready(&installation, B, service).await;
    answered(&a, "same-id", A).await;
    answered(&b, "same-id", B).await;
    assert!(matches!(
        a.call(request("same-id", 3)).await.unwrap(),
        CallOutcome::Replayed(_)
    ));
    assert!(
        a.withdraw(&command("close-test"))
            .await
            .unwrap()
            .service_confirmed
    );
    assert!(matches!(
        a.call(request("second", 3)).await,
        Err(MacroAiError::Withdrawn)
    ));
    answered(&b, "second", B).await;
    assert!(matches!(
        b.call(request("third", 3)).await,
        Err(MacroAiError::LimitReached { .. })
    ));
    assert_eq!(b.consumption().await.unwrap().unwrap().measured_units, 6);
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}
