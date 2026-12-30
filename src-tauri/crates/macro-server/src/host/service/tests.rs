//! The listener is real. The only UID available here is the one of the test, so
//! it is recorded as the UID of a guest.
#[allow(dead_code, reason = "shared with the integration tests")]
#[path = "../../../tests/host/machine.rs"]
mod machine;
mod relay;
use super::{is_known, Connections, CONNECTIONS_PER_UID, PURGE_PERIOD};
use crate::{
    connect::{canonical::encode_key, producer::Clock, session::RelayOrigin},
    host::{
        database, Host, HostError, HostedSpace, Kind, NoRelayProof, Peer, RelayVerifier, State,
    },
    identity::effective_uid,
    support,
};
use machine::*;
use serde_json::{json, Value};
use std::{
    future::{pending, Future},
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::oneshot,
    time::timeout,
};

/// Well below the three seconds left to a client for its request.
const PROMPT: Duration = Duration::from_millis(1500);
const SELF: &str = "{\"v\":1,\"op\":\"space.self\",\"operationId\":\"operation-self\"}\n";

struct Now;
impl Clock for Now {
    fn now(&self) -> i64 {
        1
    }
}

fn origin() -> RelayOrigin {
    RelayOrigin::parse("https://relay.example").unwrap()
}

/// Host where the test itself is a guest that is not associated yet.
async fn host_with_guest(machine: &Machine) -> TestHost {
    let mut host = machine.ready().await;
    let id = machine::space_id(support::B);
    let uid = effective_uid();
    machine.system().adopt(&id, uid);
    let account = account(BOB);
    database::insert_space(&mut host.db, &id, Kind::Guest, uid, Some(&account), 1)
        .await
        .unwrap();
    host.resume(1).await.unwrap();
    assert_eq!(
        host.own_space(Peer(uid)).await.unwrap().state,
        State::Associating
    );
    host
}

fn listen(machine: &Machine) -> (UnixListener, PathBuf) {
    let path = machine.path("host.sock");
    (UnixListener::bind(&path).unwrap(), path)
}

/// Serve while `client` runs, then stop.
async fn serving<V: RelayVerifier, T>(
    host: &mut Host<FakeSystem, V>,
    listener: &UnixListener,
    client: impl Future<Output = T>,
) -> T {
    serving_with(host, listener, &origin(), client).await
}

/// Same, for a host configured with this relay.
async fn serving_with<V: RelayVerifier, T>(
    host: &mut Host<FakeSystem, V>,
    listener: &UnixListener,
    origin: &RelayOrigin,
    client: impl Future<Output = T>,
) -> T {
    let (stop, stopped) = oneshot::channel::<()>();
    let service = host.serve_known(
        listener,
        origin,
        &Now,
        async { drop(stopped.await) },
        (|_| true, PURGE_PERIOD),
        |_, error| panic!("{error:?}"),
    );
    let (served, result) = tokio::join!(service, async {
        let result = client.await;
        drop(stop);
        result
    });
    served.unwrap();
    result
}

