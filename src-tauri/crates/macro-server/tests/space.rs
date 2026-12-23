//! Runs the real binary as an ordinary user, on synthetic spaces.
#![cfg(target_os = "linux")]
mod support;

use macro_server::identity::{effective_uid, ServerSpaceId, SpaceContext};
use std::{
    ffi::OsStr,
    fs,
    io::{Read, Write},
    os::fd::AsRawFd,
    os::unix::{
        ffi::OsStrExt,
        fs::{symlink, MetadataExt},
    },
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use support::*;

/// Run with the key next to the root, as systemd would provide it.
fn run(id: impl AsRef<OsStr>, root: impl AsRef<Path>) -> (Option<i32>, String) {
    let credentials = root.as_ref().parent().unwrap();
    create_key(credentials);
    run_with(id, root.as_ref(), Some(credentials))
}

/// Return the exit code and the error output. Standard output stays empty.
fn run_with(
    id: impl AsRef<OsStr>,
    root: &Path,
    credentials: Option<&Path>,
) -> (Option<i32>, String) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
    command
        .args(["space", "--space-id"])
        .arg(id)
        .arg("--root")
        .arg(root)
        // Neither a session nor a home directory may be needed.
        .env_clear()
        .current_dir("/");
    if let Some(credentials) = credentials {
        command.env("CREDENTIALS_DIRECTORY", credentials);
    }
    let output = command.output().unwrap();
    assert!(output.stdout.is_empty());
    (
        output.status.code(),
        String::from_utf8(output.stderr).unwrap(),
    )
}

/// Names and modes of everything below a directory.
fn tree(directory: &Path) -> Vec<(String, u32)> {
    let mut found = Vec::new();
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let metadata = path.symlink_metadata().unwrap();
        let name = path.file_name().unwrap().to_str().unwrap().to_owned();
        found.push((name.clone(), metadata.mode() & 0o7777));
        if metadata.is_dir() {
            let below = tree(&path).into_iter();
            found.extend(below.map(|(below, mode)| (format!("{name}/{below}"), mode)));
        }
    }
    found.sort();
    found
}

#[test]
fn a_valid_space_is_opened_twice_without_claiming_a_running_service() {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    for _ in 0..2 {
        let (code, error) = run(A, &root);
        assert_eq!(code, Some(69), "{error}");
        assert!(error.contains(&format!("the storage of space {A} is valid")));
        assert!(error.contains("not implemented"));
        // A clean stop leaves no journal and an unused vault leaves no file.
        let expected = [
            ("config", 0o700),
            ("connect", 0o700),
            ("data", 0o700),
            ("data/macro.db", 0o600),
            ("space.lock", 0o600),
            ("vault", 0o700),
        ];
        assert_eq!(
            tree(&root),
            expected.map(|(name, mode)| (name.into(), mode))
        );
    }
}

#[test]
fn a_space_without_its_key_or_with_a_foreign_database_stops() {
    let spaces = Spaces::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    for credentials in [None, Some(a.as_path())] {
        let (code, error) = run_with(A, &a, credentials);
        assert_eq!(code, Some(78));
        assert!(error.contains("VAULT_UNAVAILABLE"), "{error}");
        assert!(!a.join("data/macro.db").exists());
    }
    assert_eq!(run(B, &b).0, Some(69));
    fs::copy(b.join("data/macro.db"), a.join("data/macro.db")).unwrap();
    let (code, error) = run(A, &a);
    assert_eq!(code, Some(78));
    assert!(error.contains("SPACE_IDENTITY_MISMATCH"), "{error}");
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
    fs::write(Path::new(&root).join("data/held"), "").unwrap();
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

#[test]
fn the_lock_is_held_until_the_diagnostic_is_written() {
    let spaces = Spaces::new();
    let a = spaces.create(A);
    create_key(spaces.path());
    // A full pipe stops the process on its final message, after the storage was
    // closed.
    let (mut reader, mut writer) = std::io::pipe().unwrap();
    // SAFETY: resizes a pipe owned by this test.
    let size = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) };
    assert!(size > 0);
    writer.write_all(&vec![b'.'; size as usize]).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_macro-server"))
        .args(["space", "--space-id", A, "--root"])
        .arg(&a)
        .env_clear()
        .env("CREDENTIALS_DIRECTORY", spaces.path())
        .stderr(writer)
        .spawn()
        .unwrap();
    // The last SQLite connection removes the journal when it closes.
    let deadline = Instant::now() + Duration::from_secs(20);
    let closed = || a.join("vault").exists() && !a.join("data/macro.db-wal").exists();
    while !closed() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(closed());
    std::thread::sleep(Duration::from_millis(200));
    assert!(child.try_wait().unwrap().is_none());
    assert_eq!(run(A, &a).0, Some(73));

    let mut output = String::new();
    reader.read_to_string(&mut output).unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(69));
    assert!(output.contains("the storage of space"));
    assert_eq!(run(A, &a).0, Some(69));
}
