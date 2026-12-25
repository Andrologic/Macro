//! The installed `space` command under a notification socket of systemd, with its
//! real composition. No host answers here, so it never reaches a relay: the rest
//! of the service is tested in `src/connect/service/tests.rs`.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "also used by the policy tests")]
#[path = "support/installation.rs"]
mod installation;
#[allow(dead_code, reason = "a single space is enough here")]
mod support;

use installation::{is_unassociated, with_owners, Installation};
use macro_server::{
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::SpaceStore,
    vault::SpaceKey,
};
use std::{
    fs,
    io::{BufRead, BufReader, ErrorKind, Write},
    os::unix::net::UnixDatagram,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use support::{create_key, A};

/// Socket of the host, at the only place where the command looks for it.
const HOST: &str = "/run/macro-server/host.sock";

struct Service {
    installation: Installation,
    root: PathBuf,
    credentials: PathBuf,
    notifications: UnixDatagram,
}

impl Service {
    fn new() -> Self {
        let installation = Installation::new();
        let root = installation.create(A);
        let credentials = installation.path("credentials");
        fs::create_dir(&credentials).unwrap();
        create_key(&credentials);
        let notifications = UnixDatagram::bind(installation.path("notify.sock")).unwrap();
        notifications
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        Self {
            installation,
            root,
            credentials,
            notifications,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
        command
            .args(["space", "--space-id", A, "--root"])
            .arg(&self.root)
            .env("CREDENTIALS_DIRECTORY", &self.credentials)
            .env("NOTIFY_SOCKET", self.installation.path("notify.sock"));
        with_owners(command, &self.root)
    }

    fn open_policy(&self) {
        self.installation.write_policy(
            A,
            &format!(
                r#"{{"v":1,"spaceId":"{A}","revision":2,"kind":"owner","account":{{"relayOrigin":"https://relay.example","accountId":"account-demo"}},"admission":"open","reason":null}}"#
            ),
        );
    }

    /// Run a command that reads the code of a device.
    fn access(&self, words: &[&str], code: &str) -> (Option<i32>, String, String) {
        let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
        command
            .args([words[0], "--space-id", A, "--root"])
            .arg(&self.root)
            .args(&words[1..])
            .env("CREDENTIALS_DIRECTORY", &self.credentials);
        let mut child = with_owners(command, &self.root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // The command may refuse before it reads the code.
        let _ = child.stdin.take().unwrap().write_all(code.as_bytes());
        let output = child.wait_with_output().unwrap();
        let text = |bytes| String::from_utf8(bytes).unwrap();
        (
            output.status.code(),
            text(output.stdout),
            text(output.stderr),
        )
    }

    fn notified(&self) -> String {
        let mut message = [0; 256];
        let size = self.notifications.recv(&mut message).unwrap();
        String::from_utf8(message[..size].to_vec()).unwrap()
    }

    /// `STOPPING=1` may follow a refusal, but nothing may come before it.
    fn assert_never_ready(&self) {
        self.notifications.set_nonblocking(true).unwrap();
        let mut message = [0; 256];
        loop {
            match self.notifications.recv(&mut message) {
                Ok(size) => assert_eq!(&message[..size], b"STOPPING=1"),
                Err(error) => return assert_eq!(error.kind(), ErrorKind::WouldBlock),
            }
        }
    }
}

/// Bind the database to the account of the open policy, as an association does.
async fn associate(root: &Path, credentials: &Path) {
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(credentials).unwrap();
    let store = SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE server_space SET hold = 'none', relay_origin = 'https://relay.example',
         account_id = 'account-demo', instance_id = 'instance-synthetic',
         rights_validated_at_ms = 1",
    )
    .execute(store.pool())
    .await
    .unwrap();
    store.close().await;
    // SQLite may close its last connection a little later, with the lock.
    for _ in 0..1000 {
        let id = ServerSpaceId::parse(A).unwrap();
        let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
        if context.lock().is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the lock was never released");
}

#[test]
fn a_space_without_an_associated_owner_ends_with_78_and_is_never_ready() {
    let service = Service::new();
    for open in [false, true] {
        if open {
            // The policy alone does not associate the database.
            service.open_policy();
        }
        let output = service.command().output().unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(78), "{error}");
        assert_eq!(is_unassociated(Some(78), &error), !open, "{error}");
        assert_eq!(
            error.contains("the space is held until it is associated again"),
            open,
            "{error}"
        );
        service.assert_never_ready();
    }
}

#[tokio::test]
async fn an_associated_space_is_ready_waits_for_the_host_and_stops_on_request() {
    // A machine that runs Macro Server would answer for another space.
    assert!(!Path::new(HOST).exists(), "run this test without a host");
    let service = Service::new();
    associate(&service.root, &service.credentials).await;
    service.open_policy();
    let mut child = service.command().stderr(Stdio::piped()).spawn().unwrap();
    let ready = service.notified();
    let mut journal = BufReader::new(child.stderr.take().unwrap());
    let mut line = String::new();
    journal.read_line(&mut line).unwrap();
    // SAFETY: this child was not waited for yet, so its PID is still its own.
    let sent = unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    let status = child.wait().unwrap();
    assert!(ready.starts_with("READY=1\n"), "{ready}");
    assert!(ready.contains("Not connected to the relay."), "{ready}");
    assert!(line.contains("the host does not answer yet"), "{line}");
    assert_eq!(sent, 0);
    assert_eq!(status.code(), Some(0));
    assert!(service.notified().starts_with("STOPPING=1\n"));
}

/// Written by Desktop for `account-alice`, see `serverAccessCodes.test.ts`.
const DEVICE: &str = "macro-device-1:eyJhY2NvdW50X2lkIjoiYWNjb3VudC1hbGljZSIsImRldmljZV9pZCI6ImRldmljZS1uZXctMDEiLCJsYWJlbCI6IlBvcnRhYmxlIGTigJlBbGljZSIsInB1YmxpY19rZXkiOiJCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjIiwicmVsYXlfb3JpZ2luIjoiaHR0cHM6Ly9yZWxheS5leGFtcGxlIiwic2Vzc2lvbl9pZCI6InNlc3Npb24tbmV3LTAxIn0";

#[tokio::test]
async fn the_machine_gives_access_back_only_to_the_account_of_an_open_space() {
    let service = Service::new();
    associate(&service.root, &service.credentials).await;
    let policy = |account: &str, end: &str| {
        service.installation.write_policy(
            A,
            &format!(
                r#"{{"v":1,"spaceId":"{A}","revision":3,"kind":"owner","account":{{"relayOrigin":"https://relay.example","accountId":"{account}"}},{end}}}"#
            ),
        );
    };
    let open = r#""admission":"open","reason":null"#;
    let device = format!("{DEVICE}\n");
    // The code names another account than the one of the host.
    policy("account-demo", open);
    for words in [&["check-device"][..], &["authorize-device"]] {
        let (status, output, error) = service.access(words, &device);
        assert_eq!((status, output.as_str()), (Some(78), ""), "{error}");
        assert!(error.contains("uses another account"), "{error}");
    }
    // Neither a suspended nor a withdrawn space opens again.
    for reason in ["suspended", "retired"] {
        policy(
            "account-alice",
            &format!(r#""admission":"closed","reason":"{reason}""#),
        );
        for words in [&["check-device"][..], &["authorize-device"]] {
            let (status, output, error) = service.access(words, &device);
            assert_eq!((status, output.as_str()), (Some(78), ""), "{error}");
        }
    }
    policy("account-alice", open);
    let (status, output, error) = service.access(&["check-device"], "macro-device-1:broken");
    assert_eq!((status, output.as_str()), (Some(78), ""), "{error}");
    let (status, output, error) = service.access(&["check-device"], &device);
    assert_eq!(status, Some(0), "{error}");
    assert_eq!(output, "Portable d’Alice\n3fda 7faa 97ac e12a\n");

    // The database still names another account than the policy.
    let (status, output, error) = service.access(&["authorize-device"], &device);
    assert_eq!((status, output.as_str()), (Some(78), ""), "{error}");
    assert!(error.contains("on hold, suspended or withdrawn"), "{error}");
    record_alice(&service.root, &service.credentials).await;
    let (status, output, error) = service.access(&["authorize-device", "--revoke-others"], &device);
    assert_eq!(status, Some(0), "{error}");
    assert!(output.starts_with("macro-access-1:"), "{output}");
    let (_, again, _) = service.access(&["authorize-device"], &device);
    assert_eq!(again, output);
}

/// Bind the database to the synthetic association of the contract.
async fn record_alice(root: &Path, credentials: &Path) {
    let answer = include_str!("../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json");
    let answer: serde_json::Value = serde_json::from_str(answer).unwrap();
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let key = SpaceKey::from_credentials(credentials).unwrap();
    let store = SpaceStore::open(context.lock().unwrap(), key)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE server_space SET account_id = 'account-alice', instance_id = 'instance-alice-01'",
    )
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query("INSERT INTO server_connect_receipts (instance_id, operation_id, receipt_json) VALUES ('instance-alice-01', 'operation-associate-01', ?)")
        .bind(answer["result"]["receipt"].to_string())
        .execute(store.pool())
        .await
        .unwrap();
    store.close().await;
}
