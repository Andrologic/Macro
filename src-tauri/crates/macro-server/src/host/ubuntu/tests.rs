//! Simulated tools. Only files below a temporary directory are real.
use super::*;
use crate::support::{Spaces, A, B};
use std::{
    os::unix::fs::symlink,
    sync::{Arc, Mutex, MutexGuard},
};

const UID: u32 = 70_001;

/// What the tools would change on the machine.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct State {
    passwd: Vec<String>,
    group: Vec<String>,
    enabled: BTreeSet<String>,
    active: BTreeSet<String>,
}

#[derive(Default)]
struct World {
    state: State,
    units: PathBuf,
    cgroups: PathBuf,
    /// Drop-ins that systemd read, by unit.
    loaded: BTreeMap<String, String>,
    calls: Vec<String>,
    /// Calls before a stop, and whether it follows the effect.
    stop: Option<(usize, bool)>,
    /// Beginning of the commands that fail, with their code.
    failing: Vec<(&'static str, i32)>,
    /// `USERGROUPS_ENAB no`.
    keeps_group: bool,
    global_address: Option<&'static str>,
    probe_failure: Option<i32>,
    firewall_failure: Option<i32>,
    /// Spaces whose rules were removed from the firewall.
    unfiltered: Vec<String>,
    /// A parent with an IP exception.
    allowed_slice: Option<&'static str>,
    also_allowed: &'static str,
    /// `SIGKILL`s needed to empty a control group after a stop.
    survives: u32,
    wrong_key: bool,
}

struct Tools(Arc<Mutex<World>>);

impl Executor for Tools {
    fn run(&mut self, program: &str, arguments: &[&str], input: &[u8]) -> io::Result<Output> {
        let mut world = self.0.lock().unwrap();
        let program = program.rsplit('/').next().unwrap();
        let call = format!("{program} {}", arguments.join(" "));
        world.calls.push(call.clone());
        let stop = match world.stop {
            Some((0, after)) => {
                world.stop = None;
                Some(after)
            }
            Some((left, after)) => {
                world.stop = Some((left - 1, after));
                None
            }
            None => None,
        };
        if stop == Some(false) {
            return Err(io::Error::other("stopped before"));
        }
        let failure = world
            .failing
            .iter()
            .find(|(start, _)| call.starts_with(start));
        let (code, stdout) = match failure {
            Some((_, code)) => (*code, Vec::new()),
            None => world.apply(program, arguments, input),
        };
        if stop == Some(true) {
            return Err(io::Error::other("stopped after"));
        }
        Ok(Output {
            code: Some(code),
            stdout: Zeroizing::new(stdout),
        })
    }
}

impl World {
    fn apply(&mut self, program: &str, arguments: &[&str], input: &[u8]) -> (i32, Vec<u8>) {
        let last = *arguments.last().unwrap();
        match (program, arguments) {
            ("getent", [database, key @ ..]) => {
                let entries = match *database {
                    "passwd" => &self.state.passwd,
                    _ => &self.state.group,
                };
                let found: String = entries
                    .iter()
                    .filter(|entry| {
                        let fields: Vec<_> = entry.split(':').collect();
                        key.iter().all(|key| fields[0] == *key || fields[2] == *key)
                    })
                    .map(|entry| format!("{entry}\n"))
                    .collect();
                let code = if found.is_empty() { 2 } else { 0 };
                (code, found.into_bytes())
            }
            ("groupadd", ["--gid", gid, name]) => {
                assert!(!has(&self.state.group, name, gid));
                self.state.group.push(format!("{name}:x:{gid}:"));
                (0, vec![])
            }
            ("useradd", _) => {
                let option = |name| {
                    let index = arguments.iter().position(|value| *value == name).unwrap();
                    arguments[index + 1]
                };
                let (uid, gid) = (option("--uid"), option("--gid"));
                let (home, shell) = (option("--home-dir"), option("--shell"));
                assert!(!has(&self.state.passwd, last, uid));
                assert!(has(&self.state.group, last, gid));
                self.state
                    .passwd
                    .push(format!("{last}:x:{uid}:{gid}::{home}:{shell}"));
                (0, vec![])
            }
            ("userdel", [name]) => {
                remove(&mut self.state.passwd, name);
                if !self.keeps_group {
                    remove(&mut self.state.group, name);
                }
                (0, vec![])
            }
            ("groupdel", [name]) => {
                remove(&mut self.state.group, name);
                (0, vec![])
            }
            ("systemd-creds", ["encrypt", "--name=space-kek", "-", path]) => {
                assert_eq!(input.len(), KEY_LENGTH);
                fs::write(path, sealed(input)).unwrap();
                (0, vec![])
            }
            ("systemd-creds", ["decrypt", "--name=space-kek", path, "-"]) => {
                let mut key = sealed(&fs::read(path).unwrap());
                key[0] ^= u8::from(self.wrong_key);
                (0, key)
            }
            ("systemd-run", [.., "-j", "address", "show"]) => {
                let mut addresses = vec![serde_json::json!({"local":"127.0.0.1"})];
                if let Some(ip) = self.global_address {
                    addresses.push(serde_json::json!({"local":ip}));
                }
                (
                    0,
                    serde_json::to_vec(&serde_json::json!([{"addr_info":addresses}])).unwrap(),
                )
            }
            ("systemd-run", [.., "-c", PROBE]) => (self.probe_failure.unwrap_or(0), vec![]),
            ("systemd-run", [.., "-c", FIREWALL_PROBE]) => {
                (self.firewall_failure.unwrap_or(0), vec![])
            }
            ("systemd-run", [.., "-c", REMOVE_TABLE, NFT, rules]) => {
                self.unfiltered.push((*rules).to_owned());
                (0, vec![])
            }
            ("systemctl", ["daemon-reload"]) => {
                self.loaded.clear();
                for entry in fs::read_dir(&self.units).unwrap() {
                    let directory = entry.unwrap().path();
                    let name = directory.file_stem().unwrap().to_str().unwrap();
                    if let Ok(contents) = fs::read_to_string(directory.join(DROP_IN)) {
                        self.loaded.insert(name.to_owned(), contents);
                    }
                }
                (0, vec![])
            }
            ("systemctl", ["show", _, "--", unit]) => (0, self.show(unit).into_bytes()),
            ("systemctl", ["start", unit]) => {
                self.state.active.insert((*unit).to_owned());
                self.set_populated(unit, true);
                (0, vec![])
            }
            ("systemctl", ["enable", unit]) => {
                self.state.enabled.insert((*unit).to_owned());
                (0, vec![])
            }
            ("systemctl", ["disable", unit]) => {
                self.state.enabled.remove(*unit);
                (0, vec![])
            }
            ("systemctl", ["stop", unit]) => {
                if self.state.active.remove(*unit) && self.survives == 0 {
                    self.set_populated(unit, false);
                }
                (0, vec![])
            }
            ("systemctl", ["kill", "--kill-whom=all", "--signal=SIGKILL", unit]) => {
                self.survives = self.survives.saturating_sub(1);
                if self.survives == 0 {
                    self.set_populated(unit, false);
                }
                (0, vec![])
            }
            _ => panic!("unexpected command: {program} {arguments:?}"),
        }
    }

