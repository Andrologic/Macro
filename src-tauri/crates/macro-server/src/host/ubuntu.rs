//! [`System`] for Ubuntu 24.04, with the tools that the package depends on.
//!
//! Accounts, keys and units are the ones of `macro-server-setup` and
//! `macro-server@.service`. It needs `root`, and a mount of `/etc` that it can
//! write. Errors never contain a path or an identifier. The tools explain their
//! own failures on the error output.
use super::{
    files::{create_file, exists, sync_parent},
    Kind, System, UIDS,
};
use crate::identity::ServerSpaceId;
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    fs::{self, Permissions},
    io::{self, ErrorKind, Read, Write},
    os::unix::fs::{lchown, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use zeroize::Zeroizing;

#[cfg(test)]
mod tests;

const GETENT: &str = "/usr/bin/getent";
const GROUPADD: &str = "/usr/sbin/groupadd";
const GROUPDEL: &str = "/usr/sbin/groupdel";
const USERADD: &str = "/usr/sbin/useradd";
const USERDEL: &str = "/usr/sbin/userdel";
const SYSTEMCTL: &str = "/usr/bin/systemctl";
const SYSTEMD_CREDS: &str = "/usr/bin/systemd-creds";
const SYSTEMD_RUN: &str = "/usr/bin/systemd-run";
const NFT: &str = "/usr/sbin/nft";

/// Fixed by the unit, so the home of an account cannot be elsewhere.
const SPACES: &str = "/var/lib/macro-server/spaces";
const SHELL: &str = "/usr/sbin/nologin";
const KEY_NAME: &str = "--name=space-kek";
const KEY_LENGTH: usize = 32;

const DROP_IN: &str = "50-guest-network.conf";
/// What a guest cannot reach, as systemd prints it: unspecified, private, shared,
/// loopback, link-local and multicast addresses.
const DENIED: [&str; 13] = [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "224.0.0.0/4",
    "::/128",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
    "ff00::/8",
];
const PROBE: &str = include_str!("../../../../../dev/macro-server/package/guest-network-check.sh");
/// Run without `IPAddressDeny`: only the firewall can refuse these.
const FIREWALL_PROBE: &str = "\
printf x >/dev/udp/127.0.0.1/9 && exit 3
printf x >/dev/udp/::1/9 && exit 3
exit 0";
/// A guest can still be removed once nftables is not installed any more.
const REMOVE_TABLE: &str = "test ! -x \"$0\" || exec \"$0\" \"$1\"";

const KILL_ATTEMPTS: u32 = 50;
const KILL_PAUSE: Duration = Duration::from_millis(100);

struct Output {
    /// `None` after a signal.
    code: Option<i32>,
    stdout: Zeroizing<Vec<u8>>,
}

/// Runs the tools. The tests replace it, so they never change the machine.
trait Executor {
    /// Run `program` with `input`, and wait for its end.
    fn run(&mut self, program: &str, arguments: &[&str], input: &[u8]) -> io::Result<Output>;
}

struct Processes;

impl Executor for Processes {
    fn run(&mut self, program: &str, arguments: &[&str], input: &[u8]) -> io::Result<Output> {
        let mut child = Command::new(program)
            .args(arguments)
            .env_clear()
            .env("LC_ALL", "C")
            .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        // The input is a key at most, so it fits in the pipe. It is closed here.
        let written = child
            .stdin
            .take()
            .map_or(Ok(()), |mut stdin| stdin.write_all(input));
        // Large enough for a key never to be copied by a reallocation.
        let mut stdout = Zeroizing::new(Vec::with_capacity(4096));
        let read = child
            .stdout
            .take()
            .map_or(Ok(0), |mut pipe| pipe.read_to_end(&mut stdout));
        let status = child.wait()?;
        read?;
        // A tool that fails may not read its input. Its status says more.
        if status.success() {
            written?;
        }
        Ok(Output {
            code: status.code(),
            stdout,
        })
    }
}

/// The machine itself.
pub struct UbuntuSystem {
    executor: Box<dyn Executor + Send>,
    /// Where the administrator's units and their drop-ins are.
    units: PathBuf,
    cgroups: PathBuf,
    pause: Duration,
    /// Whether this machine was seen filtering addresses. The kernel does not
    /// change while this process runs.
    filters: bool,
}

impl fmt::Debug for UbuntuSystem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UbuntuSystem").finish_non_exhaustive()
    }
}

