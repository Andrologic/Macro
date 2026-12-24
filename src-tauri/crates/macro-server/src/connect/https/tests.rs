use crate::connect::{hpke::Suite, test_hpke as hpke};
#[path = "../../../tests/support/elicitation.rs"]
mod elicitation;
#[path = "../../../tests/support/provider.rs"]
mod provider;
mod question;
mod renewal;

// The test harness owns main. Handle only Argentic's confined reader child here.
#[used]
#[link_section = ".init_array"]
static READ_CONTENT: extern "C" fn() = {
    extern "C" fn dispatch() {
        use argentic_runtime::content_io::file_helper;
        if std::env::args_os()
            .nth(1)
            .is_some_and(|arg| arg == file_helper::HELPER_ARGUMENT)
        {
            std::process::exit(file_helper::initialize().ok().flatten().unwrap_or(1));
        }
    }
    dispatch
};
#[path = "../../../tests/support/report.rs"]
mod report;
use super::*;
use crate::connect::{
    session::{Secret, ServiceSession, SessionGrant, SessionSubject},
    transport::{negotiate, Route, PREFIX},
    CONTRACT,
};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection, StreamOwned};
use serde_json::json;
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::Arc,
    thread,
};

fn session() -> ServiceSession {
    let subject = SessionSubject {
        account_id: "account-demo".into(),
        instance_id: "instance-demo".into(),
        space_id: "space-demo".into(),
        producer_generation: "generation-demo".into(),
    };
    let grant: SessionGrant = serde_json::from_value(json!({
        "contract": CONTRACT, "account_id": subject.account_id, "instance_id": subject.instance_id,
        "producer_generation": subject.producer_generation, "session_token": Secret::generate().unwrap().expose(),
        "issued_at": "2026-01-01T00:00:00Z", "expires_at": "2026-01-01T01:00:00Z"
    })).unwrap();
    ServiceSession::admit(&grant, &subject, 0, 0).unwrap()
}

fn trust_directory() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn pem(cert: &rcgen::Certificate) -> String {
    let encoded = crate::connect::canonical::encode_base64(cert.der());
    format!("-----BEGIN CERTIFICATE-----\n{encoded}\n-----END CERTIFICATE-----\n")
}

#[test]
fn private_relay_authorities_must_be_managed_by_the_host() {
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
    };
    let dir = trust_directory();
    let path = dir.path().join("relay-ca.pem");
    let owner = crate::identity::effective_uid();
    let load = || relay_trust(Client::builder(), &path, owner);
    assert!(load().is_ok());
    fs::write(&path, b"not a certificate").unwrap();
    assert!(load().is_err());
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    fs::write(&path, pem(&cert.cert)).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(load().is_ok());
    assert!(relay_trust(Client::builder(), &path, owner ^ 1).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
    assert!(load().is_err());
    fs::rename(&path, dir.path().join("other.pem")).unwrap();
    symlink("other.pem", &path).unwrap();
    assert!(load().is_err());
}

// Only the test client trusts this ephemeral certificate.
async fn exchange(
    response: Vec<u8>,
    trusted: bool,
    session: Option<&ServiceSession>,
) -> Result<RelayReply, TransportError> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin =
        RelayOrigin::parse(&format!("https://{}", listener.local_addr().unwrap())).unwrap();
    let pair = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let mut builder = Client::builder();
    if trusted {
        let dir = trust_directory();
        let path = dir.path().join("relay-ca.pem");
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(&path, pem(&pair.cert)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        builder = relay_trust(builder, &path, crate::identity::effective_uid()).unwrap();
    }
    let client = HttpsRelay::build(origin.clone(), builder).unwrap();
    let config =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![pair.cert.der().clone()],
                PrivatePkcs8KeyDer::from(pair.signing_key.serialize_der()).into(),
            )
            .unwrap();
    let expected = session.cloned();
    let server = thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let tls = ServerConnection::new(Arc::new(config)).unwrap();
        let mut stream = StreamOwned::new(tls, socket);
        let mut data = Vec::new();
        let mut buffer = [0; 2048];
        loop {
            let count = stream.read(&mut buffer);
            if !trusted {
                assert!(!matches!(count, Ok(n) if n > 0));
                return;
            }
            let n = count.unwrap();
            assert!(n > 0);
            data.extend_from_slice(&buffer[..n]);
            if data.ends_with(if expected.is_some() {
                b"\r\n\r\n{}"
            } else {
                b"\r\n\r\n"
            }) {
                break;
            }
        }
        let message = std::str::from_utf8(&data).unwrap();
        if let Some(session) = expected {
            assert!(message.starts_with(&format!(
                "POST {PREFIX}/instances/instance-demo/messages HTTP/1.1"
            )));
            assert!(message
                .lines()
                .any(|line| line == format!("authorization: Bearer {}", session.token().expose())));
        } else {
            assert!(message.starts_with(&format!("GET {PREFIX} HTTP/1.1")));
            assert!(!message.to_ascii_lowercase().contains("authorization:"));
        }
        let _ = stream.write_all(&response);
        let _ = stream.flush();
    });
    let request = RelayRequest {
        origin: &origin,
        session: session.map(crate::connect::transport::Credential::Instance),
        route: if session.is_some() {
            Route::Message {
                instance: "instance-demo",
            }
        } else {
            Route::Support
        },
        body: if session.is_some() { b"{}" } else { b"" },
    };
    let reply = client.send(request).await;
    server.join().unwrap();
    reply
}