    fn show(&self, unit: &str) -> String {
        let last = |name: &str| {
            self.loaded
                .get(unit)
                .and_then(|contents| {
                    let mut lines = contents.lines().rev();
                    lines.find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
                })
                .unwrap_or_default()
        };
        let load = last("ExecStartPre");
        let load = match load.strip_prefix('+') {
            Some(command) => format!(
                "ExecStartPreEx={{ path={NFT} ; argv[]={} ; flags=privileged ; pid=0 }}\n",
                command.replace('\'', "")
            ),
            None => String::new(),
        };
        let active = self.state.active.contains(unit);
        let group = self.group(unit).exists();
        format!(
            "LoadState=loaded\nNeedDaemonReload=no\nActiveState={}\nControlGroup={}\n\
             IPAddressDeny={}\nIPAddressAllow={}{}\nSlice={}\n{load}",
            if active { "active" } else { "inactive" },
            if group {
                format!("/macro.slice/{unit}")
            } else {
                String::new()
            },
            last("IPAddressDeny"),
            last("IPAddressAllow"),
            if self.allowed_slice == Some(unit) {
                "127.0.0.53/32"
            } else {
                self.also_allowed
            },
            match unit {
                "-.slice" => "",
                "system.slice" => "-.slice",
                _ => "system.slice",
            },
        )
    }

    fn group(&self, unit: &str) -> PathBuf {
        self.cgroups.join("macro.slice").join(unit)
    }

    /// systemd removes an empty group.
    fn set_populated(&self, unit: &str, populated: bool) {
        let group = self.group(unit);
        if populated {
            fs::create_dir_all(&group).unwrap();
            fs::write(group.join("cgroup.events"), "populated 1\nfrozen 0\n").unwrap();
        } else if group.exists() {
            fs::remove_dir_all(group).unwrap();
        }
    }
}

fn has(entries: &[String], name: &str, number: &str) -> bool {
    entries.iter().any(|entry| {
        let fields: Vec<_> = entry.split(':').collect();
        fields[0] == name || fields[2] == number
    })
}

fn remove(entries: &mut Vec<String>, name: &str) {
    entries.retain(|entry| entry.split(':').next() != Some(name));
}

/// Its own inverse, and different from the key.
fn sealed(key: &[u8]) -> Vec<u8> {
    key.iter().map(|byte| byte ^ 0x5a).collect()
}

struct Machine {
    directory: Spaces,
    world: Arc<Mutex<World>>,
}

impl Machine {
    fn new() -> Self {
        let directory = Spaces::new();
        let units = directory.path().join("units");
        let cgroups = directory.path().join("cgroups");
        fs::create_dir(&units).unwrap();
        fs::create_dir(&cgroups).unwrap();
        fs::write(cgroups.join("cgroup.controllers"), "").unwrap();
        let world = World {
            units,
            cgroups,
            ..World::default()
        };
        Self {
            directory,
            world: Arc::new(Mutex::new(world)),
        }
    }

