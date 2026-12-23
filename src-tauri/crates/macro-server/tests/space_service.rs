//! The installed `space` command under a notification socket of systemd. The
//! service itself is tested in `src/connect/service/tests.rs`, with doubles that
//! this binary does not contain.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "also used by the policy tests")]
#[path = "support/installation.rs"]
mod installation;
#[allow(dead_code, reason = "a single space is enough here")]
mod support;

use installation::{with_owners, Installation};
use std::{fs, io::ErrorKind, os::unix::net::UnixDatagram, process::Command};
use support::{create_key, A};

#[test]
fn a_valid_space_without_a_qualified_composition_ends_with_69_and_is_never_ready() {
    let installation = Installation::new();
    let root = installation.create(A);
    let credentials = installation.path("credentials");
    fs::create_dir(&credentials).unwrap();
    create_key(&credentials);
    let socket = installation.path("notify.sock");
    let notifications = UnixDatagram::bind(&socket).unwrap();
    notifications.set_nonblocking(true).unwrap();
    // An open policy must not change the answer either.
    let open = format!(
        r#"{{"v":1,"spaceId":"{A}","revision":2,"kind":"owner","account":{{"relayOrigin":"https://relay.example","accountId":"account-demo"}},"admission":"open","reason":null}}"#
    );
    for policy in [None, Some(open)] {
        if let Some(policy) = policy {
            installation.write_policy(A, &policy);
        }
        let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
        command
            .args(["space", "--space-id", A, "--root"])
            .arg(&root)
            .env("CREDENTIALS_DIRECTORY", &credentials)
            .env("NOTIFY_SOCKET", &socket);
        let output = with_owners(command, &root).output().unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(69), "{error}");
        assert!(error.contains("not implemented"), "{error}");
        let silent = notifications.recv(&mut [0; 64]).unwrap_err();
        assert_eq!(silent.kind(), ErrorKind::WouldBlock);
    }
}