#[tokio::test]
async fn negotiates_over_tls_and_authenticates_only_session_routes() {
    let body = json!({"contracts":[CONTRACT]}).to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    negotiate(&exchange(response.into_bytes(), true, None).await.unwrap()).unwrap();
    let response = b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n".to_vec();
    assert_eq!(
        exchange(response, true, Some(&session()))
            .await
            .unwrap()
            .status,
        401
    );
}

#[tokio::test]
async fn refuses_untrusted_certificates_before_sending_a_session() {
    assert_eq!(
        exchange(vec![], false, Some(&session())).await.err(),
        Some(Offline)
    );
}

#[tokio::test]
async fn treats_redirects_truncation_and_oversize_responses_as_uncertain() {
    for response in [
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n"
            .to_owned(),
        "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}".to_owned(),
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
            BODY_BYTES + 1
        ),
        format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            BODY_BYTES + 1,
            "x".repeat(BODY_BYTES + 1)
        ),
    ] {
        assert_eq!(
            exchange(response.into_bytes(), true, Some(&session()))
                .await
                .err(),
            Some(Interrupted)
        );
    }
}

#[tokio::test]
async fn rejects_another_origin_and_mismatched_session_before_connecting() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin =
        RelayOrigin::parse(&format!("https://{}", listener.local_addr().unwrap())).unwrap();
    let other = RelayOrigin::parse("https://relay.example.test").unwrap();
    let client = HttpsRelay::new(origin.clone()).unwrap();
    let request = RelayRequest {
        origin: &origin,
        session: None,
        route: Route::Support,
        body: &[],
    };
    let grant = session();
    let offer_token = Secret::generate().unwrap();
    use crate::connect::transport::Credential;
    for invalid in [
        RelayRequest {
            route: Route::OfferPoll {
                association: "association-test",
            },
            session: Some(Credential::Instance(&grant)),
            ..request
        },
        RelayRequest {
            route: Route::Poll {
                instance: "instance-demo",
            },
            session: Some(Credential::Offer(&offer_token)),
            ..request
        },
        RelayRequest {
            session: Some(crate::connect::transport::Credential::Instance(&grant)),
            ..request
        },
        RelayRequest {
            route: Route::Message {
                instance: "instance-demo",
            },
            ..request
        },
        RelayRequest {
            body: b"{}",
            ..request
        },
        RelayRequest {
            route: Route::OfferRegister,
            body: &vec![0; BODY_BYTES + 1],
            ..request
        },
    ] {
        assert_eq!(client.send(invalid).await.err(), Some(Offline));
    }
    let different = HttpsRelay::new(other).unwrap();
    assert_eq!(different.send(request).await.err(), Some(Offline));
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

async fn configure_owner_models(store: &crate::store::SpaceStore) {
    use crate::{
        connections::{
            access::{PersonalProvider, PersonalSettings, Protocol},
            providers::{ModelDeclaration, ProviderDeclaration},
            Operation, WriteReason,
        },
        host::Kind,
    };
    let mut providers = Vec::new();
    for (name, host) in [("demo", "models"), ("second", "other")] {
        let declaration = ProviderDeclaration {
            connection_id: format!("conn_{name}"),
            provider_id: format!("provider-{name}"),
            destination: format!("https://{host}.example.test/v1"),
            models: vec![ModelDeclaration {
                name: format!("{name}/model"),
                model_id: "model".into(),
                efforts: vec![],
            }],
            local_network: false,
        };
        let operation = Operation {
            id: format!("write-key-{name}"),
            actor: "actor_demo".into(),
            params_sha256: declaration.binding_sha256(),
        };
        let receipt = store
            .write_secret(
                &operation,
                &declaration.connection(0),
                WriteReason::Reconnection,
                format!("fixture-{name}").as_bytes(),
            )
            .await
            .unwrap();
        assert!(receipt.succeeded);
        providers.push(PersonalProvider {
            declaration,
            protocol: Protocol::ChatCompletions,
        });
    }
    PersonalSettings::save(
        store,
        Kind::Owner,
        0,
        providers,
        Some("second/model".into()),
    )
    .await
    .unwrap();
}

