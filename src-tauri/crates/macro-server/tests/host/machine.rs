//! Simulated machine and relay. Files are real, below a temporary directory.
use super::support::{set_mode, Spaces, A as OWNER};
use macro_server::{host::*, identity::ServerSpaceId};
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    fmt::Debug,
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    rc::Rc,
};

pub const OWNER_UID: u32 = 70_000;
pub const RETENTION: i64 = 1_000;
pub const EXPIRY: i64 = 5_000;
pub const OLIVE: &str = "acct_demo_olive";
pub const ALICE: &str = "acct_demo_alice";
pub const BOB: &str = "acct_demo_bob";

pub type TestHost = Host<FakeSystem, Relay>;

#[derive(Default)]
struct World {
    accounts: BTreeMap<String, u32>,
    /// By inode, because a test cannot change the owner of a file.
    owners: BTreeMap<u64, (u32, u32)>,
    running: BTreeMap<String, bool>,
    calls: Vec<(&'static str, String)>,
    /// Remaining calls before the failure, and whether it follows the effect.
    failure: Option<(usize, bool)>,
    failed: bool,
    broken: Option<String>,
}

#[derive(Clone)]
pub struct FakeSystem(Rc<RefCell<World>>);

impl FakeSystem {
    fn call<T>(
        &self,
        name: &'static str,
        space: &str,
        effect: impl FnOnce(&mut World) -> io::Result<T>,
    ) -> io::Result<T> {
        let mut world = self.0.borrow_mut();
        world.calls.push((name, space.to_owned()));
        if world.broken.as_deref() == Some(space) {
            return Err(io::Error::other("broken"));
        }
        let failure = match world.failure {
            Some((0, after)) => {
                world.failure = None;
                world.failed = true;
                Some(after)
            }
            Some((left, after)) => {
                world.failure = Some((left - 1, after));
                None
            }
            None => None,
        };
        if failure == Some(false) {
            return Err(io::Error::other("stopped before"));
        }
        let result = effect(&mut world);
        if failure == Some(true) {
            return Err(io::Error::other("stopped after"));
        }
        result
    }
}

impl FakeSystem {
    /// Declare an account whose UID the host would not have chosen.
    #[allow(dead_code, reason = "used by the tests of the service")]
    pub fn adopt(&self, space: &ServerSpaceId, uid: u32) {
        let mut world = self.0.borrow_mut();
        world.accounts.insert(space.as_str().to_owned(), uid);
    }
}

/// Space named in a path of the state directory.
fn space_in(path: &Path) -> String {
    path.components()
        .filter_map(|part| part.as_os_str().to_str())
        .map(|part| part.strip_prefix(".new-").unwrap_or(part))
        .filter_map(|part| part.get(..26))
        .find(|part| ServerSpaceId::parse(part).is_ok())
        .unwrap()
        .to_owned()
}

impl System for FakeSystem {
    fn highest_id(&mut self) -> io::Result<Option<u32>> {
        self.call("highest_id", "", |world| {
            Ok(world.accounts.values().max().copied())
        })
    }

    fn account(&mut self, space: &ServerSpaceId) -> io::Result<Option<u32>> {
        let id = space.as_str();
        self.call("account", id, |world| Ok(world.accounts.get(id).copied()))
    }

    fn create_account(&mut self, space: &ServerSpaceId, uid: u32) -> io::Result<()> {
        let id = space.as_str();
        self.call("create_account", id, |world| {
            assert!(world
                .accounts
                .iter()
                .all(|(other, used)| other == id || *used != uid));
            world.accounts.insert(id.to_owned(), uid);
            Ok(())
        })
    }

    fn remove_account(&mut self, space: &ServerSpaceId) -> io::Result<()> {
        let id = space.as_str();
        self.call("remove_account", id, |world| {
            world.accounts.remove(id);
            Ok(())
        })
    }

    fn owner(&mut self, path: &Path) -> io::Result<(u32, u32)> {
        self.call("owner", &space_in(path), |world| Ok(owner_of(world, path)))
    }

    fn set_owner(&mut self, path: &Path, uid: u32, gid: u32) -> io::Result<()> {
        self.call("set_owner", &space_in(path), |world| {
            let inode = path.symlink_metadata()?.ino();
            world.owners.insert(inode, (uid, gid));
            Ok(())
        })
    }

