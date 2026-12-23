//! Runs the real binary as an ordinary user, on synthetic spaces.
#![cfg(target_os = "linux")]
mod support;

use macro_server::identity::{effective_uid, ServerSpaceId, SpaceContext};
use std::{
    ffi::OsStr,
    fs,
    os::unix::{
        ffi::OsStrExt,
        fs::{symlink, MetadataExt},
    },
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use support::*;

/// Return the exit code and the error output. Standard output stays empty.
fn run(id: impl AsRef<OsStr>, root: impl AsRef<OsStr>) -> (Option<i32>, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_macro-server"))
        .args(["space", "--space-id"])
        .arg(id)
        .arg("--root")
        .arg(root)
        // Neither a session nor a home directory may be needed.
        .env_clear()
        .current_dir("/")
        .output()
        .unwrap();
    assert!(output.stdout.is_empty());
    (
        output.status.code(),
        String::from_utf8(output.stderr).unwrap(),
    )
}

#[test]
fn a_valid_context_is_opened_without_claiming_a_running_service() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let (code, error) = run(A, &root);
    assert_eq!(code, Some(69));
    assert!(error.contains(&format!("the context of space {A} is valid")));
    assert!(error.contains("not implemented"));
    // The empty lock is the only addition: no database or marker.
    assert_eq!(fs::read_dir(&root).unwrap().count(), 3);
    let lock = fs::metadata(root.join("space.lock")).unwrap();
    assert_eq!((lock.len(), lock.mode() & 0o7777), (0, 0o600));
    for name in ["data", "config"] {
        assert_eq!(fs::read_dir(root.join(name)).unwrap().count(), 0);
    }
}

#[test]
fn invalid_spaces_stop_with_the_code_that_prevents_a_restart() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    let link = spaces.path().join("alias");
    symlink(spaces.path(), &link).unwrap();
    for (id, root, expected) in [
        (OsStr::new("instance-demo"), &a, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::from_bytes(b"\xff"), &a, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::new(A), &b, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::new(A), &link.join(A), "SPACE_ROOT_INVALID"),
    ] {
        let (code, error) = run(id, root);
        assert_eq!(code, Some(78), "{error}");
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains(spaces.path().to_str().unwrap()), "{error}");
    }
    for root in [&a, &b] {
        assert!(!root.join("space.lock").exists());
    }
    set_mode(&a, 0o750);
    let (code, error) = run(A, &a);
    assert_eq!(code, Some(78));
    assert!(error.contains("SPACE_ROOT_INVALID"));
}

const HELD_ROOT: &str = "MACRO_SERVER_TEST_HELD_ROOT";

/// Not a check by itself: the next test runs it in a process it can kill.
#[test]
fn hold_the_lock_when_asked() {
    let Some(root) = std::env::var_os(HELD_ROOT) else {
        return;
    };
    let id = ServerSpaceId::parse(A).unwrap();
    let _locked = SpaceContext::open(id, root.clone().into(), effective_uid())
        .unwrap()
        .lock()
        .unwrap();
    fs::write(std::path::Path::new(&root).join("data/held"), "").unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

#[test]
fn a_second_process_is_refused_until_the_first_one_is_killed() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    let mut holder = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "hold_the_lock_when_asked"])
        .env(HELD_ROOT, &a)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while !a.join("data/held").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let refused = run(A, &a);
    let other = run(B, &b);
    // `kill` sends SIGKILL, so the holder cannot release anything itself.
    holder.kill().unwrap();
    holder.wait().unwrap();

    assert_eq!(refused.0, Some(73), "{}", refused.1);
    assert!(refused.1.contains("SPACE_LOCKED"));
    assert_eq!(other.0, Some(69), "{}", other.1);
    assert_eq!(run(A, &a).0, Some(69));
}