// A test machine queries the relay directly over pinned TLS. The installed
// host has no network access and cannot trust an answer forwarded by a space.
async fn machine_state(
    elapsed: i64,
    client: &Client,
    origin: &str,
    key: &ring::signature::Ed25519KeyPair,
    subject: serde_json::Value,
) -> serde_json::Value {
    use crate::connect::{
        canonical::{canonical_json, encode_key, millis, text},
        session::Challenge,
    };
    let path = format!("{origin}{PREFIX}/machines/machine-local/state");
    let post = |url: String, body: serde_json::Value| async move {
        let response = client
            .post(url)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body.to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        serde_json::from_slice::<serde_json::Value>(&response.bytes().await.unwrap()).unwrap()
    };
    let challenge: Challenge = serde_json::from_value(
        post(format!("{path}/challenges"), json!({"contract":CONTRACT})).await,
    )
    .unwrap();
    let now = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            + elapsed
    };
    challenge.check(now()).unwrap();
    let bytes = canonical_json(&json!({"domain":"macro-server-1/machine-state-proof",
        "value":{"relay_origin":origin, "challenge":challenge,"subject":subject}}))
    .unwrap();
    let response = post(
        path,
        json!({"contract":CONTRACT, "challenge_id":challenge.challenge_id, "subject":subject,
        "signature":encode_key(key.sign(bytes.as_bytes()).as_ref())}),
    )
    .await;
    challenge.check(now()).unwrap();
    assert_eq!(response.as_object().unwrap().len(), 5);
    assert_eq!(response["contract"], CONTRACT);
    assert_eq!(response["challenge_id"], challenge.challenge_id);
    assert_eq!(response["subject"], subject);
    let observed = millis(text(&response["observed_at"])).unwrap();
    assert!((millis(&challenge.issued_at).unwrap()..=now()).contains(&observed));
    response["result"].clone()
}

/// Exercise the two independent implementations over a real local TLS socket.
#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn register_offer_against_bun_relay() {
    assert_eq!(
        argentic_runtime::content_io::file_helper::initialize().unwrap(),
        None
    );
    for case in [
        Report::Manual,
        Report::Cancelled,
        Report::Reviewed,
        Report::Questioned,
        Report::Elicited,
        Report::Scheduled,
    ] {
        exercise_publication(case).await;
    }
}

enum Report {
    Manual,
    Cancelled,
    Reviewed,
    Questioned,
    Elicited,
    Scheduled,
}