/// Restart after a clean stop. Another test may start a process meanwhile, which
/// holds a copy of the lock until it executes its program.
async fn restarted(machine: &Machine, now: i64) -> TestHost {
    let started = Instant::now();
    loop {
        match machine.open(now).await {
            Err(HostError::Locked) if started.elapsed() < PROMPT => {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            opened => {
                let mut host = opened.unwrap();
                assert!(host.resume(now).await.unwrap().is_empty());
                return host;
            }
        }
    }
}

/// Read one line only: the end of a refused connection may be a reset, when the
/// host did not read the request.
async fn read(stream: &mut UnixStream) -> Value {
    let mut answer = String::new();
    timeout(PROMPT, BufReader::new(stream).read_line(&mut answer))
        .await
        .expect("the host is blocked")
        .unwrap();
    serde_json::from_str(&answer).unwrap()
}

async fn ask(path: &PathBuf, request: &str) -> Value {
    let mut stream = UnixStream::connect(path).await.unwrap();
    // A refusal may come before the request.
    let _ = stream.write_all(request.as_bytes()).await;
    read(&mut stream).await
}

#[tokio::test]
async fn silent_clients_delay_nobody_and_are_limited() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    serving(&mut host, &listener, async {
        let mut silent = Vec::new();
        for _ in 1..CONNECTIONS_PER_UID {
            let mut stream = UnixStream::connect(&path).await.unwrap();
            stream.write_all(b"{\"v\":1,").await.unwrap();
            silent.push(stream);
        }
        for _ in 0..3 {
            assert_eq!(ask(&path, SELF).await["result"]["spaceId"], support::B);
        }
        silent.push(UnixStream::connect(&path).await.unwrap());
        // Nothing is sent: a refused client may leave without being read.
        let mut refused = UnixStream::connect(&path).await.unwrap();
        assert_eq!(read(&mut refused).await, json!({"v":1,"code":"HOST_BUSY"}));

        // A client that leaves gives its place back.
        silent.truncate(1);
        let started = Instant::now();
        while ask(&path, SELF).await.get("code").is_some() {
            assert!(started.elapsed() < PROMPT);
        }
        // The last one is closed after its deadline.
        let mut rest = Vec::new();
        timeout(Duration::from_secs(5), silent[0].read_to_end(&mut rest))
            .await
            .unwrap()
            .ok();
        assert!(rest.is_empty());
    })
    .await;
}

#[tokio::test]
async fn an_unknown_account_is_refused_before_anything_is_read() {
    let machine = Machine::new();
    let mut host = machine.resumed(0).await;
    let (listener, path) = listen(&machine);
    // The public entry point: the UID of the tests is not one of a space.
    assert!(!is_known(effective_uid()) || effective_uid() == 0);
    let origin = origin();
    let service = host.serve_requests(&listener, &origin, &Now, pending(), |_, _| {});
    let client = async {
        let mut stream = UnixStream::connect(&path).await.unwrap();
        read(&mut stream).await
    };
    tokio::select! {
        _ = service => panic!("the service stopped"),
        answer = client => assert_eq!(answer, json!({"v":1,"code":"FORBIDDEN"})),
    }
    for (uid, expected) in [(0, true), (69_999, false), (70_000, true), (80_000, false)] {
        assert_eq!(is_known(uid), expected);
    }
}

#[tokio::test]
async fn a_binding_survives_a_lost_client_and_a_restart() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    let bind = format!(
        "{{\"v\":1,\"op\":\"space.bind\",\"operationId\":\"operation-bind\",\
         \"accountId\":\"{BOB}\",\"instanceId\":\"instance-bob\"}}\n"
    );
    serving(&mut host, &listener, async {
        let mut lost = UnixStream::connect(&path).await.unwrap();
        lost.write_all(bind.as_bytes()).await.unwrap();
        drop(lost);
        let started = Instant::now();
        while ask(&path, SELF).await["result"]["state"] != "active" {
            assert!(started.elapsed() < PROMPT, "the binding was cancelled");
        }
    })
    .await;
    host.close().await.unwrap();

    // The socket belongs to systemd: this client connects while no host runs.
    let mut waiting = UnixStream::connect(&path).await.unwrap();
    waiting.write_all(bind.as_bytes()).await.unwrap();
    let mut host = restarted(&machine, 2).await;
    let answer = serving(&mut host, &listener, read(&mut waiting)).await;
    assert_eq!(
        answer,
        json!({"v":1,"operationId":"operation-bind",
               "result":{"spaceId":support::B,"instanceId":"instance-bob"}})
    );
}

fn bind_request(instance: &str) -> String {
    let request = json!({"v":1, "op":"space.bind", "operationId":"operation-bind",
        "accountId":BOB, "instanceId":instance});
    format!("{request}\n")
}

fn replace_request(account_id: &str, instance: &str, proof: &[u8]) -> String {
    let request = json!({"v":1, "op":"space.replace", "operationId":"operation-replace",
        "accountId":account_id, "instanceId":instance, "proof":encode_key(proof)});
    format!("{request}\n")
}

