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
    io::{BufRead, BufReader, ErrorKind},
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