impl Default for UbuntuSystem {
    fn default() -> Self {
        Self::new()
    }
}

impl UbuntuSystem {
    /// Change nothing until the first call.
    pub fn new() -> Self {
        Self {
            executor: Box::new(Processes),
            units: "/etc/systemd/system".into(),
            cgroups: "/sys/fs/cgroup".into(),
            pause: KILL_PAUSE,
            filters: false,
        }
    }

    /// Run a tool that must succeed.
    fn run(
        &mut self,
        program: &str,
        arguments: &[&str],
        input: &[u8],
    ) -> io::Result<Zeroizing<Vec<u8>>> {
        let output = self.executor.run(program, arguments, input)?;
        match output.code {
            Some(0) => Ok(output.stdout),
            code => Err(tool_failed(program, code)),
        }
    }

    fn systemctl(&mut self, arguments: &[&str]) -> io::Result<()> {
        self.run(SYSTEMCTL, arguments, &[]).map(drop)
    }

    /// Entry of an account or a group, by name or by number.
    fn entry(&mut self, database: Database, key: &str) -> io::Result<Option<Entry>> {
        let output = self.executor.run(GETENT, &[database.name(), key], &[])?;
        match output.code {
            Some(0) => {}
            // The key does not exist. Any other failure proves nothing.
            Some(2) => return Ok(None),
            code => return Err(tool_failed(GETENT, code)),
        }
        match entries(database, &output.stdout)?.as_slice() {
            [entry] => Ok(Some(entry.clone())),
            _ => Err(unreadable()),
        }
    }

    /// Properties of a unit, as systemd applies them now.
    fn show(&mut self, unit: &str) -> io::Result<BTreeMap<String, String>> {
        let arguments = [
            "show",
            "--property=LoadState,NeedDaemonReload,ActiveState,ControlGroup,IPAddressDeny,IPAddressAllow,Slice,ExecStartPreEx",
            "--",
            unit,
        ];
        let output = self.run(SYSTEMCTL, &arguments, &[])?;
        let mut shown = BTreeMap::<String, String>::new();
        for line in text(&output)?.lines() {
            let (name, value) = line.split_once('=').ok_or_else(unreadable)?;
            // systemd prints one line per command.
            shown
                .entry(name.to_owned())
                .and_modify(|all| {
                    all.push('\n');
                    all.push_str(value);
                })
                .or_insert_with(|| value.to_owned());
        }
        Ok(shown)
    }

    /// Control group of a unit, if it has one now.
    fn control_group(
        &self,
        unit: &str,
        shown: &BTreeMap<String, String>,
    ) -> io::Result<Option<PathBuf>> {
        let group = property(shown, "ControlGroup")?;
        if group.is_empty() {
            return Ok(None);
        }
        let path = Path::new(group)
            .strip_prefix("/")
            .map_err(|_| unreadable())?;
        if path.file_name() != Some(unit.as_ref()) {
            return Err(unreadable());
        }
        Ok(Some(self.cgroups.join(path)))
    }