    /// Every call starts a new host.
    fn system(&self) -> UbuntuSystem {
        let world = self.world();
        UbuntuSystem {
            executor: Box::new(Tools(self.world.clone())),
            units: world.units.clone(),
            cgroups: world.cgroups.clone(),
            pause: Duration::ZERO,
            filters: false,
        }
    }

    fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap()
    }

    fn state(&self) -> State {
        self.world().state.clone()
    }

    fn calls(&self) -> Vec<String> {
        std::mem::take(&mut self.world().calls)
    }

    /// Commands that are not questions.
    fn changes(&self) -> Vec<String> {
        let mut calls = self.calls();
        calls.retain(|call| {
            !call.starts_with("getent")
                && !call.starts_with("systemctl show")
                && !call.ends_with("ip -j address show")
        });
        calls
    }

    fn drop_in(&self, id: &str) -> PathBuf {
        let directory = format!("{}.d", unit(&space(id)));
        self.world().units.join(directory).join(DROP_IN)
    }

    /// Stop `operation` before and after each command, then repeat it on a new
    /// host. The result must be the one of an operation that was never stopped.
    fn survives_stops(
        prepare: impl Fn(&Machine),
        operation: impl Fn(&mut UbuntuSystem) -> io::Result<()>,
    ) {
        let end = |machine: &Machine| {
            operation(&mut machine.system()).unwrap();
            let drop_ins = [A, B].map(|id| fs::read(machine.drop_in(id)).ok());
            // What systemd remembers of a removed unit has no effect.
            let mut loaded = machine.world().loaded.clone();
            loaded.retain(|unit, _| machine.world().units.join(format!("{unit}.d")).exists());
            (machine.state(), drop_ins, loaded)
        };
        let reference = Machine::new();
        prepare(&reference);
        reference.calls();
        let expected = end(&reference);
        let steps = reference.calls().len();
        assert!(steps > 1);
        for step in 0..steps {
            for after in [false, true] {
                let machine = Machine::new();
                prepare(&machine);
                machine.world().stop = Some((step, after));
                // An ignored failure is allowed, if the result is right.
                let _ = operation(&mut machine.system());
                assert!(machine.world().stop.is_none());
                assert_eq!(end(&machine), expected, "step {step}, after: {after}");
            }
        }
        // Repeating a finished operation changes nothing.
        assert_eq!(end(&reference), expected);
    }
}

fn space(id: &str) -> ServerSpaceId {
    ServerSpaceId::parse(id).unwrap()
}

fn passwd(id: &str, uid: u32) -> String {
    format!("ms-{id}:x:{uid}:{uid}::/var/lib/macro-server/spaces/{id}/home:/usr/sbin/nologin")
}

fn group(id: &str, gid: u32) -> String {
    format!("ms-{id}:x:{gid}:")
}

fn with_account(machine: &Machine, id: &str, uid: u32) {
    let mut world = machine.world();
    world.state.passwd.push(passwd(id, uid));
    world.state.group.push(group(id, uid));
}

#[test]
fn the_highest_id_covers_accounts_and_groups_of_the_range_only() {
    let machine = Machine::new();
    let mut system = machine.system();
    let person = "demo:x:1000:1000:Demo:/home/demo:/bin/bash";
    machine.world().state = State {
        passwd: vec![person.into(), "nobody:x:65534:65534::/:/bin/false".into()],
        group: vec!["demo:x:1000:".into(), "other:x:80000:".into()],
        ..State::default()
    };
    assert_eq!(system.highest_id().unwrap(), None);
    with_account(&machine, A, 70_003);
    assert_eq!(system.highest_id().unwrap(), Some(70_003));
    machine.world().state.group.push("left:x:70007:demo".into());
    assert_eq!(system.highest_id().unwrap(), Some(70_007));
    let primary = "legacy:x:1001:79999::/:/bin/false";
    machine.world().state.passwd.push(primary.into());
    assert_eq!(system.highest_id().unwrap(), Some(79_999));

    // An incomplete list could give a number that is already used.
    machine
        .world()
        .state
        .passwd
        .push("broken:x:many:1::/:/bin/sh".into());
    assert!(system.highest_id().is_err());
    machine.world().state.passwd.pop();
    machine.world().failing = vec![("getent group", 1)];
    assert!(system.highest_id().is_err());
}

