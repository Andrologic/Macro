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
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
    time::{Duration, Instant},
};
use support::*;

/// `state/spaces/<SpaceId>` and `state/policy/<SpaceId>.json`, as installed.
///
/// The server only trusts files of `root`, which these tests cannot create. The
/// program under test is the ordinary one: `support/owners.c`, loaded in its
/// process, reports the recorded owners. Every other property is real.
struct Installation {
    state: Spaces,
    spaces: PathBuf,
}

impl Installation {
    fn new() -> Self {
        let state = Spaces::new();
        for name in ["owners", "policy", "spaces"] {
            fs::create_dir(state.path().join(name)).unwrap();
        }
        let spaces = state.path().join("spaces");
        let installation = Self { state, spaces };
        for path in [installation.state.path(), &installation.path("policy")] {
            set_mode(path, 0o711);
            installation.set_owner(path, 0, 0);
        }
        installation
    }

    fn path(&self, name: &str) -> PathBuf {
        self.state.path().join(name)
    }

    /// Directory of the roots.
    fn spaces(&self) -> &Path {
        &self.spaces
    }

    fn policy(&self, id: &str) -> PathBuf {
        self.path(&format!("policy/{id}.json"))
    }

    /// Create a root and the policy that the installation gives to its owner.
    fn create(&self, id: &str) -> PathBuf {
        let root = self.spaces.join(id);
        fs::rename(self.state.create(id), &root).unwrap();
        self.write_policy(id, &closed_policy(id, "associationRequired"));
        root
    }

    fn write_policy(&self, id: &str, contents: &str) {
        let path = self.policy(id);
        fs::write(&path, contents).unwrap();
        set_mode(&path, 0o640);
        self.set_owner(&path, 0, effective_uid());
    }

    fn set_owner(&self, path: &Path, uid: u32, gid: u32) {
        let inode = path.symlink_metadata().unwrap().ino();
        fs::write(
            self.path(&format!("owners/{inode}")),
            format!("{uid}:{gid}"),
        )
        .unwrap();
    }
}

fn closed_policy(id: &str, reason: &str) -> String {
    format!(
        r#"{{"v":1,"spaceId":"{id}","revision":1,"kind":"owner","account":null,"admission":"closed","reason":"{reason}"}}"#
    )
}

/// Compile `support/owners.c` once per test process.
fn owners_library() -> &'static Path {
    static LIBRARY: OnceLock<PathBuf> = OnceLock::new();
    LIBRARY.get_or_init(|| {
        let library = Path::new(env!("CARGO_TARGET_TMPDIR")).join("macro-server-owners.so");
        // Another test process may be loading the previous one.
        let new = library.with_extension(std::process::id().to_string());
        let status = Command::new("cc")
            .args(["-shared", "-fPIC", "-Wall", "-Werror", "-o"])
            .arg(&new)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/support/owners.c"
            ))
            .status()
            .unwrap();
        assert!(status.success());
        fs::rename(&new, &library).unwrap();
        library
    })
}

/// The real server, with neither a session nor a home directory.
fn server(id: impl AsRef<OsStr>, root: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_macro-server"));
    command
        .args(["space", "--space-id"])
        .arg(id)
        .arg("--root")
        .arg(root)
        .env_clear()
        .current_dir("/");
    command
}

/// Report the owners recorded in the installation that contains `root`.
fn with_owners(mut command: Command, root: &Path) -> Command {
    let owners = root.ancestors().nth(2).unwrap().join("owners");
    command
        .env("LD_PRELOAD", owners_library())
        .env("MACRO_SERVER_TEST_OWNERS", owners);
    command
}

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
    let mut command = with_owners(server(id, root), root);
    if let Some(credentials) = credentials {
        command.env("CREDENTIALS_DIRECTORY", credentials);
    }
    finish(command)
}

fn finish(mut command: Command) -> (Option<i32>, String) {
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
    let spaces = Installation::new();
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
    let spaces = Installation::new();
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
    let spaces = Installation::new();
    let (a, b) = (spaces.create(A), spaces.create(B));
    let link = spaces.spaces().join("alias");
    symlink(spaces.spaces(), &link).unwrap();
    for (id, root, expected) in [
        (OsStr::new("instance-demo"), &a, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::from_bytes(b"\xff"), &a, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::new(A), &b, "SPACE_IDENTITY_MISMATCH"),
        (OsStr::new(A), &link.join(A), "SPACE_ROOT_INVALID"),
    ] {
        let (code, error) = run(id, root);
        assert_eq!(code, Some(78), "{error}");
        assert!(error.contains(expected), "{error}");
        assert!(
            !error.contains(spaces.spaces().to_str().unwrap()),
            "{error}"
        );
    }
    for root in [&a, &b] {
        assert!(!root.join("space.lock").exists());
    }
    set_mode(&a, 0o750);
    let (code, error) = run(A, &a);
    assert_eq!(code, Some(78));
    assert!(error.contains("SPACE_ROOT_INVALID"));
}

