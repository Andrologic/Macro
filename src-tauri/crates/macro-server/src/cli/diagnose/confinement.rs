//! Running service and confinement, observed from outside.
//!
//! Only a tool started by the service would prove its confinement. This command
//! shows the privileges of the process and whether Bubblewrap starts here.
use super::{defect, files, ok, unknown, unverified, Finding};
use macro_server::identity::{effective_uid, SpaceContext};
use std::{
    fs,
    io::ErrorKind,
    os::unix::fs::MetadataExt,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const LOCK_FILE: &str = "space.lock";
/// Same places as Argentic.
const BUBBLEWRAP: [&str; 3] = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
const PROBE_LIMIT: Duration = Duration::from_secs(5);

pub(super) fn check(space: &SpaceContext) -> [(&'static str, Finding); 4] {
    let (service, privileges) = service(&space.root().join(LOCK_FILE));
    [
        ("service", service),
        ("confinement.service", privileges),
        ("confinement.sandbox", sandbox()),
        (
            "confinement.tools",
            unverified("seccomp, Landlock and limits are only proven by a tool of the service"),
        ),
    ]
}

/// Holder of the lock, without trying to take it: even for an instant, that
/// would make a service that starts now exit for good.
fn service(lock: &Path) -> (Finding, Finding) {
    let absent = |finding| (finding, unverified("no running service was identified"));
    let metadata = match lock.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return absent(unverified("not running, the space was never opened"))
        }
        Err(_) => return absent(unknown("the lock cannot be examined")),
    };
    if !files::is_private(&metadata) {
        return absent(defect("the lock is not a private file"));
    }
    let holder = || {
        let locks = fs::read_to_string("/proc/locks").ok()?;
        Some(find_holder(&locks, metadata.dev(), metadata.ino()))
    };
    let pid = match holder() {
        None => return absent(unknown("the locks of the system cannot be read")),
        // Some file systems and process namespaces hide it.
        Some(None) => return absent(unverified("no process is seen holding the space")),
        Some(Some(pid)) => pid,
    };
    let argument = fs::read(format!("/proc/{pid}/cmdline")).ok();
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok();
    // The number may belong to another process since the first read.
    if holder() != Some(Some(pid)) {
        return absent(unknown("the service changed during the check, repeat it"));
    }
    let is_service = argument.is_some_and(|line| line.split(|b| *b == 0).nth(1) == Some(b"space"));
    if !is_service {
        return absent(ok("another process holds the space, not its service"));
    }
    let privileges = match status {
        None => unknown("the privileges of the service cannot be read"),
        Some(status) => match has_no_privilege(&status, effective_uid()) {
            None => unknown("the privileges of the service cannot be read"),
            Some(true) => ok("the service has no capability and cannot gain any"),
            Some(false) => defect("the service runs without the restrictions of its unit"),
        },
    };
    (ok("the service holds the space"), privileges)
}

/// Process that holds an exclusive `flock` on this file, from `/proc/locks`.
fn find_holder(locks: &str, device: u64, inode: u64) -> Option<u32> {
    let file = format!(
        "{:02x}:{:02x}:{inode}",
        libc::major(device),
        libc::minor(device)
    );
    locks.lines().find_map(|line| {
        // A waiting process has `->` before its kind.
        match line.split_whitespace().collect::<Vec<_>>()[..] {
            [_, "FLOCK", _, "WRITE", pid, found, ..] if found == file => pid.parse().ok(),
            _ => None,
        }
    })
}

/// Read `/proc/<pid>/status`. `None` if a field is missing.
fn has_no_privilege(status: &str, uid: u32) -> Option<bool> {
    let field = |name: &str| {
        let line = status.lines().find_map(|line| line.strip_prefix(name))?;
        Some(line.strip_prefix(':')?.trim())
    };
    let own = field("Uid")?
        .split_whitespace()
        .all(|found| found.parse() == Ok(uid));
    let mut none = own && field("NoNewPrivs")? == "1";
    for set in ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"] {
        none &= u64::from_str_radix(field(set)?, 16).ok()? == 0;
    }
    Some(none)
}

fn sandbox() -> Finding {
    let Some(program) = BUBBLEWRAP.iter().find(|path| Path::new(path).is_file()) else {
        return defect("Bubblewrap is not installed");
    };
    match probe(program) {
        Some(true) => ok("Bubblewrap starts from this command, which is not the service"),
        // The unit and the profile of the service may differ from here.
        Some(false) => unknown("Bubblewrap does not start from this command"),
        None => unknown("Bubblewrap cannot be tried from this command"),
    }
}

/// Start `true` in new namespaces, on a read-only view and without a network.
fn probe(program: &str) -> Option<bool> {
    let mut child = Command::new(program)
        .args(["--unshare-user", "--unshare-all", "--die-with-parent"])
        .args(["--new-session", "--cap-drop", "ALL", "--ro-bind", "/", "/"])
        .args(["--proc", "/proc", "--dev", "/dev", "--", "/usr/bin/true"])
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + PROBE_LIMIT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status.success()),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exclusive_lock_of_this_file_names_its_holder() {
        let locks = "1: POSIX  ADVISORY  WRITE 10 fd:01:77 0 EOF\n\
                     2: FLOCK  ADVISORY  READ 11 fd:01:77 0 EOF\n\
                     3: FLOCK  ADVISORY  WRITE 12 fd:01:777 0 EOF\n\
                     4: FLOCK  ADVISORY  WRITE 13 fd:01:77 0 EOF\n\
                     4: -> FLOCK  ADVISORY  WRITE 14 fd:01:77 0 EOF\n";
        let device = libc::makedev(0xfd, 1);
        assert_eq!(find_holder(locks, device, 77), Some(13));
        assert_eq!(find_holder(locks, device, 7), None);
        assert_eq!(find_holder(locks, libc::makedev(0xfd, 2), 77), None);
    }

    #[test]
    fn every_restriction_of_the_unit_is_required() {
        let status = |uid: u32, no_new: u8, bounding: u8| {
            format!(
                "Name:\tx\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nCapInh:\t0000000000000000\n\
                 CapPrm:\t0000000000000000\nCapEff:\t0000000000000000\n\
                 CapBnd:\t000000000000000{bounding}\nCapAmb:\t0000000000000000\n\
                 NoNewPrivs:\t{no_new}\n"
            )
        };
        assert_eq!(has_no_privilege(&status(7, 1, 0), 7), Some(true));
        for weaker in [status(8, 1, 0), status(7, 0, 0), status(7, 1, 1)] {
            assert_eq!(has_no_privilege(&weaker, 7), Some(false));
        }
        assert_eq!(has_no_privilege("Uid:\t7\t7\t7\t7\n", 7), None);
    }
}