#[test]
fn an_account_is_complete_missing_or_refused() {
    let machine = Machine::new();
    let mut system = machine.system();
    assert_eq!(system.account(&space(A)).unwrap(), None);
    machine.world().state.group.push(group(A, UID));
    assert_eq!(system.account(&space(A)).unwrap(), None);
    machine.world().state.passwd.push(passwd(A, UID));
    assert_eq!(system.account(&space(A)).unwrap(), Some(UID));

    let ours = passwd(A, UID);
    for (user, its_group) in [
        (ours.replace("/home:", ":"), Some(group(A, UID))),
        (
            ours.replace("/usr/sbin/nologin", "/bin/bash"),
            Some(group(A, UID)),
        ),
        (
            ours.replace("70001:70001", "70001:70002"),
            Some(group(A, UID)),
        ),
        (ours.clone(), Some(group(A, UID + 1))),
        (ours.clone(), None),
        (passwd(A, 1_000), Some(group(A, 1_000))),
    ] {
        machine.world().state.passwd = vec![user.clone()];
        machine.world().state.group = its_group.into_iter().collect();
        let error = system.account(&space(A)).unwrap_err();
        assert!(!error.to_string().contains(A));
        // Nothing foreign is ever completed or removed.
        machine.calls();
        assert!(system.create_account(&space(A), UID).is_err(), "{user}");
        assert!(system.remove_account(&space(A)).is_err(), "{user}");
        assert!(machine.changes().is_empty(), "{user}");
    }

    // A failed question is not a missing account.
    machine.world().failing = vec![("getent", 1)];
    assert!(system.account(&space(A)).is_err());
}

#[test]
fn accounts_are_created_like_the_installation_does() {
    let machine = Machine::new();
    machine.system().create_account(&space(A), UID).unwrap();
    assert_eq!(
        machine.changes(),
        [
            format!("groupadd --gid 70001 ms-{A}"),
            format!(
                "useradd --system --uid 70001 --gid 70001 --no-create-home --home-dir \
                 /var/lib/macro-server/spaces/{A}/home --shell /usr/sbin/nologin ms-{A}"
            ),
        ]
    );
    assert_eq!(machine.state().passwd, [passwd(A, UID)]);
    machine.system().create_account(&space(A), UID).unwrap();
    assert!(machine.changes().is_empty());
    assert!(machine.system().create_account(&space(A), UID + 1).is_err());
    assert!(machine.changes().is_empty());

    Machine::survives_stops(
        |machine| with_account(machine, B, UID + 1),
        |system| system.create_account(&space(A), UID),
    );
}

#[test]
fn a_number_in_use_or_out_of_range_is_refused_before_any_change() {
    for in_group in [false, true] {
        let machine = Machine::new();
        if in_group {
            machine.world().state.group.push("other:x:70001:".into());
        } else {
            let other = "other:x:70001:1000::/:/bin/false";
            machine.world().state.passwd.push(other.into());
        }
        let before = machine.state();
        for uid in [UID, 0, 1_000, 69_999, 80_000] {
            assert!(machine.system().create_account(&space(A), uid).is_err());
        }
        assert!(machine.changes().is_empty());
        assert_eq!(machine.state(), before);
    }
}

#[test]
fn removing_an_account_leaves_the_others() {
    for keeps_group in [false, true] {
        let prepare = |machine: &Machine| {
            machine.world().keeps_group = keeps_group;
            with_account(machine, A, UID);
            with_account(machine, B, UID + 1);
            for id in [A, B] {
                let mut system = machine.system();
                system.start_unit(&space(id), Kind::Guest).unwrap();
            }
            machine.system().stop_unit(&space(A)).unwrap();
        };
        let machine = Machine::new();
        prepare(&machine);
        machine.system().remove_account(&space(A)).unwrap();
        let state = machine.state();
        assert_eq!(state.passwd, [passwd(B, UID + 1)]);
        assert_eq!(state.group, [group(B, UID + 1)]);
        assert!(!machine.drop_in(A).parent().unwrap().exists());
        assert!(machine.drop_in(B).exists());
        Machine::survives_stops(prepare, |system| system.remove_account(&space(A)));
    }
}

#[test]
fn removing_an_account_keeps_the_files_of_the_administrator() {
    let machine = Machine::new();
    with_account(&machine, A, UID);
    machine.system().start_unit(&space(A), Kind::Guest).unwrap();
    let other = machine.drop_in(A).with_file_name("override.conf");
    fs::write(&other, "[Service]\n").unwrap();
    machine.system().remove_account(&space(A)).unwrap();
    assert!(other.exists() && !machine.drop_in(A).exists());
}

#[test]
fn an_account_with_a_process_is_kept() {
    let machine = Machine::new();
    with_account(&machine, A, UID);
    machine.world().failing = vec![("userdel", 8)];
    let error = machine.system().remove_account(&space(A)).unwrap_err();
    assert_eq!(error.to_string(), "userdel failed with code 8");
    assert_eq!(machine.state().group, [group(A, UID)]);
}