    /// Deny the local networks to a guest, and prove that the unit and the
    /// kernel apply it.
    fn isolate(&mut self, space: &ServerSpaceId) -> io::Result<()> {
        let unit = unit(space);
        let path = self.drop_in(space);
        let uid = self.account(space)?.ok_or(ErrorKind::NotFound)?;
        let rules = firewall(space, uid);
        // The host itself has PrivateNetwork. Ask systemd for an unprivileged,
        // short-lived reader in the network namespace used by the spaces.
        let addresses = self.run(
            SYSTEMD_RUN,
            &[
                "--quiet",
                "--collect",
                "--wait",
                "--pipe",
                "--property=RuntimeMaxSec=10",
                "--property=DynamicUser=yes",
                "--property=NoNewPrivileges=yes",
                "--property=RestrictAddressFamilies=AF_NETLINK AF_UNIX",
                "/usr/sbin/ip",
                "-j",
                "address",
                "show",
            ],
            &[],
        )?;
        let local = local_addresses(&addresses)?;
        let wanted = guest_network(&local, &rules);
        let current = match fs::read(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            other => Some(other?),
        };
        if current.as_deref() != Some(wanted.as_bytes()) {
            // It must not go on with other limits.
            self.stop_unit(space)?;
            write_drop_in(&path, &wanted)?;
        } else {
            // Guests restart through Host::resume after proof on this boot.
            // stop_unit already removed any enablement in the other branch.
            self.systemctl(&["disable", &unit])?;
        }
        let mut shown = self.show(&unit)?;
        if !is_isolated(&shown, &local, &rules)? {
            // systemd may not have read the drop-in yet.
            self.systemctl(&["daemon-reload"])?;
            shown = self.show(&unit)?;
            if !is_isolated(&shown, &local, &rules)? {
                return Err(io::Error::other(
                    "the unit of a guest does not deny the local networks",
                ));
            }
        }
        // An allow on an ancestor takes precedence over a denial on the unit.
        // Follow systemd's actual hierarchy, including the root slice.
        let mut visited = BTreeSet::new();
        loop {
            let parent = property(&shown, "Slice")?;
            if !parent.ends_with(".slice") || !visited.insert(parent.to_owned()) {
                return Err(unreadable());
            }
            let root = parent == "-.slice";
            shown = self.show(parent)?;
            if property(&shown, "LoadState")? != "loaded"
                || property(&shown, "NeedDaemonReload")? != "no"
                || !property(&shown, "IPAddressAllow")?.is_empty()
            {
                return Err(io::Error::other(
                    "unverified network limits on a parent slice",
                ));
            }
            if root {
                break;
            }
        }
        if !self.filters {
            // Without support in the kernel, systemd only logs a warning and
            // starts the unit with no filter at all.
            let deny = format!("--property=IPAddressDeny={}", DENIED.join(" "));
            let user = format!("--property=User={}", account_name(space));
            let arguments = [
                "--quiet",
                "--collect",
                "--wait",
                "--pipe",
                "--property=RuntimeMaxSec=10",
                &deny,
                "--property=IPAddressAllow=",
                &user,
                "/usr/bin/bash",
                "-c",
                PROBE,
            ];
            self.run(SYSTEMD_RUN, &arguments, &[])?;
            // The rules use the type of an address, so a refused loopback also
            // proves the case of an address that the machine gets later.
            let load = format!("--property=ExecStartPre={}", load_firewall(&rules));
            let arguments = [
                "--quiet",
                "--collect",
                "--wait",
                "--pipe",
                "--property=RuntimeMaxSec=10",
                &load,
                &user,
                "/usr/bin/bash",
                "-c",
                FIREWALL_PROBE,
            ];
            self.run(SYSTEMD_RUN, &arguments, &[])?;
            self.filters = true;
        }
        Ok(())
    }

    fn drop_in(&self, space: &ServerSpaceId) -> PathBuf {
        self.units.join(format!("{}.d", unit(space))).join(DROP_IN)
    }
}