fn replaced_by(instance: &str) -> Value {
    json!({"v":1, "operationId":"operation-replace",
           "result":{"spaceId":support::B, "instanceId":instance}})
}

fn refused(code: &str) -> Value {
    json!({"v":1, "code":code})
}

/// Associate the space of the test through its socket.
async fn associated(host: &mut TestHost, listener: &UnixListener, path: &PathBuf) -> HostedSpace {
    let request = bind_request("instance-bob");
    let answer = serving(host, listener, ask(path, &request)).await;
    assert_eq!(answer["result"]["instanceId"], "instance-bob");
    host.own_space(Peer(effective_uid())).await.unwrap()
}

#[tokio::test]
async fn a_replacement_needs_its_proof_and_only_changes_the_calling_space() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    let (former, new) = ("instance-bob", "instance-bob-2");

    // Even with its proof, a replacement is not a first association.
    let unbound = host.own_space(Peer(effective_uid())).await.unwrap();
    let early = replacement_proof(&host, &unbound, former, new);
    let request = replace_request(BOB, new, &early);
    let answer = serving(&mut host, &listener, ask(&path, &request)).await;
    assert_eq!(answer, refused("SPACE_IDENTITY_MISMATCH"));

    let bob = associated(&mut host, &listener, &path).await;
    let alice = machine.guest(&mut host, ALICE).await;
    let others = machine.snapshot_without(&bob);
    let before = machine.snapshot();
    let valid = replacement_proof(&host, &bob, former, new);
    let mut refusals = vec![
        // Without a proof, another instance is refused as before.
        (bind_request(new), "SPACE_IDENTITY_MISMATCH"),
        (
            replace_request(ALICE, new, &valid),
            "SPACE_IDENTITY_MISMATCH",
        ),
        (replace_request(BOB, "short", &valid), "INVALID_REQUEST"),
        (replace_request(BOB, new, b""), "INVALID_REQUEST"),
        // Attested, but already the instance of another space.
        (
            replace_request(
                BOB,
                "instance-alice",
                &replacement_proof(&host, &bob, former, "instance-alice"),
            ),
            "SPACE_IDENTITY_MISMATCH",
        ),
    ];
    for proof in [
        b"revoked".to_vec(),
        replacement_proof(&host, &bob, former, "instance-bob-3"),
        replacement_proof(&host, &bob, "instance-old", new),
        replacement_proof(&host, &alice, former, new),
    ] {
        refusals.push((replace_request(BOB, new, &proof), "PROOF_REFUSED"));
    }
    serving(&mut host, &listener, async {
        for (request, code) in &refusals {
            assert_eq!(ask(&path, request).await, refused(code), "{request}");
        }
    })
    .await;
    assert_same(&machine.snapshot(), &before);
    assert_eq!(host.own_space(Peer(bob.uid)).await.unwrap(), bob);

    let request = replace_request(BOB, new, &valid);
    let answer = serving(&mut host, &listener, ask(&path, &request)).await;
    assert_eq!(answer, replaced_by(new));
    let replaced = host.own_space(Peer(bob.uid)).await.unwrap();
    assert_eq!(replaced.revision, bob.revision + 1);
    machine.assert_live(&replaced, "open", None);

    // The former instance does not come back, even with the proof it had.
    serving(&mut host, &listener, async {
        let late = ask(&path, &bind_request(former)).await;
        assert_eq!(late, refused("SPACE_IDENTITY_MISMATCH"));
        let late = ask(&path, &replace_request(BOB, former, &valid)).await;
        assert_eq!(late, refused("PROOF_REFUSED"));
    })
    .await;
    assert_eq!(host.own_space(Peer(bob.uid)).await.unwrap(), replaced);
    assert_eq!(host.own_space(Peer(alice.uid)).await.unwrap(), alice);
    assert_same(&machine.snapshot_without(&bob), &others);
}