#[test]
fn owners_are_read_and_set_without_following_a_link() {
    let machine = Machine::new();
    let mut system = machine.system();
    let link = machine.directory.path().join("link");
    symlink("/etc/passwd", &link).unwrap();
    let own = system.owner(&link).unwrap();
    assert_eq!(own, system.owner(machine.directory.path()).unwrap());
    // The target belongs to root, so following the link would fail.
    if own.0 != 0 {
        assert_ne!(system.owner(Path::new("/etc/passwd")).unwrap(), own);
        system.set_owner(&link, own.0, own.1).unwrap();
        assert!(lchown("/etc/passwd", Some(own.0), Some(own.1)).is_err());
    }
}

#[test]
fn a_key_is_random_sealed_and_checked() {
    let machine = Machine::new();
    let path = |name: &str| machine.directory.path().join(name);
    let mut system = machine.system();
    system.seal_new_key(&path("a")).unwrap();
    system.seal_new_key(&path("b")).unwrap();
    let key = fs::read(path("a")).unwrap();
    assert_eq!(key.len(), KEY_LENGTH);
    assert_ne!(key, fs::read(path("b")).unwrap());
    let name = path("a").to_str().unwrap().to_owned();
    assert_eq!(
        machine.calls()[..2],
        [
            format!("systemd-creds encrypt --name=space-kek - {name}"),
            format!("systemd-creds decrypt --name=space-kek {name} -"),
        ]
    );

    // An existing key, or a link, is never replaced.
    symlink("missing", path("link")).unwrap();
    for name in ["a", "link"] {
        let error = system.seal_new_key(&path(name)).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AlreadyExists);
    }
    assert!(system.seal_new_key(Path::new("--help")).is_err());
    assert!(machine.calls().is_empty());
    assert_eq!(fs::read(path("a")).unwrap(), key);

    // A key that cannot be read back is not kept.
    machine.world().wrong_key = true;
    assert!(system.seal_new_key(&path("c")).is_err());
    machine.world().wrong_key = false;
    for command in ["systemd-creds encrypt", "systemd-creds decrypt"] {
        machine.world().failing = vec![(command, 1)];
        assert!(system.seal_new_key(&path("c")).is_err());
    }
    assert!(!path("c").exists());
}

#[test]
fn the_unit_of_the_owner_is_started_then_enabled() {
    let machine = Machine::new();
    let name = unit(&space(A));
    machine.system().start_unit(&space(A), Kind::Owner).unwrap();
    assert_eq!(
        machine.calls(),
        [
            format!("systemctl start {name}"),
            format!("systemctl enable {name}")
        ]
    );
    assert!(!machine.drop_in(A).exists());

    let machine = Machine::new();
    machine.world().failing = vec![("systemctl start", 1)];
    assert!(machine.system().start_unit(&space(A), Kind::Owner).is_err());
    assert!(machine.state().enabled.is_empty());
}

#[test]
fn a_guest_starts_only_after_its_networks_are_denied() {
    let machine = Machine::new();
    with_account(&machine, A, UID);
    let name = unit(&space(A));
    machine.world().state.enabled.insert(name.clone());
    let mut system = machine.system();
    system.start_unit(&space(A), Kind::Guest).unwrap();
    let changes = machine.changes();
    let steps: Vec<_> = changes
        .iter()
        .map(|call| call.split(' ').take(2).collect::<Vec<_>>().join(" "))
        .collect();
    assert_eq!(
        steps,
        [
            "systemctl disable",
            "systemctl stop",
            "systemctl daemon-reload",
            "systemd-run --quiet",
            "systemd-run --quiet",
            "systemctl start",
        ]
    );
    // The proof uses the same limits as the unit.
    let contents = fs::read_to_string(machine.drop_in(A)).unwrap();
    for name in ["IPAddressDeny", "IPAddressAllow"] {
        let value = contents.lines().rev().find(|line| line.starts_with(name));
        assert!(changes[3].contains(&format!("--property={} ", value.unwrap())));
    }
    let load = contents
        .lines()
        .find(|line| line.starts_with("ExecStartPre="))
        .unwrap();
    assert!(changes[4].contains(&format!("--property={load} ")));
    // Otherwise the static filter would hide a firewall that does nothing.
    assert!(!changes[4].contains("IPAddressDeny"));
    assert!(machine.state().active.contains(&name));
    assert!(!machine.state().enabled.contains(&name));

    // Nothing is stopped, written or proven again while all is in place.
    let written = machine.drop_in(A).metadata().unwrap().ino();
    system.start_unit(&space(A), Kind::Guest).unwrap();
    assert_eq!(
        machine.changes(),
        [
            format!("systemctl disable {name}"),
            format!("systemctl start {name}")
        ]
    );
    assert_eq!(machine.drop_in(A).metadata().unwrap().ino(), written);

    // A changed file is replaced while the unit is stopped.
    fs::write(machine.drop_in(A), "[Service]\nIPAddressAllow=any\n").unwrap();
    system.start_unit(&space(A), Kind::Guest).unwrap();
    assert_eq!(machine.changes()[1], format!("systemctl stop {name}"));
    assert_eq!(fs::read_to_string(machine.drop_in(A)).unwrap(), contents);

    Machine::survives_stops(
        |machine| with_account(machine, A, UID),
        |system| system.start_unit(&space(A), Kind::Guest),
    );
}