impl System for UbuntuSystem {
    fn highest_id(&mut self) -> io::Result<Option<u32>> {
        let mut highest = None;
        for database in [Database::Passwd, Database::Group] {
            let output = self.run(GETENT, &[database.name()], &[])?;
            for entry in entries(database, &output)? {
                // The primary group of an account may have no entry.
                let gid = (database == Database::Passwd).then(|| entry.number(3));
                for id in [Some(entry.number(2)), gid].into_iter().flatten() {
                    highest = highest.max(Some(id?).filter(|id| UIDS.contains(id)));
                }
            }
        }
        Ok(highest)
    }

    fn account(&mut self, space: &ServerSpaceId) -> io::Result<Option<u32>> {
        let name = account_name(space);
        let Some(user) = self.entry(Database::Passwd, &name)? else {
            return Ok(None);
        };
        let uid = user.number(2)?;
        let gid = match self.entry(Database::Group, &name)? {
            Some(group) => Some(group.number(2)?),
            None => None,
        };
        let ours = UIDS.contains(&uid)
            && user.number(3)? == uid
            && gid == Some(uid)
            && user.0[5] == home(space)
            && user.0[6] == SHELL;
        if !ours {
            return Err(foreign_account());
        }
        Ok(Some(uid))
    }

    fn create_account(&mut self, space: &ServerSpaceId, uid: u32) -> io::Result<()> {
        if !UIDS.contains(&uid) {
            return Err(ErrorKind::InvalidInput.into());
        }
        // Refuses an account that is not ours before any change.
        if let Some(existing) = self.account(space)? {
            return (existing == uid).then_some(()).ok_or_else(foreign_account);
        }
        let name = account_name(space);
        let number = uid.to_string();
        // The tools also refuse a number in use, but the group would remain.
        if self.entry(Database::Passwd, &number)?.is_some() {
            return Err(foreign_account());
        }
        let named = self.entry(Database::Group, &name)?;
        let numbered = self.entry(Database::Group, &number)?;
        match (named, numbered) {
            (None, None) => {
                self.run(GROUPADD, &["--gid", &number, &name], &[])?;
            }
            // Left by a stop between the two creations.
            (Some(group), Some(_)) if group.number(2)? == uid => {}
            _ => return Err(foreign_account()),
        }
        // `--system` avoids subordinate UIDs, but warns about the range.
        let home = home(space);
        let arguments = [
            "--system",
            "--uid",
            &number,
            "--gid",
            &number,
            "--no-create-home",
            "--home-dir",
            &home,
            "--shell",
            SHELL,
            &name,
        ];
        self.run(USERADD, &arguments, &[])?;
        match self.account(space)? {
            Some(created) if created == uid => Ok(()),
            _ => Err(foreign_account()),
        }
    }

    fn remove_account(&mut self, space: &ServerSpaceId) -> io::Result<()> {
        let name = account_name(space);
        if self.account(space)?.is_some() {
            // Refused while a process of this account is left.
            self.run(USERDEL, &[&name], &[])?;
        }
        // `userdel` removes the group too, unless Ubuntu's default was changed.
        if let Some(group) = self.entry(Database::Group, &name)? {
            if !UIDS.contains(&group.number(2)?) {
                return Err(foreign_account());
            }
            self.run(GROUPDEL, &[&name], &[])?;
        }
        // No process of this account is left. The host has its own network
        // namespace, so systemd removes the rules from the one of the machine.
        if exists(&self.drop_in(space))? {
            let arguments = [
                "--quiet",
                "--collect",
                "--wait",
                "--pipe",
                "--property=RuntimeMaxSec=10",
                "--property=CapabilityBoundingSet=CAP_NET_ADMIN",
                "--property=NoNewPrivileges=yes",
                "/usr/bin/bash",
                "-c",
                REMOVE_TABLE,
                NFT,
                &no_firewall(space),
            ];
            self.run(SYSTEMD_RUN, &arguments, &[])?;
        }
        // Last: until now, the unit could still be started by hand.
        if remove_drop_in(&self.drop_in(space))? {
            self.systemctl(&["daemon-reload"])?;
        }
        Ok(())
    }