#[tokio::test]
async fn a_replacement_survives_a_failure_a_lost_client_and_a_restart() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    let bob = associated(&mut host, &listener, &path).await;
    let new = "instance-bob-2";
    let proof = replacement_proof(&host, &bob, "instance-bob", new);
    let request = replace_request(BOB, new, &proof);

    // The machine fails before the commit: the same request is sent again.
    machine.fail_at(0, false);
    let answer = serving(&mut host, &listener, ask(&path, &request)).await;
    assert!(machine.failed());
    assert_eq!(answer, refused("HOST_SYSTEM_FAILED"));
    assert_eq!(host.own_space(Peer(bob.uid)).await.unwrap(), bob);

    serving(&mut host, &listener, async {
        let mut lost = UnixStream::connect(&path).await.unwrap();
        lost.write_all(request.as_bytes()).await.unwrap();
        drop(lost);
        let started = Instant::now();
        while ask(&path, SELF).await["result"]["instanceId"] != new {
            assert!(started.elapsed() < PROMPT, "the replacement was cancelled");
        }
    })
    .await;
    let replaced = host.own_space(Peer(bob.uid)).await.unwrap();
    assert_eq!(replaced.revision, bob.revision + 1);
    host.close().await.unwrap();

    // Sent again while no host runs, then as a plain binding.
    let mut waiting = UnixStream::connect(&path).await.unwrap();
    waiting.write_all(request.as_bytes()).await.unwrap();
    let mut host = restarted(&machine, 2).await;
    let answer = serving(&mut host, &listener, read(&mut waiting)).await;
    assert_eq!(answer, replaced_by(new));
    let answer = serving(&mut host, &listener, ask(&path, &bind_request(new))).await;
    assert_eq!(answer["result"]["instanceId"], new);
    assert_eq!(host.own_space(Peer(bob.uid)).await.unwrap(), replaced);
}

/// Verifier of the real service.
#[tokio::test]
async fn without_a_relay_verifier_the_socket_replaces_nothing() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    let bob = associated(&mut host, &listener, &path).await;
    let new = "instance-bob-2";
    let proof = replacement_proof(&host, &bob, "instance-bob", new);
    host.close().await.unwrap();

    let started = Instant::now();
    let mut host = loop {
        let opened = Host::open(machine.base(), machine.system(), NoRelayProof, RETENTION, 2);
        match opened.await {
            Err(HostError::Locked) if started.elapsed() < PROMPT => {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            opened => break opened.unwrap(),
        }
    };
    let before = machine.snapshot();
    serving(&mut host, &listener, async {
        for proof in [&proof[..], b"active", b"{\"revoked\":true}"] {
            let answer = ask(&path, &replace_request(BOB, new, proof)).await;
            assert_eq!(answer, refused("PROOF_REFUSED"));
        }
        // The association itself keeps working.
        let answer = ask(&path, &bind_request("instance-bob")).await;
        assert_eq!(answer["result"]["instanceId"], "instance-bob");
    })
    .await;
    assert_eq!(host.own_space(Peer(bob.uid)).await.unwrap(), bob);
    let policy = machine.policy(support::B);
    assert_eq!(policy["revision"], bob.revision);
    assert_same(&machine.snapshot(), &before);
}

#[tokio::test]
async fn a_stop_does_not_wait_for_a_silent_client() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    let started = Instant::now();
    let mut silent = serving(&mut host, &listener, async {
        let silent = UnixStream::connect(&path).await.unwrap();
        ask(&path, SELF).await;
        silent
    })
    .await;
    assert!(started.elapsed() < PROMPT);
    assert_eq!(silent.read(&mut [0; 8]).await.unwrap(), 0);
    host.close().await.unwrap();
    // The lock is free for the next start.
    restarted(&machine, 2).await;
}

/// The clock of the host only moves when the test says so.
struct Later(std::cell::Cell<i64>);
impl Clock for Later {
    fn now(&self) -> i64 {
        self.0.get()
    }
}

