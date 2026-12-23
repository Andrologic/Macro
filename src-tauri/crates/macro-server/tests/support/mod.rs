//! Synthetic spaces below a temporary directory, without the real `/var/lib`.
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
};

pub const A: &str = "k3v7q2mzt5xw4hbn6rjc2ydfap";
pub const B: &str = "b7c2d3e4f5g6h7j2k3m4n5p6q7";

/// Synthetic key, where systemd would deliver it.
#[allow(dead_code, reason = "not every test target opens a vault")]
pub fn create_key(directory: &Path) {
    fs::write(directory.join("space-kek"), [7; 32]).unwrap();
}

pub struct Spaces(PathBuf);

impl Spaces {
    pub fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "macro-server-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let path = std::env::temp_dir().canonicalize().unwrap().join(name);
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    #[allow(dead_code, reason = "not every test target needs the parent")]
    pub fn path(&self) -> &Path {
        &self.0
    }

    /// Create the root of a space with its two engine directories.
    pub fn create(&self, id: &str) -> PathBuf {
        let root = self.0.join(id);
        for directory in [root.clone(), root.join("data"), root.join("config")] {
            fs::create_dir(&directory).unwrap();
            set_mode(&directory, 0o700);
        }
        root
    }
}

impl Drop for Spaces {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn set_mode(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}