    fn owner(&mut self, path: &Path) -> io::Result<(u32, u32)> {
        let metadata = path.symlink_metadata()?;
        Ok((metadata.uid(), metadata.gid()))
    }

    fn set_owner(&mut self, path: &Path, uid: u32, gid: u32) -> io::Result<()> {
        lchown(path, Some(uid), Some(gid))
    }

    fn seal_new_key(&mut self, path: &Path) -> io::Result<()> {
        // A relative path could be read as an option.
        let name = path
            .to_str()
            .filter(|_| path.is_absolute())
            .ok_or(ErrorKind::InvalidInput)?;
        if exists(path)? {
            return Err(ErrorKind::AlreadyExists.into());
        }
        let mut key = Zeroizing::new([0; KEY_LENGTH]);
        SystemRandom::new()
            .fill(&mut key[..])
            .map_err(|_| io::Error::other("no random key could be generated"))?;
        let sealed = self
            .run(SYSTEMD_CREDS, &["encrypt", KEY_NAME, "-", name], &key[..])
            .and_then(|_| self.run(SYSTEMD_CREDS, &["decrypt", KEY_NAME, name, "-"], &[]))
            .and_then(|opened| {
                (opened[..] == key[..])
                    .then_some(())
                    .ok_or_else(|| io::Error::other("the sealed key cannot be read back"))
            });
        if sealed.is_err() {
            let _ = fs::remove_file(path);
        }
        sealed
    }

    fn start_unit(&mut self, space: &ServerSpaceId, kind: Kind) -> io::Result<()> {
        let unit = unit(space);
        if kind == Kind::Guest {
            if let Err(error) = self.isolate(space) {
                // It may already run, for instance since the machine started.
                return self.stop_unit(space).and(Err(error));
            }
            return self.systemctl(&["start", &unit]);
        }
        // Enabled only once it is ready, as `macro-server-setup` does.
        self.systemctl(&["start", &unit])?;
        self.systemctl(&["enable", &unit])
    }

