//! Runs the real binary as an ordinary user, on synthetic spaces.
#![cfg(target_os = "linux")]
mod support;

use std::{
    ffi::OsStr,
    fs,
    os::unix::{ffi::OsStrExt, fs::symlink},
    process::Command,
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
    // Only the two synthetic directories: no lock, database or marker.
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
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
    set_mode(&a, 0o750);
    let (code, error) = run(A, &a);
    assert_eq!(code, Some(78));
    assert!(error.contains("SPACE_ROOT_INVALID"));
}