    fn seal_new_key(&mut self, path: &Path) -> io::Result<()> {
        self.call("seal_new_key", &space_in(path), |world| {
            assert!(!path.exists());
            fs::write(path, "synthetic sealed key")?;
            // An inode may be used again after a removal.
            world.owners.remove(&path.symlink_metadata()?.ino());
            Ok(())
        })
    }

    fn start_unit(&mut self, space: &ServerSpaceId, _: Kind) -> io::Result<()> {
        let id = space.as_str();
        self.call("start_unit", id, |world| {
            world.running.insert(id.to_owned(), true);
            Ok(())
        })
    }

    fn stop_unit(&mut self, space: &ServerSpaceId) -> io::Result<()> {
        let id = space.as_str();
        self.call("stop_unit", id, |world| {
            world.running.insert(id.to_owned(), false);
            Ok(())
        })
    }
}

fn owner_of(world: &World, path: &Path) -> (u32, u32) {
    let metadata = path.symlink_metadata().unwrap();
    let real = (metadata.uid(), metadata.gid());
    world.owners.get(&metadata.ino()).copied().unwrap_or(real)
}

/// Accepts a readable statement, where a real verifier would check a signature.
pub struct Relay;

fn proof(claim: &AcceptanceClaim) -> Vec<u8> {
    format!("{claim:?}").into_bytes()
}

impl RelayVerifier for Relay {
    fn acceptance(&self, claim: &AcceptanceClaim, given: &[u8]) -> Result<(), HostError> {
        (given == proof(claim))
            .then_some(())
            .ok_or(HostError::ProofRefused)
    }

    fn replacement(&self, claim: &ReplacementClaim, given: &[u8]) -> Result<(), HostError> {
        (given == format!("{claim:?}").as_bytes())
            .then_some(())
            .ok_or(HostError::ProofRefused)
    }

    fn guest_authorization(
        &self,
        _: &str,
        _: &str,
        given: &[u8],
    ) -> Result<GuestAuthorization, HostError> {
        match given {
            b"active" => Ok(GuestAuthorization::Active),
            b"withdrawn" => Ok(GuestAuthorization::Withdrawn),
            _ => Err(HostError::ProofRefused),
        }
    }
}

/// Everything visible on the machine, by path or account.
pub type Snapshot = BTreeMap<String, String>;

pub struct Machine {
    directory: Spaces,
    system: FakeSystem,
}

impl Machine {
    /// State left by `macro-server-setup prepare`.
    pub fn new() -> Self {
        let machine = Self {
            directory: Spaces::new(),
            system: FakeSystem(Rc::default()),
        };
        set_mode(machine.directory.path(), 0o711);
        for (name, mode) in [
            ("host", 0o700),
            ("keys", 0o700),
            ("policy", 0o711),
            ("spaces", 0o711),
        ] {
            fs::create_dir(machine.path(name)).unwrap();
            set_mode(&machine.path(name), mode);
        }
        let id = space_id(OWNER);
        let mut system = machine.system();
        system.create_account(&id, OWNER_UID).unwrap();
        let root = machine.root(OWNER);
        for path in [
            root.clone(),
            root.join("data"),
            root.join("config"),
            root.join("home"),
        ] {
            fs::create_dir(&path).unwrap();
            set_mode(&path, 0o700);
            system.set_owner(&path, OWNER_UID, OWNER_UID).unwrap();
        }
        fs::write(machine.key(OWNER), "synthetic sealed key").unwrap();
        set_mode(&machine.key(OWNER), 0o600);
        let policy = machine.policy_path(OWNER);
        fs::write(&policy, "{}").unwrap();
        set_mode(&policy, 0o640);
        system
            .set_owner(&policy, root.metadata().unwrap().uid(), OWNER_UID)
            .unwrap();
        machine.record_owner("prepared");
        machine
    }

    pub fn record_owner(&self, phase: &str) {
        let record = self.path("host/owner-space");
        fs::write(&record, format!("{phase} {OWNER}\n")).unwrap();
        set_mode(&record, 0o600);
    }

    pub fn base(&self) -> PathBuf {
        self.directory.path().to_owned()
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.directory.path().join(name)
    }

    pub fn root(&self, id: &str) -> PathBuf {
        self.path("spaces").join(id)
    }

    pub fn key(&self, id: &str) -> PathBuf {
        self.path("keys").join(format!("{id}.cred"))
    }

    pub fn policy_path(&self, id: &str) -> PathBuf {
        self.path("policy").join(format!("{id}.json"))
    }