    fn stop_unit(&mut self, space: &ServerSpaceId) -> io::Result<()> {
        let unit = unit(space);
        let before = self.show(&unit);
        let disabled = self.systemctl(&["disable", &unit]);
        // Attempted whatever failed above. systemd waits for the process, then
        // kills its control group after `TimeoutStopSec`.
        self.systemctl(&["stop", &unit])?;
        let after = self.show(&unit)?;
        if !matches!(property(&after, "ActiveState")?, "inactive" | "failed") {
            return Err(io::Error::other("the unit of a space did not stop"));
        }
        // systemd may forget a group. A missing hierarchy would look empty.
        if !exists(&self.cgroups.join("cgroup.controllers"))? {
            return Err(ErrorKind::Unsupported.into());
        }
        let mut groups = BTreeSet::new();
        for shown in [&before?, &after] {
            groups.extend(self.control_group(&unit, shown)?);
        }
        for _ in 0..KILL_ATTEMPTS {
            let mut populated = false;
            for group in &groups {
                populated |= is_populated(group)?;
            }
            if !populated {
                return disabled;
            }
            // It fails if the last process has just ended. Only the group counts.
            let _ = self.systemctl(&["kill", "--kill-whom=all", "--signal=SIGKILL", &unit]);
            thread::sleep(self.pause);
        }
        Err(ErrorKind::TimedOut.into())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Database {
    Passwd,
    Group,
}

impl Database {
    fn name(self) -> &'static str {
        match self {
            Self::Passwd => "passwd",
            Self::Group => "group",
        }
    }

    fn fields(self) -> usize {
        match self {
            Self::Passwd => 7,
            Self::Group => 4,
        }
    }
}

/// Fields of `passwd` or `group`. In both, the name is first and the number third.
#[derive(Clone)]
struct Entry(Vec<String>);

impl Entry {
    fn number(&self, field: usize) -> io::Result<u32> {
        self.0[field].parse().map_err(|_| unreadable())
    }
}

fn entries(database: Database, output: &[u8]) -> io::Result<Vec<Entry>> {
    // The description of another account may use any encoding.
    String::from_utf8_lossy(output)
        .lines()
        .map(|line| {
            let fields: Vec<_> = line.split(':').map(str::to_owned).collect();
            (fields.len() == database.fields())
                .then_some(Entry(fields))
                .ok_or_else(unreadable)
        })
        .collect()
}

fn account_name(space: &ServerSpaceId) -> String {
    format!("ms-{}", space.as_str())
}

fn home(space: &ServerSpaceId) -> String {
    format!("{SPACES}/{}/home", space.as_str())
}

fn unit(space: &ServerSpaceId) -> String {
    format!("macro-server@{}.service", space.as_str())
}

/// Only IP literals can enter a drop-in. Ignore addresses already covered
/// by the static deny list, as systemd may fold redundant prefixes.
fn local_addresses(bytes: &[u8]) -> io::Result<BTreeSet<String>> {
    use std::net::IpAddr;
    #[derive(serde::Deserialize)]
    struct Interface {
        addr_info: Vec<Address>,
    }
    #[derive(serde::Deserialize)]
    struct Address {
        local: IpAddr,
    }
    let interfaces: Vec<Interface> = serde_json::from_slice(bytes).map_err(|_| unreadable())?;
    let mut found = BTreeSet::new();
    let denied = DENIED.map(|prefix| prefix.parse::<ipnet::IpNet>().expect("static network"));
    let mut loopback = false;
    for Address { local } in interfaces.into_iter().flat_map(|i| i.addr_info) {
        loopback |= local.is_loopback();
        if !denied.iter().any(|network| network.contains(&local)) {
            found.insert(ipnet::IpNet::from(local).to_string());
        }
    }
    loopback.then_some(found).ok_or_else(unreadable)
}

/// Remove the table of a guest, whether it exists or not.
fn no_firewall(space: &ServerSpaceId) -> String {
    let table = format!("table inet macro_server_{}", space.as_str());
    format!("add {table}; delete {table}")
}

/// Replace the table of a guest in one transaction. It refuses what the kernel
/// would deliver to the machine itself, by looking up each packet in the current
/// routes. The second chain sees the destinations rewritten by NAT.
///
/// Only packets of this UID match. The rest of the firewall is unchanged.
fn firewall(space: &ServerSpaceId, uid: u32) -> String {
    let chain = |name: &str, priority: &str| {
        format!(
            "chain {name} {{ type filter hook output priority {priority}; \
             meta skuid {uid} oifname lo drop; \
             meta skuid {uid} fib daddr type {{ local, broadcast, anycast, multicast }} drop; }};"
        )
    };
    format!(
        "{}; table inet macro_server_{} {{ {} {} }}",
        no_firewall(space),
        space.as_str(),
        chain("before_nat", "raw"),
        chain("after_nat", "security"),
    )
}

/// Value of `ExecStartPre`. `+` keeps root and the network of the machine.
fn load_firewall(rules: &str) -> String {
    format!("+{NFT} '{rules}'")
}

/// systemd loads the rules itself before each start, including its own restarts,
/// and does not start the guest if that fails. Stopping or restarting
/// `nftables.service` flushes every rule, so it does the same to the guest.
fn guest_network(local: &BTreeSet<String>, rules: &str) -> String {
    format!(
        "# Written by the Macro Server host, which checks it before each start.\n\
         [Unit]\n\
         After=nftables.service\n\
         PartOf=nftables.service\n\
         [Service]\n\
         ExecStartPre={}\n\
         IPAddressDeny=\n\
         IPAddressAllow=\n\
         IPAddressDeny={}\n",
        load_firewall(rules),
        DENIED
            .into_iter()
            .chain(local.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
    )
}

/// Keep the restrictions in place across restarts of the host.
fn write_drop_in(path: &Path, contents: &str) -> io::Result<()> {
    let directory = path.parent().ok_or(ErrorKind::InvalidInput)?;
    if !exists(directory)? {
        fs::create_dir(directory)?;
    }
    fs::set_permissions(directory, Permissions::from_mode(0o755))?;
    sync_parent(directory)?;
    // systemd ignores a name that does not end with `.conf`.
    let new = path.with_extension("new");
    if exists(&new)? {
        fs::remove_file(&new)?;
    }
    let mut file = create_file(&new)?;
    file.write_all(contents.as_bytes())?;
    file.set_permissions(Permissions::from_mode(0o644))?;
    file.sync_all()?;
    fs::rename(&new, path)?;
    sync_parent(path)
}

/// Keep what an administrator added next to it. Return whether anything changed.
fn remove_drop_in(path: &Path) -> io::Result<bool> {
    let directory = path.parent().ok_or(ErrorKind::InvalidInput)?;
    if !exists(directory)? {
        return Ok(false);
    }
    for file in [path, &path.with_extension("new")] {
        if exists(file)? {
            fs::remove_file(file)?;
        }
    }
    match fs::remove_dir(directory) {
        Err(error) if error.kind() == ErrorKind::DirectoryNotEmpty => sync_parent(path)?,
        other => {
            other?;
            sync_parent(directory)?;
        }
    }
    Ok(true)
}

/// Whether the loaded unit has the limits of a guest. Another drop-in may deny
/// more, but not allow more.
fn is_isolated(
    shown: &BTreeMap<String, String>,
    local: &BTreeSet<String>,
    rules: &str,
) -> io::Result<bool> {
    // With these flags only, a failure is not ignored. Absent without a command.
    let load = format!("{{ path={NFT} ; argv[]={NFT} {rules} ; flags=privileged ; ");
    let loads = shown
        .get("ExecStartPreEx")
        .is_some_and(|commands| commands.lines().any(|command| command.starts_with(&load)));
    let denied: BTreeSet<_> = property(shown, "IPAddressDeny")?
        .split_whitespace()
        .collect();
    Ok(property(shown, "LoadState")? == "loaded"
        && property(shown, "NeedDaemonReload")? == "no"
        && DENIED.iter().all(|range| denied.contains(range))
        && local.iter().all(|ip| denied.contains(ip.as_str()))
        && property(shown, "IPAddressAllow")?.is_empty()
        && loads)
}

/// Whether a process is left in a control group or below it.
fn is_populated(group: &Path) -> io::Result<bool> {
    match fs::read_to_string(group.join("cgroup.events")) {
        Ok(events) => Ok(!events.lines().any(|line| line == "populated 0")),
        // Removed before or during the read, so it was empty.
        Err(error)
            if error.kind() == ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ENODEV) =>
        {
            Ok(false)
        }
        Err(error) => Err(error),
    }
}

fn property<'a>(shown: &'a BTreeMap<String, String>, name: &str) -> io::Result<&'a str> {
    shown.get(name).map(String::as_str).ok_or_else(unreadable)
}

fn text(output: &[u8]) -> io::Result<&str> {
    std::str::from_utf8(output).map_err(|_| unreadable())
}

fn unreadable() -> io::Error {
    io::Error::new(
        ErrorKind::InvalidData,
        "a system tool gave an unexpected answer",
    )
}

fn foreign_account() -> io::Error {
    io::Error::new(
        ErrorKind::AlreadyExists,
        "an account, a group or its number does not belong to this space",
    )
}

fn tool_failed(program: &str, code: Option<i32>) -> io::Error {
    let name = program.rsplit('/').next().unwrap_or(program);
    io::Error::other(match code {
        Some(code) => format!("{name} failed with code {code}"),
        None => format!("{name} was killed"),
    })
}