#[tokio::test]
async fn a_deleted_account_is_withdrawn_by_its_space_then_purged_while_the_host_runs() {
    let machine = Machine::new();
    let mut host = host_with_guest(&machine).await;
    let (listener, path) = listen(&machine);
    associated(&mut host, &listener, &path).await;
    let request = |reason: &str, instance: &str| {
        let request = json!({"v":1, "op":"space.retire", "operationId":"operation-retire",
            "reason":reason, "accountId":BOB, "instanceId":instance});
        format!("{request}\n")
    };
    let root = machine.root(support::B);
    let clock = Later(1.into());
    let (stop, stopped) = oneshot::channel::<()>();
    let origin = origin();
    let service = host.serve_known(
        &listener,
        &origin,
        &clock,
        async { drop(stopped.await) },
        (|_| true, Duration::from_millis(20)),
        |_, error| panic!("{error:?}"),
    );
    let client = async {
        for (reason, instance, code) in [
            ("instanceRevoked", "instance-bob", "INVALID_REQUEST"),
            ("accountDeleted", "instance-old", "SPACE_IDENTITY_MISMATCH"),
        ] {
            let answer = ask(&path, &request(reason, instance)).await;
            assert_eq!(answer, refused(code));
        }
        assert_eq!(ask(&path, SELF).await["result"]["state"], "active");
        let answer = ask(&path, &request("accountDeleted", "instance-bob")).await;
        assert_eq!(
            answer["result"],
            json!({"spaceId":support::B, "state":"retired", "purgeAfterMs":1 + RETENTION})
        );
        assert_eq!(ask(&path, SELF).await, refused("FORBIDDEN"));
        clock.0.set(RETENTION);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(root.exists());
        clock.0.set(1 + RETENTION);
        let started = Instant::now();
        while root.exists() {
            assert!(started.elapsed() < PROMPT, "nothing was purged");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        drop(stop);
    };
    let (served, ()) = tokio::join!(service, client);
    served.unwrap();
    assert!(machine.running(support::A));
}

#[test]
fn one_account_cannot_take_the_connections_of_another() {
    let connections = Connections::default();
    let mut slots: Vec<_> = (0..CONNECTIONS_PER_UID)
        .map(|_| connections.admit(70_000).unwrap())
        .collect();
    assert!(connections.admit(70_000).is_none());
    assert!(connections.admit(70_001).is_some());
    slots.pop();
    assert!(connections.admit(70_000).is_some());
    drop(slots);
    assert!(connections.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_active_owner_signs_only_a_replacement_for_its_current_instance() {
    use crate::connect::session::{verify, Challenge, OfferSubject, Statement};
    use crate::host::ReplacementVerifier;
    let machine = Machine::new();
    machine.ready().await.close().await.unwrap();
    let relay = ReplacementVerifier::new(Some(encode_key(&[5; 32]))).unwrap();
    let mut host = Host::open(machine.base(), machine.system(), relay, RETENTION, 1)
        .await
        .unwrap();
    let owner = Peer(OWNER_UID);
    let subject = OfferSubject {
        association_id: "association-demo".into(),
        offer_sha256: "d".repeat(64),
        machine_id: host.machine_id().into(),
        space_id: support::A.into(),
    };
    let challenge = Challenge {
        contract: crate::connect::CONTRACT.into(),
        challenge_id: "challenge-test".into(),
        nonce: encode_key(&[3; 32]),
        issued_at: "2026-01-01T00:00:00.000Z".into(),
        expires_at: "2026-01-01T00:01:00.000Z".into(),
    };
    let now = crate::connect::canonical::millis(&challenge.issued_at).unwrap();
    for previous in [None, Some("instance-other")] {
        assert!(host
            .sign_for(owner, &origin(), &subject, &challenge, now, previous)
            .await
            .is_err());
    }
    let old = "instance-olive";
    let signature = host
        .sign_for(owner, &origin(), &subject, &challenge, now, Some(old))
        .await
        .unwrap();
    let key = host.machine_public_key().await.unwrap();
    let bytes = |statement: Statement| statement.bytes(&origin(), &challenge).unwrap();
    verify(
        &key,
        &bytes(Statement::ReplacementOffer(subject.clone(), old.into())),
        &signature,
    )
    .unwrap();
    assert!(verify(&key, &bytes(Statement::MachineOffer(subject)), &signature).is_err());
}