#[test]
fn a_guest_without_proven_limits_is_stopped() {
    type Fault = fn(&mut World);
    let faults: [(&str, Fault); 10] = [
        ("system slice exception", |world| {
            world.allowed_slice = Some("system.slice")
        }),
        ("root slice exception", |world| {
            world.allowed_slice = Some("-.slice")
        }),
        ("no filter", |world| world.probe_failure = Some(3)),
        ("no firewall", |world| world.firewall_failure = Some(1)),
        ("no account", |world| world.state.passwd.clear()),
        ("no resolver", |world| world.probe_failure = Some(2)),
        ("no address inventory", |world| {
            world.failing = vec![("systemd-run", 1)]
        }),
        ("no reload", |world| {
            world.loaded.clear();
            world.failing = vec![("systemctl daemon-reload", 1)];
        }),
        ("wider exception", |world| {
            world.also_allowed = " 10.0.0.0/8"
        }),
        ("unreadable drop-in", |world| {
            let path = world
                .units
                .join(format!("{}.d", unit(&space(A))))
                .join(DROP_IN);
            fs::remove_file(&path).unwrap();
            fs::create_dir(&path).unwrap();
        }),
    ];
    for (name, fault) in faults {
        let machine = Machine::new();
        with_account(&machine, A, UID);
        // Both were started before the machine changed.
        machine.system().start_unit(&space(A), Kind::Guest).unwrap();
        machine.system().start_unit(&space(B), Kind::Owner).unwrap();
        machine.calls();
        fault(&mut machine.world());
        assert!(
            machine.system().start_unit(&space(A), Kind::Guest).is_err(),
            "{name}"
        );
        let calls = machine.changes();
        assert!(
            !calls.iter().any(|call| call.starts_with("systemctl start")),
            "{name}"
        );
        let other = BTreeSet::from([unit(&space(B))]);
        assert_eq!(machine.state().active, other, "{name}");
        assert_eq!(machine.state().enabled, other, "{name}");
    }
}

#[test]
fn the_loaded_limits_may_only_be_stricter() {
    let shown = |deny: &str, allow: &str, reload: &str| {
        BTreeMap::from(
            [
                ("LoadState", "loaded"),
                ("NeedDaemonReload", reload),
                ("IPAddressDeny", deny),
                ("IPAddressAllow", allow),
                ("ExecStartPreEx", LOAD),
            ]
            .map(|(name, value)| (name.to_owned(), value.to_owned())),
        )
    };
    const LOAD: &str =
        "{ path=/usr/sbin/nft ; argv[]=/usr/sbin/nft rules ; flags=privileged ; pid=0 }";
    let is_isolated =
        |shown: &BTreeMap<String, String>| super::is_isolated(shown, &BTreeSet::new(), "rules");
    let all = DENIED.join(" ");
    let more = format!("203.0.113.0/24 {all}");
    assert!(is_isolated(&shown(&all, "", "no")).unwrap());
    assert!(is_isolated(&shown(&more, "", "no")).unwrap());
    assert!(!is_isolated(&shown(&all, "", "yes")).unwrap());
    assert!(!is_isolated(&shown(&all, "127.0.0.53/32", "no")).unwrap());
    assert!(!is_isolated(&shown(&all, "127.0.0.0/8", "no")).unwrap());
    assert!(!is_isolated(&shown(&DENIED[1..].join(" "), "", "no")).unwrap());
    assert!(is_isolated(&BTreeMap::new()).is_err());

    // The rules must be loaded as root, and a failure must prevent the start.
    let mut unit = shown(&all, "", "no");
    let other = "{ path=/usr/bin/true ; argv[]=/usr/bin/true ; flags= ; pid=0 }";
    for (commands, expected) in [
        (format!("{other}\n{LOAD}\n{other}"), true),
        (other.into(), false),
        (LOAD.replace("nft rules", "nft other"), false),
        (LOAD.replace("flags=privileged", "flags="), false),
        (
            LOAD.replace("flags=privileged", "flags=ignore-failure privileged"),
            false,
        ),
    ] {
        unit.insert("ExecStartPreEx".into(), commands.clone());
        assert_eq!(is_isolated(&unit).unwrap(), expected, "{commands}");
    }
    unit.remove("ExecStartPreEx");
    assert!(!is_isolated(&unit).unwrap());
}

