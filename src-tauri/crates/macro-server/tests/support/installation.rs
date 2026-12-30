use super::support::{set_mode, Spaces};
use macro_server::identity::effective_uid;
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
};

/// `state/spaces/<SpaceId>` and `state/policy/<SpaceId>.json`, as installed.
///
/// The server only trusts files of `root`, which these tests cannot create. The
/// program under test is the ordinary one: `support/owners.c`, loaded in its
/// process, reports the recorded owners. Every other property is real.
pub struct Installation {
    state: Spaces,
    spaces: PathBuf,
}

impl Installation {
    pub fn new() -> Self {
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

    pub fn path(&self, name: &str) -> PathBuf {
        self.state.path().join(name)
    }

    /// Directory of the roots.
    pub fn spaces(&self) -> &Path {
        &self.spaces
    }

    pub fn policy(&self, id: &str) -> PathBuf {
        self.path(&format!("policy/{id}.json"))
    }

    /// Create a root and the policy that the installation gives to its owner.
    pub fn create(&self, id: &str) -> PathBuf {
        let root = self.spaces.join(id);
        fs::rename(self.state.create(id), &root).unwrap();
        self.write_policy(id, &closed_policy(id, "associationRequired"));
        root
    }

    pub fn write_policy(&self, id: &str, contents: &str) {
        let path = self.policy(id);
        fs::write(&path, contents).unwrap();
        set_mode(&path, 0o640);
        self.set_owner(&path, 0, effective_uid());
    }

    pub fn set_owner(&self, path: &Path, uid: u32, gid: u32) {
        let inode = path.symlink_metadata().unwrap().ino();
        fs::write(
            self.path(&format!("owners/{inode}")),
            format!("{uid}:{gid}"),
        )
        .unwrap();
    }
}

/// Outcome of `space` once its identity, key and storage are accepted, while its
/// owner is not associated yet. The code alone would also match a refused storage:
/// only this message comes after the opening.
#[track_caller]
pub fn assert_unassociated(code: Option<i32>, error: &str) {
    assert!(is_unassociated(code, error), "{code:?}: {error}");
}

pub fn is_unassociated(code: Option<i32>, error: &str) -> bool {
    code == Some(78) && error.contains("SPACE_ADMISSION_CLOSED: the space is not associated yet")
}

pub fn closed_policy(id: &str, reason: &str) -> String {
    format!(
        r#"{{"v":1,"spaceId":"{id}","revision":1,"kind":"owner","account":null,"admission":"closed","reason":"{reason}"}}"#
    )
}

/// Libraries of `support`, compiled once per test process, for `LD_PRELOAD`.
fn libraries() -> &'static str {
    static LIBRARIES: OnceLock<String> = OnceLock::new();
    LIBRARIES.get_or_init(|| {
        let [owners, network] = [
            compile(
                "owners",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/owners.c"),
            ),
            compile(
                "network",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/network.c"),
            ),
        ];
        format!("{}:{}", owners.display(), network.display())
    })
}

fn compile(name: &str, source: &str) -> PathBuf {
    let library = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("macro-server-{name}.so"));
    // Another test process may be loading the previous one.
    let new = library.with_extension(std::process::id().to_string());
    let status = Command::new("cc")
        .args(["-shared", "-fPIC", "-Wall", "-Werror", "-o"])
        .arg(&new)
        .arg(source)
        .status()
        .unwrap();
    assert!(status.success());
    fs::rename(&new, &library).unwrap();
    library
}

/// Report the owners recorded in the installation that contains `root`.
pub fn with_owners(mut command: Command, root: &Path) -> Command {
    let owners = root.ancestors().nth(2).unwrap().join("owners");
    command
        .env("LD_PRELOAD", libraries())
        .env("MACRO_SERVER_TEST_OWNERS", owners);
    command
}