    pub fn policy(&self, id: &str) -> Value {
        serde_json::from_slice(&fs::read(self.policy_path(id)).unwrap()).unwrap()
    }

    pub fn system(&self) -> FakeSystem {
        self.system.clone()
    }

    pub async fn open(&self, now: i64) -> Result<TestHost, HostError> {
        Host::open(self.base(), self.system(), Relay, RETENTION, now).await
    }

    /// Restart where every recorded transition can finish.
    pub async fn resumed(&self, now: i64) -> TestHost {
        let mut host = self.open(now).await.unwrap();
        let failures = host.resume(now).await.unwrap();
        assert!(failures.is_empty(), "{failures:?}");
        host
    }

    /// Host whose owner is associated and may invite.
    pub async fn ready(&self) -> TestHost {
        let mut host = self.resumed(0).await;
        let owner = Peer(OWNER_UID);
        host.bind_space(owner, &account(OLIVE), "instance-olive", 0)
            .await
            .unwrap();
        host.update_guest_authorization(owner, b"active")
            .await
            .unwrap();
        host
    }

    /// Active guest space.
    pub async fn guest(&self, host: &mut TestHost, account_id: &str) -> HostedSpace {
        let name = account_id.rsplit('_').next().unwrap();
        let invitation = format!("invite-{name}-guest");
        invite(host, &invitation, account_id).await.unwrap();
        let space = accept(host, &invitation, account_id, 1).await.unwrap();
        let instance = format!("instance-{name}");
        bind(host, &space, &instance).await.unwrap()
    }

    /// Fail once, at the given operation from now.
    pub fn fail_at(&self, step: usize, after: bool) {
        self.system.0.borrow_mut().failure = Some((step, after));
    }

    /// Whether the failure happened. Later operations succeed in any case.
    pub fn failed(&self) -> bool {
        let mut world = self.system.0.borrow_mut();
        world.failure = None;
        world.failed
    }

    /// Fail every operation on one space.
    pub fn break_space(&self, space: &HostedSpace) {
        self.system.0.borrow_mut().broken = Some(space.space_id.as_str().to_owned());
    }

    pub fn repair(&self) {
        self.system.0.borrow_mut().broken = None;
    }

    pub fn reboot(&self) {
        self.system.0.borrow_mut().running.clear();
    }

    pub fn calls(&self) -> Vec<(&'static str, String)> {
        self.system.0.borrow().calls.clone()
    }

    pub fn forget_calls(&self) {
        self.system.0.borrow_mut().calls.clear();
    }

    pub fn space_count(&self) -> usize {
        fs::read_dir(self.path("spaces")).unwrap().count()
    }

    pub fn owner_and_mode(&self, path: &Path) -> (u32, u32) {
        let (uid, gid) = owner_of(&self.system.0.borrow(), path);
        assert_eq!(uid, gid);
        (uid, path.symlink_metadata().unwrap().mode() & 0o7777)
    }

    pub fn snapshot(&self) -> Snapshot {
        let world = self.system.0.borrow();
        let mut found = Snapshot::new();
        let mut directories = ["keys", "policy", "spaces"]
            .map(|name| self.path(name))
            .to_vec();
        while let Some(directory) = directories.pop() {
            for entry in fs::read_dir(directory).unwrap() {
                let path = entry.unwrap().path();
                let metadata = path.symlink_metadata().unwrap();
                let contents = if metadata.is_dir() {
                    directories.push(path.clone());
                    None
                } else {
                    Some(fs::read(&path).unwrap())
                };
                // A restart replaces each policy by the same one.
                let inode = (!path.starts_with(self.path("policy"))).then_some(metadata.ino());
                let state = (inode, metadata.mode(), owner_of(&world, &path), contents);
                found.insert(path.to_str().unwrap().to_owned(), format!("{state:?}"));
            }
        }
        for (id, uid) in &world.accounts {
            found.insert(format!("account {id}"), uid.to_string());
        }
        for (id, running) in &world.running {
            found.insert(format!("unit {id}"), running.to_string());
        }
        found
    }

    pub fn snapshot_without(&self, space: &HostedSpace) -> Snapshot {
        let mut snapshot = self.snapshot();
        snapshot.retain(|name, _| !name.contains(space.space_id.as_str()));
        snapshot
    }

    /// Make the next policies of a space impossible to prepare, so that every
    /// replacement fails before its rename. Return the obstacle.
    pub fn block_policy(&self, space: &HostedSpace) -> PathBuf {
        let name = format!("policy/.new-{}", space.space_id.as_str());
        let obstacle = self.path(&name);
        fs::create_dir(&obstacle).unwrap();
        obstacle
    }

