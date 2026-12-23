//! The listener is real. The only UID available here is the one of the test, so
//! it is recorded as the UID of a guest.
#[allow(dead_code, reason = "shared with the integration tests")]
#[path = "../../../tests/host/machine.rs"]
mod machine;
use super::{is_known, Connections, CONNECTIONS_PER_UID};
use crate::{
    connect::{producer::Clock, session::RelayOrigin},
    host::{database, HostError, Kind, Peer, State},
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
async fn serving<T>(
    host: &mut TestHost,
    listener: &UnixListener,
    client: impl Future<Output = T>,
) -> T {
    let (stop, stopped) = oneshot::channel::<()>();
    let origin = origin();
    let service = host.serve_known(
        listener,
        &origin,
        &Now,
        async { drop(stopped.await) },
        |_| true,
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
    let service = host.serve_requests(&listener, &origin, &Now, pending());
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