#[test]
fn a_stop_returns_once_no_process_is_left() {
    let prepare = |machine: &Machine| {
        for id in [A, B] {
            machine
                .system()
                .start_unit(&space(id), Kind::Owner)
                .unwrap();
        }
        machine.world().survives = 3;
    };
    let machine = Machine::new();
    prepare(&machine);
    machine.calls();
    machine.system().stop_unit(&space(A)).unwrap();
    let name = unit(&space(A));
    let kill = format!("systemctl kill --kill-whom=all --signal=SIGKILL {name}");
    assert_eq!(
        machine.changes(),
        [
            format!("systemctl disable {name}"),
            format!("systemctl stop {name}"),
            kill.clone(),
            kill.clone(),
            kill,
        ]
    );
    let other = BTreeSet::from([unit(&space(B))]);
    assert_eq!(machine.state().active, other);
    assert_eq!(machine.state().enabled, other);
    Machine::survives_stops(prepare, |system| system.stop_unit(&space(A)));

    // A unit that never started is already stopped.
    Machine::new().system().stop_unit(&space(A)).unwrap();
}

#[test]
fn an_unproven_stop_is_an_error() {
    let started = || {
        let machine = Machine::new();
        machine.system().start_unit(&space(A), Kind::Owner).unwrap();
        machine
    };
    let machine = started();
    machine.world().survives = u32::MAX;
    let error = machine.system().stop_unit(&space(A)).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::TimedOut);

    let machine = started();
    machine.world().failing = vec![("systemctl stop", 1)];
    assert!(machine.system().stop_unit(&space(A)).is_err());

    // The process is stopped even if the unit cannot be disabled.
    let machine = started();
    machine.world().failing = vec![("systemctl disable", 1)];
    assert!(machine.system().stop_unit(&space(A)).is_err());
    assert!(machine.state().active.is_empty());

    let machine = started();
    fs::remove_file(machine.world().cgroups.join("cgroup.controllers")).unwrap();
    assert!(machine.system().stop_unit(&space(A)).is_err());
}

/// Harmless programs of the base system, run for real.
#[test]
fn tools_get_their_input_and_a_clean_environment() {
    let key = [7; KEY_LENGTH];
    let output = Processes.run("/usr/bin/cat", &[], &key).unwrap();
    assert_eq!((output.code, &output.stdout[..]), (Some(0), &key[..]));
    let output = Processes.run("/usr/bin/env", &[], &[]).unwrap();
    let mut variables: Vec<_> = text(&output.stdout).unwrap().lines().collect();
    variables.sort_unstable();
    assert_eq!(
        variables,
        ["LC_ALL=C", "PATH=/usr/sbin:/usr/bin:/sbin:/bin"]
    );
    // A tool that fails without reading its input reports its own code.
    let output = Processes
        .run("/usr/bin/bash", &["-c", "exit 3"], &key)
        .unwrap();
    assert_eq!(output.code, Some(3));
    assert!(Processes
        .run("/usr/bin/macro-missing-tool", &[], &[])
        .is_err());

    // The real format of an entry.
    let mut system = UbuntuSystem::new();
    let root = system.entry(Database::Passwd, "root").unwrap().unwrap();
    assert_eq!(root.number(2).unwrap(), 0);
    assert!(system
        .entry(Database::Group, "ms-missing")
        .unwrap()
        .is_none());
    // Without a filter, the probes must not succeed.
    for probe in [PROBE, FIREWALL_PROBE] {
        let output = Processes.run("/usr/bin/bash", &["-c", probe], &[]).unwrap();
        assert_eq!(output.code, Some(3));
    }
    // Removing the rules is not an error once nftables is gone, and only then.
    for (tool, code) in [("/usr/bin/macro-missing-tool", 0), ("/usr/bin/false", 1)] {
        let output = Processes
            .run("/usr/bin/bash", &["-c", REMOVE_TABLE, tool, "rules"], &[])
            .unwrap();
        assert_eq!(output.code, Some(code));
    }
}

/// The package prepares the owner's space with the same names and limits.
#[test]
fn the_package_and_the_host_agree() {
    macro_rules! package {
        ($name:literal) => {
            include_str!(concat!(
                "../../../../../../dev/macro-server/package/",
                $name
            ))
        };
    }
    let setup = package!("macro-server-setup");
    for expected in [
        format!("first_uid={}\n", UIDS.start()),
        format!("last_uid={}\n", UIDS.end()),
        "state=/var/lib/macro-server\n".into(),
        "account=ms-$id\n".into(),
        "root=$state/spaces/$id\n".into(),
        "useradd --system --uid \"$new_uid\" --gid \"$new_uid\" --no-create-home".into(),
        format!("--home-dir \"$root/home\" --shell {SHELL} \"$account\""),
        format!("systemd-creds encrypt {KEY_NAME} -"),
        "unit=macro-server@$id.service\n".into(),
    ] {
        assert!(setup.contains(&expected), "{expected}");
    }
    let service = package!("macro-server@.service");
    for expected in [
        "User=ms-%i\n",
        "Group=ms-%i\n",
        "HOME=/var/lib/macro-server/spaces/%i/home\n",
        "LoadCredentialEncrypted=space-kek:",
        "KillMode=control-group\n",
    ] {
        assert!(service.contains(expected), "{expected}");
    }
}

