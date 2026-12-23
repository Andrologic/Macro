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
        builder =
            builder.add_root_certificate(reqwest::Certificate::from_der(pair.cert.der()).unwrap());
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
        session,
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
    for invalid in [
        RelayRequest {
            session: Some(&grant),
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

/// Exercise the two independent implementations over a real local TLS socket.
#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn register_offer_against_bun_relay() {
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
    let (machine, _) = SigningKey::generate().unwrap();
    let (space, _) = SigningKey::generate().unwrap();
    let now = Wall.now();
    let mut offer = PendingOffer::new(json!({
        "association_id": "association-local",
        "machine": {"machine_id": "machine-local", "label": "Synthetic server",
            "signing_public_key": machine.public_key(), "platform": "ubuntu-24.04", "architecture": "aarch64"},
        "space": {"space_id": "space-local", "usage": "personal",
            "signing_public_key": space.public_key(), "encryption_public_key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE"},
        "issued_at": timestamp(now).unwrap(), "expires_at": timestamp(now + 600_000).unwrap()
    }), Secret::generate().unwrap()).unwrap();
    let wrong_key = register_offer(&client, &origin, &Wall, &offer, &machine, |_, _| {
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
        |subject, challenge| {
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
        |subject, challenge| {
            machine.sign(
                &Statement::MachineOffer(subject.clone()),
                &origin,
                challenge,
                Wall.now(),
            )
        },
    )
    .await;
    result.unwrap();
    use crate::connect::{message::Message, producer::open_session};
    let pipe = child.stdin.as_mut().unwrap();
    writeln!(pipe, "{}", offer.fragment()).unwrap();
    let request = Message::parse(next().as_bytes()).unwrap();
    offer.confirm(&request, Wall.now()).unwrap();
    writeln!(pipe, "accepted").unwrap();
    let response = Message::parse(next().as_bytes()).unwrap();
    let associated = offer.complete(&response, Wall.now()).unwrap();
    assert_eq!(next(), associated.binding().instance_id);
    let session = open_session(
        &client,
        &origin,
        &Wall,
        associated.binding(),
        &space,
        "generation-local",
    )
    .await
    .unwrap();
    assert!(!session.needs_renewal(Wall.now()));
    writeln!(pipe, "stop").unwrap();
    drop(client);
    assert!(child.wait().unwrap().success());
}