async fn exercise_publication(case: Report) {
    let expects_default = matches!(case, Report::Scheduled);
    let question = matches!(case, Report::Questioned);
    let elicitation = matches!(case, Report::Elicited);
    let cancel = matches!(case, Report::Cancelled) || question;
    let approval = matches!(case, Report::Reviewed);
    let archive = match case {
        Report::Reviewed => report::reviewed(),
        Report::Scheduled => report::archive_for(json!({})),
        _ => report::archive(),
    };
    use crate::connect::{
        association::PendingOffer,
        canonical::timestamp,
        producer::{register_offer, Clock},
        session::{SigningKey, Statement},
    };
    use std::{
        io::{BufRead, BufReader},
        process::{Command, Stdio},
        time::{SystemTime, UNIX_EPOCH},
    };
    #[derive(Clone)]
    struct Wall;
    impl Clock for Wall {
        fn now(&self) -> i64 {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64
        }
    }

    let mut child = Command::new("bun")
        .current_dir(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../dev/macro-server/relay"
        ))
        .arg("association.ts")
        .args(expects_default.then_some("--space-rights"))
        .args(cancel.then_some("--stop-run"))
        .args(question.then_some("--question"))
        .args(elicitation.then_some("--elicitation"))
        .args(approval.then_some("--approval"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next = || lines.next().unwrap().unwrap();
    let line = next();
    let (url, pem): (String, String) = serde_json::from_str(&line).unwrap();
    let origin = RelayOrigin::parse(&url).unwrap();
    let builder = Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes()).unwrap());
    let client = HttpsRelay::build(origin.clone(), builder).unwrap();
    let (machine, document) = SigningKey::generate().unwrap();
    let test_key = ring::signature::Ed25519KeyPair::from_pkcs8(&document).unwrap();
    drop(document);
    let state_client = client.client.clone();
    let now = Wall.now();
    use crate::connect::{
        association_store::tests::{installed_space, restart_owner},
        canonical::{decode_base64, encode_base64, sealed_associated_data, text},
        keys,
        message::Message,
        operation::Capability,
        producer::{Instance, Producer, Step},
        sealed::{check_envelope, check_opened, Peers, SealedSuite, SUITE},
        store::SpaceInstanceStore,
    };
    let device = hpke::Suite::generate().unwrap();
    let server = Suite::generate().unwrap();
    let (_spaces, store) = installed_space().await;
    let space = keys::initialize(&store, &server.export().unwrap())
        .await
        .unwrap();
    assert!(keys::initialize(&store, &server.export().unwrap())
        .await
        .is_err());
    let mut offer = PendingOffer::new(json!({
        "association_id": "association-local",
        "machine": {"machine_id": "machine-local", "label": "Synthetic server",
            "signing_public_key": machine.public_key(), "platform": "ubuntu-24.04", "architecture": "aarch64"},
        "space": {"space_id": crate::support::A, "usage": "personal",
            "signing_public_key": space.public_key(), "encryption_public_key": server.public_key()},
        "issued_at": timestamp(now).unwrap(), "expires_at": timestamp(now + 600_000).unwrap()
    }), Secret::generate().unwrap()).unwrap();
    let wrong_key = register_offer(&client, &origin, &Wall, &offer, &machine, async |_, _| {
        panic!("a different space must not request a machine proof")
    })
    .await;
    assert_eq!(wrong_key.unwrap_err().as_str(), "identity_mismatch");
    let wrong_domain = register_offer(
        &client,
        &origin,
        &Wall,
        &offer,
        &space,
        async |subject, challenge| {
            machine.sign(
                &Statement::SpaceOffer(subject.clone()),
                &origin,
                challenge,
                Wall.now(),
            )
        },
    )
    .await;
    assert_eq!(wrong_domain.unwrap_err().as_str(), "unauthorized");
    let result = register_offer(
        &client,
        &origin,
        &Wall,
        &offer,
        &space,
        async |subject, challenge| {
            machine.sign(
                &Statement::MachineOffer(subject.clone()),
                &origin,
                challenge,
                Wall.now(),
            )
        },
    )
    .await;
    let channel = result.unwrap();
    let pipe = child.stdin.as_mut().unwrap();
    writeln!(pipe, "{}", offer.fragment()).unwrap();
    writeln!(pipe, "{}", device.public_key()).unwrap();
    let associated = channel
        .poll(&client, &mut offer, &Wall)
        .await
        .unwrap()
        .unwrap();
    drop(channel);
    let instance_id = associated.binding().instance_id.clone();
    let actor = associated.receipt().actor.clone();
    drop((offer, space, server));
    configure_owner_models(&store).await;
    let store = restart_owner(store, &origin, &associated, Wall.now()).await;
    drop(associated);
    let (instance_store, recovered) = SpaceInstanceStore::resume(&store, &origin, &instance_id)
        .await
        .unwrap();
    let binding = &recovered;
    let mut wrong = recovered.clone();
    wrong.instance_encryption_public_key = device.public_key().to_owned();
    assert!(keys::load(&store, Some(&wrong), Suite::import)
        .await
        .is_err());
    let (space, server) = keys::load(&store, Some(binding), Suite::import)
        .await
        .unwrap();
    use crate::{
        connect::{publications::SpacePublications, schedules::SpaceSchedules},
        connections::{access::PersonalModels, providers::ProviderCatalog},
        deployment::Launches,
        deployment::{AgentCapability, ModelAccess, Publications},
        host::Kind,
    };
    let store = Arc::new(store);
    let policy = crate::policy::PolicyGate::for_local_owner(&store, &origin, &binding.account_id);
    {
        let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
        let admission = policy.admit(&mut tx).await.unwrap();
        tx.commit().await.unwrap();
        admission.confirm().unwrap();
    }
    let (models, settings) = PersonalModels::restore(store.clone(), Kind::Owner)
        .await
        .unwrap();
    assert_eq!(settings.default_model(), Some("second/model"));
    let declarations = models.declarations().unwrap();
    assert_eq!(declarations.len(), 2);
    let inspector = ProviderCatalog::open(&store, Kind::Owner, &declarations)
        .await
        .unwrap()
        .with_default_model(settings.default_model())
        .inspector()
        .with_entry_reviews(true);
    // The relay and producer advance together. The planner then runs offline.
    // TLS still uses real time.
    use std::sync::atomic::{AtomicI64, Ordering};
    #[derive(Clone)]
    struct PlannerClock(Arc<AtomicI64>);
    impl Clock for PlannerClock {
        fn now(&self) -> i64 {
            self.0.load(Ordering::Relaxed).max(Wall.now())
        }
    }
    let deadline = Arc::new(AtomicI64::new(0));
    // Keep the host declarations and admission checks. Only the model transport
    // is replaced, so no request can reach an external provider.
    use crate::{connections::providers::ProviderDeclaration, deployment::ApprovedModel};
    use argentic_runtime::{harness::ArgenticAdapter030, persistence::Result as EngineResult};
    struct LocalModels(PersonalModels, String, bool);
    impl ModelAccess for LocalModels {
        fn declarations(&self) -> EngineResult<Vec<ProviderDeclaration>> {
            self.0.declarations()
        }
        fn default_model(&self) -> EngineResult<Option<String>> {
            self.0.default_model()
        }
        fn adapter(&self, approved: &[ApprovedModel]) -> EngineResult<Arc<ArgenticAdapter030>> {
            self.0.adapter(approved)?;
            assert_eq!(approved.len(), 1);
            let (prefix, host) = if self.2 {
                ("second", "other")
            } else {
                ("demo", "models")
            };
            assert_eq!(approved[0].name, format!("{prefix}/model"));
            assert_eq!(
                approved[0].approved.provider_id,
                format!("provider-{prefix}")
            );
            assert_eq!(
                approved[0].approved.destination,
                format!("https://{host}.example.test/v1")
            );
            assert_eq!(approved[0].host_default, self.2);
            let mut config = json!({"providers":{(prefix):{"protocol":"chat-completions",
                "baseUrl":self.1,"models":["model"]}}});
            if approved[0].host_default {
                config["defaultModel"] = json!(approved[0].name);
            }
            ArgenticAdapter030::new(serde_json::from_value(config).unwrap()).map(Arc::new)
        }
    }
    let provider = if cancel {
        provider::Provider::start(|_| None)
    } else {
        provider::Provider::working()
    };
    let (mut launches, _) = Launches::open_with_entry_reviews(
        store.clone(),
        LocalModels(models, provider.base_url.clone(), expects_default),
        PlannerClock(deadline.clone()),
        [AgentCapability::Models, AgentCapability::PrivateFiles].into(),
        true,
    )
    .await
    .unwrap();
    Arc::get_mut(&mut launches).unwrap().set_test_policy(policy);
    let manual =
        crate::connect::launches::SpaceLaunches::new(launches.clone(), instance_store.clone());
    let controls =
        crate::connect::controls::SpaceControls::new(launches.clone(), instance_store.clone());
    let calendar = elicitation.then(elicitation::QuestionServer::start);
    let elicited = Arc::new(std::sync::OnceLock::new());
    let controls = question::Controls {
        inner: controls,
        store: store.clone(),
        run: elicited.clone(),
    };
    let schedules = SpaceSchedules::new(launches.clone(), instance_store.clone());
    let publications = Publications::open(
        store.clone(),
        inspector,
        Wall,
        [AgentCapability::Models, AgentCapability::PrivateFiles].into(),
    )
    .await
    .unwrap();
    let service = SpacePublications::new(Arc::new(publications), instance_store.clone());
    let inventory = crate::connect::inventory::SpaceInventory::new(
        store.clone(),
        instance_store.clone(),
        Wall,
        "Synthetic server",
    )
    .unwrap();
    #[derive(Clone)]
    struct RelayClock(Arc<AtomicI64>);
    impl Clock for RelayClock {
        fn now(&self) -> i64 {
            Wall.now() + self.0.load(Ordering::Relaxed)
        }
    }
    let elapsed = Arc::new(AtomicI64::new(0));
    let producer = Producer::new(
        client,
        instance_store,
        RelayClock(elapsed.clone()),
        Instance {
            origin,
            binding: binding.clone(),
            signing_key: space,
            suite: server,
            producer_generation: "generation-local".into(),
            enabled: [
                Capability::Rights,
                Capability::Publication,
                Capability::Mandates,
                Capability::Receipts,
                Capability::Schedules,
                Capability::Launch,
                Capability::Inventory,
                Capability::Stop,
                Capability::Decisions,
            ]
            .into_iter()
            .collect(),
        },
    )
    .unwrap();
    let mut producer = producer
        .with_inventory(inventory)
        .unwrap()
        .with_publications(service)
        .unwrap()
        .with_launches(manual)
        .unwrap()
        .with_schedules(schedules)
        .unwrap()
        .with_controls(controls)
        .unwrap();
    let mut operations = vec![
        "rights.read",
        "capabilities.read",
        "publication.begin",
        "publication.chunk",
        "publication.chunk",
        "publication.prepare",
        "publication.confirm",
        "operation.read",
        "mandate.read",
        "schedule.create",
        "operation.read",
        "run.launch",
        "operation.read",
        "inventory.read",
        "mandate.read",
    ];
    if question {
        // Operate refreshes the inventory after reading a rejected receipt.
        operations.extend([
            "question.answer",
            "operation.read",
            "inventory.read",
            "mandate.read",
        ]);
    }
    if elicitation {
        operations.extend([
            "question.answer",
            "operation.read",
            "inventory.read",
            "mandate.read",
        ]);
    }
    if cancel {
        operations.extend(["run.stop", "operation.read"]);
    } else if approval {
        operations.extend(["approval.resolve", "operation.read"]);
    }
    let (stop, receiver) = tokio::sync::watch::channel(false);
    let (answered, mut replies) = tokio::sync::mpsc::unbounded_channel();
    let mut remaining = operations.len();
    let resident = producer.run_with_launches(
        &launches,
        receiver,
        |outcome| {
            if outcome == Ok(Step::Idle) {
                return;
            }
            assert_eq!(outcome.unwrap(), Step::Answered);
            answered.send(()).unwrap();
            remaining -= 1;
            if remaining == 0 {
                stop.send(true).unwrap();
            }
        },
        |tick| {
            assert!(
                tick.failures.is_empty() && tick.settled.is_empty() && tick.refused.is_empty(),
                "{tick:?}"
            );
        },
    );
    let desktop = async {
        let mut await_end = false;
        let mut open_question = question;
        for operation in operations {
            if operation == "publication.begin" {
                writeln!(pipe, "{}", encode_base64(&archive)).unwrap();
            }
            // Stop only after the model receives the first request. The test
            // provider holds it open until the engine cancels the run.
            if operation == "inventory.read" && approval {
                tokio::time::timeout(std::time::Duration::from_secs(15), async {
                    while !sqlx::query_scalar::<_, bool>(
                        "SELECT EXISTS(SELECT 1 FROM engine_flow030_human_requests WHERE kind='approval' AND resolution_json IS NULL)"
                    ).fetch_one(store.pool()).await.unwrap() {
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                }).await.unwrap();
                assert!(provider.requests().is_empty());
            } else if operation == "inventory.read" && cancel {
                tokio::time::timeout(std::time::Duration::from_secs(15), async {
                    while provider.requests().is_empty() {
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                if open_question {
                    tokio::time::timeout(
                        std::time::Duration::from_secs(15),
                        question::open(store.pool()),
                    )
                    .await
                    .expect("the engine did not record the question in time");
                    open_question = false;
                }
            } else if operation == "inventory.read" || await_end {
                tokio::time::timeout(std::time::Duration::from_secs(15), async {
                    loop {
                        // Only the resident planner records the end of the run.
                        let open: i64 = sqlx::query_scalar(
                            "SELECT count(*) FROM server_runs WHERE ended_at_ms IS NULL",
                        )
                        .fetch_one(store.pool())
                        .await
                        .unwrap();
                        if open == 0 {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                // The published report is over. The next inventory waits for the
                // end of this run, hence for the answer.
                if let Some(server) = calendar.as_ref().filter(|_| elicited.get().is_none()) {
                    let run = question::elicit(store.pool(), server).await;
                    assert!(elicited.set(run).is_ok());
                }
            }
            await_end = matches!(operation, "run.stop" | "approval.resolve");
            let request = Message::parse(next().as_bytes()).unwrap();
            assert_eq!(request.value()["operation"], operation);
            let mut envelope = json!({
                "contract": CONTRACT, "type":"sealed", "direction":"request",
                "request_id":request.value()["request_id"], "account_id":actor.account_id,
                "session_id":actor.session_id, "device_id":actor.device_id,
                "instance_id":binding.instance_id, "operation":operation,
                "expires_at":timestamp(Wall.now()+60_000).unwrap(), "suite":SUITE,
                "sender_public_key":device.public_key(),
                "recipient_public_key":binding.instance_encryption_public_key,
            });
            let (enc, body) = device
                .seal(
                    &binding.instance_encryption_public_key,
                    &sealed_associated_data(&envelope).unwrap(),
                    &request.to_bytes().unwrap(),
                )
                .unwrap();
            envelope["encapsulated_key"] = enc.into();
            envelope["ciphertext"] = encode_base64(&body).into();
            writeln!(pipe, "{envelope}").unwrap();
            replies.recv().await.unwrap();
            let reply = Message::parse(next().as_bytes()).unwrap();
            let peers = Peers {
                device: &actor,
                binding,
                device_key: device.public_key(),
                now: Wall.now(),
            };
            check_envelope(&reply, peers).unwrap();
            let fields = reply.value();
            let clear = device
                .open(
                    &binding.instance_encryption_public_key,
                    text(&fields["encapsulated_key"]),
                    &sealed_associated_data(fields).unwrap(),
                    &decode_base64(text(&fields["ciphertext"])).unwrap(),
                )
                .unwrap();
            let answer = Message::parse(&clear).unwrap();
            check_opened(&reply, &answer, peers).unwrap();
            request.validate_exchange(&answer).unwrap();
            writeln!(pipe, "{}", answer.value()).unwrap();
        }
        assert_eq!(next(), "offline");
    };
    let (result, ()) = tokio::join!(resident, desktop);
    result.unwrap();
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM server_deployments WHERE state='enabled'),
                (SELECT count(*) FROM server_runs),
                (SELECT count(*) FROM server_schedules)",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(counts, (1, if elicitation { 2 } else { 1 }, 1));
    let applied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM server_operations o JOIN server_runs r
         ON r.operation_id = o.operation_id AND r.system_id = json_extract(o.receipt_json, '$.result.run_id')
         WHERE o.kind = 'run.launch' AND o.state = 'succeeded' AND r.ended_at_ms IS NOT NULL",
    ).fetch_one(store.pool()).await.unwrap();
    assert_eq!(applied, 1);
    let verdicts: Vec<String> =
        sqlx::query_scalar("SELECT json_extract(state_json, '$.verdict') FROM engine_flow030_runs")
            .fetch_all(store.pool())
            .await
            .unwrap();
    if question {
        question::check_rejection(store.pool()).await;
    }
    if let (Some(run), Some(server)) = (elicited.get(), &calendar) {
        question::check_acceptance(store.pool(), run, server).await;
        run.close().await;
    }
    if cancel {
        assert_eq!(verdicts, ["cancelled"]);
        assert_eq!(provider.requests().len(), 1);
        let stops: i64 =
            sqlx::query_scalar("SELECT count(*) FROM engine_flow030_system_stop_requests")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(stops, 1);
    } else {
        let runs = if elicitation { 2 } else { 1 };
        assert_eq!(verdicts, vec!["succeeded"; runs]);
        assert_eq!(provider.requests().len(), 2);
    }
    // A new HTTPS session renews the active mandate only through validation.
    // The legacy response gives no evidence about the rights of the space.
    let validation = async || {
        sqlx::query_as::<_, (String, i64)>(
            "SELECT validated_at, rights_validated_at_ms FROM server_mandates CROSS JOIN server_space",
        ).fetch_one(store.pool()).await.unwrap()
    };
    let before = validation().await;
    const HOUR: i64 = 3_600_000;
    if expects_default {
        writeln!(pipe, "advance").unwrap();
        assert_eq!(next(), "advanced");
        elapsed.store(23 * HOUR, Ordering::Relaxed);
    }
    producer.connect().await.unwrap();
    assert_eq!(validation().await, before);
    let (end, receiver) = tokio::sync::watch::channel(false);
    let renewal = producer.run(receiver, |outcome| {
        assert_eq!(outcome, Ok(Step::Idle));
        end.send(true).unwrap();
    });
    tokio::time::timeout(std::time::Duration::from_secs(30), renewal)
        .await
        .unwrap()
        .unwrap();
    let after_renewal = validation().await;
    assert!(after_renewal.0 > before.0);
    if expects_default {
        assert!(after_renewal.1 >= before.1 + 23 * HOUR);
    } else {
        assert_eq!(after_renewal.1, before.1);
    }

    // The resident planner stopped. Reopen it before advancing to the deadline.
    let mut planner = launches.planner().unwrap();
    drop(launches);
    let receipts: Vec<i64> = sqlx::query_scalar(
        "SELECT a.next_at_ms FROM server_operations o JOIN server_schedules s
         ON json_extract(o.receipt_json, '$.result.schedule_id') = s.schedule_id
         JOIN architect_launch_schedules a ON a.id = s.schedule_id
         WHERE o.kind = 'schedule.create' AND o.state = 'succeeded' AND o.target_id = s.deployment_id
           AND json_extract(o.receipt_json, '$.result.first_at_ms') = a.next_at_ms",
    ).fetch_all(store.pool()).await.unwrap();
    assert_eq!(receipts.len(), 1);
    let initial = planner.tick().await;
    assert!(
        initial.failures.is_empty() && initial.refused.is_empty() && initial.settled.is_empty(),
        "{initial:?}"
    );
    // With the default provider exercise a full departure without the producer.
    // The other scenario revokes before the first deadline.
    let mut due = receipts[0];
    if expects_default {
        assert!(due > before.1 + 24 * HOUR && due < after_renewal.1 + 24 * HOUR);
        deadline.store(due, Ordering::Relaxed);
        let tick = planner.tick().await;
        assert!(
            tick.failures.is_empty() && tick.refused.is_empty(),
            "{tick:?}"
        );
        assert!(
            matches!(tick.settled.as_slice(),
                [(occurrence, macro_engine::schedule::Outcome::Started { .. })] if occurrence.due_at_ms == due
            ),
            "{tick:?}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                let again = planner.tick().await;
                assert!(
                    again.failures.is_empty()
                        && again.refused.is_empty()
                        && again.settled.is_empty(),
                    "{again:?}"
                );
                let ended: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM server_runs WHERE ended_at_ms IS NOT NULL",
                )
                .fetch_one(store.pool())
                .await
                .unwrap();
                if ended == 2 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let succeeded: i64 = sqlx::query_scalar("SELECT count(*) FROM engine_flow030_runs WHERE json_extract(state_json, '$.verdict') = 'succeeded'")
            .fetch_one(store.pool()).await.unwrap();
        assert_eq!(succeeded, 2);
        assert_eq!(provider.requests().len(), 4);
        due = sqlx::query_scalar("SELECT next_at_ms FROM architect_launch_schedules")
            .fetch_one(store.pool())
            .await
            .unwrap();
        assert!(due > receipts[0]);
    }
    writeln!(pipe, "revoke").unwrap();
    assert_eq!(next(), binding.instance_id);
    // The device revoked the only mandate while the producer was stopped.
    producer.connect().await.unwrap();
    assert_eq!(producer.sync_revocations().await.unwrap(), 1);
    let status: String = sqlx::query_scalar("SELECT mandate FROM server_deployments")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(status, "revoked");
    assert_eq!(validation().await, after_renewal);
    writeln!(pipe, "read").unwrap();
    assert_eq!(next(), "pending");
    drop(producer);
    deadline.store(due, Ordering::Relaxed);
    let tick = planner.tick().await;
    assert!(
        tick.failures.is_empty() && tick.settled.is_empty(),
        "{tick:?}"
    );
    assert_eq!(tick.refused.len(), 1, "{tick:?}");
    assert_eq!(tick.refused[0].refusal.code(), "mandate_revoked");
    let retry = planner.tick().await;
    assert!(
        retry.failures.is_empty() && retry.refused.is_empty() && retry.settled.is_empty(),
        "{retry:?}"
    );
    let runs: i64 = sqlx::query_scalar("SELECT count(*) FROM server_runs")
        .fetch_one(store.pool())
        .await
        .unwrap();
    let expected = if expects_default || elicitation { 2 } else { 1 };
    assert_eq!(runs, expected);
    drop((planner, elicited));
    // The old producer applied the revocation but did not acknowledge it.
    // Close every handle, then let a fresh producer confirm it over HTTPS.
    use crate::connect::{
        association_store::tests::restart,
        personal::{HostSettings, PersonalSpace},
    };
    let store = Arc::new(restart(Arc::try_unwrap(store).ok().unwrap()).await);
    let origin = RelayOrigin::parse(&url).unwrap();
    let policy = crate::policy::PolicyGate::for_local_owner(&store, &origin, &binding.account_id);
    let transport = HttpsRelay {
        origin: origin.clone(),
        client: state_client.clone(),
    };
    let settings = HostSettings {
        owner: crate::connect::host_client::ActiveOwner::from_host(
            store.space().context().space_id(),
            json!({"machineId":binding.machine_id,"publicKey":binding.machine_signing_public_key,
                   "spaceId":binding.space_id,"kind":"owner","state":"active",
                   "instanceId":binding.instance_id,"relayOrigin":origin.as_str()}),
        )
        .unwrap(),
        server_label: "Synthetic server".into(),
        enabled: [
            Capability::Rights,
            Capability::Mandates,
            Capability::Receipts,
            Capability::Inventory,
            Capability::Launch,
            Capability::Schedules,
            Capability::Publication,
            Capability::Stop,
        ]
        .into(),
        qualified: [AgentCapability::Models, AgentCapability::PrivateFiles].into(),
    };
    let enabled = settings.enabled.clone();
    let (space, startup) = PersonalSpace::reopen_under(
        policy,
        store.clone(),
        settings,
        transport,
        RelayClock(elapsed.clone()),
        Suite::import,
    )
    .await
    .unwrap();
    assert_eq!(space.capabilities(), &enabled);
    assert!(
        !startup.on_hold
            && startup.interrupted_runs.is_empty()
            && startup.uncertain_operations.is_empty()
            && startup.started_operations.is_empty()
    );
    let (stop, receiver) = tokio::sync::watch::channel(false);
    let run = space.run(
        receiver,
        |outcome| {
            assert_eq!(outcome, Ok(Step::Idle));
            stop.send(true).unwrap();
        },
        |tick| {
            assert!(
                tick.failures.is_empty() && tick.refused.is_empty() && tick.settled.is_empty(),
                "{tick:?}"
            )
        },
    );
    tokio::time::timeout(std::time::Duration::from_secs(30), run)
        .await
        .unwrap()
        .unwrap();
    let after: i64 = sqlx::query_scalar("SELECT count(*) FROM server_runs")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(after, runs);
    Arc::try_unwrap(store).ok().unwrap().close().await;
    writeln!(pipe, "stop").unwrap();
    assert_eq!(next(), "accepted");
    let state = |kind| {
        machine_state(
            elapsed.load(Ordering::Relaxed),
            &state_client,
            &url,
            &test_key,
            kind,
        )
    };
    let authorization = json!({"kind":"guest.authorization", "machine_id":binding.machine_id});
    assert_eq!(
        state(authorization.clone()).await,
        json!({"authorization":"active"})
    );
    let invitation = state(
        json!({"kind":"invitation.acceptance", "machine_id":binding.machine_id,
        "account_id":"guest-local","invitation_id":"invitation-local"}),
    )
    .await;
    assert_eq!(invitation.as_object().unwrap().len(), 1);
    assert!(crate::connect::canonical::millis(text(&invitation["accepted_at"])).is_ok());
    writeln!(pipe, "withdraw").unwrap();
    assert_eq!(next(), "withdrawn");
    assert_eq!(
        state(authorization).await,
        json!({"authorization":"withdrawn"})
    );
    writeln!(pipe, "done").unwrap();
    assert!(child.wait().unwrap().success());
}

#[tokio::test]
async fn pending_offer_reuses_both_keys_and_never_replaces_an_unreadable_pair() {
    use crate::{
        connect::{association_store::tests::new_space, keys, sealed::SealedSuite},
        store::ConnectSecret,
    };
    let (_spaces, _, store) = new_space().await;
    let suite = hpke::Suite::generate().unwrap();
    let signing = keys::initialize(&store, &suite.export().unwrap())
        .await
        .unwrap();
    let other = hpke::Suite::generate().unwrap();
    assert!(keys::initialize(&store, &other.export().unwrap())
        .await
        .is_err());
    let (recovered, encryption) = keys::load(&store, None, hpke::Suite::import).await.unwrap();
    assert_eq!(signing.public_key(), recovered.public_key());
    assert_eq!(suite.public_key(), encryption.public_key());
    store
        .set_connect_secret(ConnectSecret::InstanceKey, Some(b"bad format"))
        .await
        .unwrap();
    assert!(keys::load(&store, None, hpke::Suite::import).await.is_err());
    assert!(keys::initialize(&store, &suite.export().unwrap())
        .await
        .is_err());
    store.close().await;
}