#[test]
fn the_guest_filter_covers_the_machines_own_global_addresses() {
    let local = local_addresses(
        br#"[{"addr_info":[{"local":"::1"},{"local":"10.1.2.3"}]},
        {"addr_info":[{"local":"192.0.2.7"},{"local":"2001:db8::4"},{"local":"192.0.2.7"}]}]"#,
    )
    .unwrap();
    assert_eq!(
        local,
        BTreeSet::from(["192.0.2.7/32".into(), "2001:db8::4/128".into()])
    );
    let mut world = World::default();
    let name = unit(&space(A));
    let rules = firewall(&space(A), UID);
    for (addresses, expected) in [(BTreeSet::new(), false), (local.clone(), true)] {
        world
            .loaded
            .insert(name.clone(), guest_network(&addresses, &rules));
        let shown = world
            .show(&name)
            .lines()
            .map(|line| {
                let (k, v) = line.split_once('=').unwrap();
                (k.to_string(), v.to_string())
            })
            .collect();
        assert_eq!(is_isolated(&shown, &local, &rules).unwrap(), expected);
    }
    for bad in [
        "[]",
        "[{}]",
        r#"[{"addr_info":[{"local":"127.0.0.1"},{"local":"invalid"}]}]"#,
    ] {
        assert!(local_addresses(bad.as_bytes()).is_err());
    }
}

#[test]
fn the_next_guest_start_replaces_an_outdated_network_filter() {
    let machine = Machine::new();
    with_account(&machine, A, UID);
    let mut system = machine.system();
    machine.world().global_address = Some("192.0.2.7");
    system.start_unit(&space(A), Kind::Guest).unwrap();
    let contents = || fs::read_to_string(machine.drop_in(A)).unwrap();
    assert!(contents().contains("192.0.2.7/32"));
    machine.calls();
    machine.world().global_address = Some("2001:db8::4");
    system.start_unit(&space(A), Kind::Guest).unwrap();
    assert_eq!(
        machine.changes()[1],
        format!("systemctl stop {}", unit(&space(A)))
    );
    assert!(contents().contains("2001:db8::4/128"));
    assert!(!contents().contains("192.0.2.7/32"));
}

#[test]
fn the_firewall_only_concerns_one_guest() {
    let rules = firewall(&space(A), UID);
    let table = format!("table inet macro_server_{A}");
    // One transaction: the previous rules apply until the new ones do.
    assert!(rules.starts_with(&format!("add {table}; delete {table}; {table} {{ ")));
    assert_eq!(rules.matches("table ").count(), 3);
    assert!(!rules.contains("flush"));
    // Every rule names the account. Nothing else is dropped.
    let drops: Vec<_> = rules.split("; ").filter(|r| r.ends_with("drop")).collect();
    assert_eq!(drops.len(), 4);
    assert!(drops
        .iter()
        .all(|rule| rule.starts_with(&format!("meta skuid {UID} "))));
    // It is one quoted argument, without any specifier or variable of systemd.
    assert!(!rules.contains(['\'', '"', '\\', '%', '$', '\n']));
}

#[test]
fn removing_a_guest_removes_its_rules_after_its_account() {
    let machine = Machine::new();
    with_account(&machine, A, UID);
    with_account(&machine, B, UID + 1);
    let mut system = machine.system();
    system.start_unit(&space(A), Kind::Guest).unwrap();
    system.stop_unit(&space(A)).unwrap();
    machine.calls();
    // A failure keeps the drop-in, so the next attempt removes the rules.
    machine.world().failing = vec![("systemd-run", 1)];
    assert!(system.remove_account(&space(A)).is_err());
    assert!(machine.drop_in(A).exists());
    machine.world().failing.clear();
    system.remove_account(&space(A)).unwrap();
    assert!(!machine.drop_in(A).exists());
    assert_eq!(machine.world().unfiltered, [no_firewall(&space(A))]);
    let changes = machine.changes();
    assert!(changes[0].starts_with("userdel "));
    // The owner needs neither the rules nor nftables.
    system.remove_account(&space(B)).unwrap();
    assert!(!machine
        .calls()
        .iter()
        .any(|call| call.starts_with("systemd-run")));
}
