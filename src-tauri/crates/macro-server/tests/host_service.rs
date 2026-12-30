//! `macro-server host` as systemd starts it, up to what needs the real accounts
//! of a machine. `dev/macro-server/package.test.ts` covers the rest.
#![cfg(target_os = "linux")]
#[allow(dead_code, reason = "not every target creates bare spaces")]
mod support;

use std::{
    fs::{self, File},
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::{
            net::{UnixListener, UnixStream},
            process::CommandExt,
        },
    },
    path::PathBuf,
    process::{Command, Output},
};
use support::{set_mode, Spaces, A as OWNER};

const CONFIG: &str = r#"{"v":1,"relayOrigin":"https://relay.example","retentionDays":30}"#;

struct Site(Spaces);

impl Site {
    /// Directories of `macro-server-setup`, before it records the space.
    fn new() -> Self {
        let site = Self(Spaces::new());
        set_mode(site.0.path(), 0o711);
        for (name, mode) in [
            ("host", 0o700),
            ("keys", 0o700),
            ("policy", 0o711),
            ("spaces", 0o711),
        ] {
            fs::create_dir(site.path(name)).unwrap();
            set_mode(&site.path(name), mode);
        }
        site.configure(CONFIG);
        site
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    fn configure(&self, contents: &str) {
        fs::write(self.path("host.json"), contents).unwrap();
        set_mode(&self.path("host.json"), 0o644);
    }

    fn record_owner(&self) {
        let record = self.path("host/owner-space");
        fs::write(&record, format!("prepared {OWNER}\n")).unwrap();
        set_mode(&record, 0o600);
    }

    fn listener(&self) -> OwnedFd {
        let path = self.path("host.sock");
        let _ = fs::remove_file(&path);
        UnixListener::bind(path).unwrap().into()
    }

    /// Start with `descriptor` as the first one, and the variables of systemd.
    fn start(&self, descriptor: &OwnedFd, variables: &str) -> Output {
        // Only the new process knows its PID.
        let script = format!("{variables} exec \"$0\" \"$@\"");
        let mut command = Command::new("sh");
        command
            .args(["-c", &script, env!("CARGO_BIN_EXE_macro-server"), "host"])
            .arg("--state")
            .arg(self.0.path())
            .arg("--config")
            .arg(self.path("host.json"))
            .env_remove("NOTIFY_SOCKET");
        let descriptor = descriptor.as_raw_fd();
        // SAFETY: only calls async-signal-safe functions, on descriptors that
        // outlive the start.
        unsafe {
            command.pre_exec(move || {
                let result = if descriptor == 3 {
                    libc::fcntl(3, libc::F_SETFD, 0)
                } else {
                    libc::dup2(descriptor, 3)
                };
                (result >= 0)
                    .then_some(())
                    .ok_or_else(std::io::Error::last_os_error)
            });
        }
        command.output().unwrap()
    }

    fn assert_refused(&self, code: i32, message: &str) {
        let output = self.start(&self.listener(), "LISTEN_PID=$$ LISTEN_FDS=1");
        assert_output(&output, code, message);
    }
}

fn assert_output(output: &Output, code: i32, message: &str) {
    let error = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(code), "{error}");
    assert!(error.contains(message), "{error}");
    assert!(output.stdout.is_empty());
}

#[test]
fn the_service_needs_exactly_the_listener_of_systemd() {
    let site = Site::new();
    site.record_owner();
    let message = "no listening socket was received";
    for variables in [
        "",
        "LISTEN_FDS=1",
        "LISTEN_PID=1 LISTEN_FDS=1",
        "LISTEN_PID=$$ LISTEN_FDS=0",
        "LISTEN_PID=$$ LISTEN_FDS=2",
    ] {
        assert_output(&site.start(&site.listener(), variables), 78, message);
    }
    let variables = "LISTEN_PID=$$ LISTEN_FDS=1";
    let (connected, _peer) = UnixStream::pair().unwrap();
    let file = File::open("/dev/null").unwrap();
    let network = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    for descriptor in [connected.into(), file.into(), network.into()] {
        assert_output(&site.start(&descriptor, variables), 78, message);
    }
    assert!(!site.path("host/host.db").exists());
}

#[test]
fn a_missing_or_doubtful_configuration_is_refused() {
    let site = Site::new();
    site.record_owner();
    for contents in [
        "",
        "{}",
        r#"{"v":2,"relayOrigin":"https://relay.example","retentionDays":30}"#,
        r#"{"v":1,"retentionDays":30}"#,
        r#"{"v":1,"relayOrigin":"https://relay.example"}"#,
        r#"{"v":1,"relayOrigin":"https://relay.example","retentionDays":0}"#,
        r#"{"v":1,"relayOrigin":"http://relay.example","retentionDays":30}"#,
        r#"{"v":1,"relayOrigin":"https://relay.example/","retentionDays":30}"#,
        r#"{"v":1,"relayOrigin":"https://relay.example","retentionDays":30,"uid":0}"#,
        &format!("{CONFIG}{}", " ".repeat(4096)),
    ] {
        site.configure(contents);
        site.assert_refused(78, "the configuration must only contain");
    }
    site.configure(CONFIG);
    set_mode(&site.path("host.json"), 0o664);
    site.assert_refused(78, "only root can change");
    fs::rename(site.path("host.json"), site.path("other.json")).unwrap();
    site.assert_refused(78, "configuration file is missing");
    std::os::unix::fs::symlink(site.path("other.json"), site.path("host.json")).unwrap();
    site.assert_refused(78, "configuration file is missing");
    assert!(!site.path("host/host.db").exists());
}

#[test]
fn a_missing_installation_or_account_and_a_busy_directory_are_reported() {
    let site = Site::new();
    site.assert_refused(78, "OWNER_NOT_PREPARED");
    assert!(!site.path("host/host.db").exists());

    // The Linux account of this space does not exist here.
    site.record_owner();
    site.assert_refused(78, "SPACE_RESOURCE_LOST");
    assert!(site.path("host/owner-space").exists());

    // As `macro-server-setup` does.
    let lock = File::open(site.path("host")).unwrap();
    lock.lock().unwrap();
    site.assert_refused(73, "HOST_LOCKED");
    drop(lock);
    fs::remove_dir(site.path("policy")).unwrap();
    site.assert_refused(78, "HOST_STATE_INVALID");
}

#[test]
fn the_options_are_required_once() {
    for arguments in [
        &["host"][..],
        &["host", "--state", "/a"],
        &["host", "--config", "/a"],
        &["host", "--state", "/a", "--config", "/b", "--state", "/c"],
        &["host", "--state", "/a", "--config", "/b", "--origin", "x"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
            .args(arguments)
            .output()
            .unwrap();
        assert_output(&output, 64, "usage: macro-server host");
    }
}