    pub fn running(&self, id: &str) -> bool {
        let world = self.system.0.borrow();
        world.running.get(id).copied().unwrap_or(false)
    }

    pub fn assert_live(&self, space: &HostedSpace, admission: &str, reason: Option<&str>) {
        let id = space.space_id.as_str();
        assert!(self.running(id));
        assert_eq!(self.owner_and_mode(&self.root(id)), (space.uid, 0o700));
        let policy = self.policy(id);
        assert_eq!(policy["spaceId"], id);
        assert_eq!(policy["revision"], space.revision);
        assert_eq!(policy["admission"], admission);
        assert_eq!(policy["reason"], Value::from(reason));
        let known = space.account.as_ref().unwrap();
        assert_eq!(policy["account"]["accountId"], known.account_id.as_str());
        let metadata = self.policy_path(id).metadata().unwrap();
        assert_eq!(metadata.mode() & 0o7777, 0o640);
        let (_, group) = owner_of(&self.system.0.borrow(), &self.policy_path(id));
        assert_eq!(group, space.uid);
    }

    pub fn assert_withdrawn(&self, space: &HostedSpace) {
        let id = space.space_id.as_str();
        assert!(!self.running(id));
        assert!(!self.key(id).exists() && !self.policy_path(id).exists());
        if self.root(id).exists() {
            let host = self.path("host").metadata().unwrap().uid();
            assert_eq!(owner_of(&self.system.0.borrow(), &self.root(id)).0, host);
        }
    }
}

/// Compare two snapshots, and only name what differs.
#[track_caller]
pub fn assert_same(now: &Snapshot, before: &Snapshot) {
    let names = now.keys().chain(before.keys());
    let changed: Vec<_> = names
        .filter(|name| now.get(*name) != before.get(*name))
        .collect();
    assert!(changed.is_empty(), "{changed:?}");
}

pub fn space_id(id: &str) -> ServerSpaceId {
    ServerSpaceId::parse(id).unwrap()
}

pub fn account(account_id: &str) -> Account {
    Account {
        relay_origin: "https://relay.example".to_owned(),
        account_id: account_id.to_owned(),
    }
}

pub async fn invite(
    host: &mut TestHost,
    id: &str,
    account_id: &str,
) -> Result<Invitation, HostError> {
    host.create_invitation(Peer(OWNER_UID), id, account_id, EXPIRY, 0)
        .await
}

pub async fn accept(
    host: &mut TestHost,
    id: &str,
    account_id: &str,
    now: i64,
) -> Result<HostedSpace, HostError> {
    let proof = proof(&AcceptanceClaim {
        machine_id: host.machine_id().to_owned(),
        invitation_id: id.to_owned(),
        account: account(account_id),
    });
    let acceptance = Acceptance {
        invitation_id: id,
        account_id,
        proof: &proof,
    };
    host.accept_invitation(Peer(OWNER_UID), acceptance, now)
        .await
}

pub async fn bind(
    host: &mut TestHost,
    space: &HostedSpace,
    instance_id: &str,
) -> Result<HostedSpace, HostError> {
    let account = space.account.clone().unwrap();
    host.bind_space(Peer(space.uid), &account, instance_id, 1)
        .await
}

/// Proof that `former` is revoked and that `instance_id` follows it.
pub fn replacement_proof(
    host: &TestHost,
    space: &HostedSpace,
    former: &str,
    instance_id: &str,
) -> Vec<u8> {
    let claim = ReplacementClaim {
        machine_id: host.machine_id().to_owned(),
        space_id: space.space_id.clone(),
        account: space.account.clone().unwrap(),
        revoked_instance_id: former.to_owned(),
        instance_id: instance_id.to_owned(),
    };
    format!("{claim:?}").into_bytes()
}

/// Replace `former` with its valid proof.
pub async fn replace(
    host: &mut TestHost,
    space: &HostedSpace,
    former: &str,
    instance_id: &str,
) -> Result<HostedSpace, HostError> {
    let proof = replacement_proof(host, space, former, instance_id);
    let account = space.account.clone().unwrap();
    host.replace_instance(Peer(space.uid), &account, instance_id, &proof, 1)
        .await
}

#[track_caller]
pub fn assert_code<T: Debug>(result: Result<T, HostError>, code: &str) {
    assert_eq!(result.unwrap_err().code(), code);
}