/// Contents of every file below a directory, in the order of [`tree`].
fn contents(directory: &Path) -> Vec<Vec<u8>> {
    tree(directory)
        .iter()
        .map(|(name, _)| directory.join(name))
        .filter(|path| path.is_file())
        .map(|path| fs::read(path).unwrap())
        .collect()
}

const CLOSED: &str = "SPACE_ADMISSION_CLOSED";

/// The policy is refused, without a key, and nothing in the root changes.
#[track_caller]
fn assert_policy_refused(command: Command, root: &Path, expected: &str) {
    let before = (tree(root), contents(root));
    let (code, error) = finish(command);
    assert_eq!(code, Some(78), "{error}");
    assert!(error.contains(expected), "{error}");
    let state = root.ancestors().nth(2).unwrap();
    assert!(!error.contains(state.to_str().unwrap()), "{error}");
    assert_eq!((tree(root), contents(root)), before);
}

#[test]
fn a_refused_policy_stops_before_the_key_and_the_storage() {
    type Damage = fn(&Installation, &Path);
    let damages: [(&str, Damage); 9] = [
        (CLOSED, |_, policy| fs::remove_file(policy).unwrap()),
        (CLOSED, |_, policy| fs::write(policy, "{}").unwrap()),
        (CLOSED, |spaces, _| {
            spaces.write_policy(A, &closed_policy(A, "retired"));
        }),
        ("SPACE_IDENTITY_MISMATCH", |spaces, _| {
            spaces.write_policy(A, &closed_policy(B, "associationRequired"));
        }),
        (CLOSED, |spaces, _| {
            fs::write(spaces.path(&format!("policy/.closed-{A}")), "").unwrap();
        }),
        (CLOSED, |_, policy| set_mode(policy, 0o644)),
        // Written by the space itself, or readable by another group.
        (CLOSED, |spaces, policy| {
            spaces.set_owner(policy, effective_uid(), effective_uid());
        }),
        (CLOSED, |spaces, policy| {
            spaces.set_owner(policy, 0, effective_uid() + 1);
        }),
        (CLOSED, |spaces, _| {
            spaces.set_owner(&spaces.path("policy"), effective_uid(), 0);
        }),
    ];
    for (expected, damage) in damages {
        for opened in [false, true] {
            let spaces = Installation::new();
            let root = spaces.create(A);
            if opened {
                assert_eq!(run(A, &root).0, Some(69));
            } else {
                // The lock comes first, and is the only file it creates.
                fs::write(root.join("space.lock"), "").unwrap();
                set_mode(&root.join("space.lock"), 0o600);
            }
            damage(&spaces, &spaces.policy(A));
            assert_policy_refused(with_owners(server(A, &root), &root), &root, expected);
            assert_eq!(root.join("data/macro.db").exists(), opened);
        }
    }
}

#[test]
fn a_suspended_space_still_opens_its_storage() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    spaces.write_policy(A, &closed_policy(A, "suspended"));
    let (code, error) = run(A, &root);
    assert_eq!(code, Some(69), "{error}");
}

/// Without the simulated owners, the files of this user are not a policy. No
/// variable, option or build profile replaces `root`.
#[test]
fn the_server_only_trusts_a_policy_of_root() {
    let spaces = Installation::new();
    let root = spaces.create(A);
    create_key(spaces.spaces());
    fs::write(root.join("space.lock"), "").unwrap();
    set_mode(&root.join("space.lock"), 0o600);
    let mut command = server(A, &root);
    command
        .env("CREDENTIALS_DIRECTORY", spaces.spaces())
        .env("MACRO_SERVER_TEST_OWNERS", spaces.path("owners"));
    assert_policy_refused(command, &root, CLOSED);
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
    let spaces = Installation::new();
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
    let spaces = Installation::new();
    let a = spaces.create(A);
    create_key(spaces.spaces());
    // A full pipe stops the process on its final message, after the storage was
    // closed.
    let (mut reader, mut writer) = std::io::pipe().unwrap();
    // SAFETY: resizes a pipe owned by this test.
    let size = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_SETPIPE_SZ, 4096) };
    assert!(size > 0);
    writer.write_all(&vec![b'.'; size as usize]).unwrap();
    let mut child = with_owners(server(A, &a), &a)
        .env("CREDENTIALS_DIRECTORY", spaces.spaces())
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
