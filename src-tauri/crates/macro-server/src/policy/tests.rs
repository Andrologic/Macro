//! Admission under the policies that the real host code writes, with synthetic
//! accounts below a temporary directory. No test needs a privilege.
use super::*;
use crate::{
    identity::effective_uid,
    recovery::{
        back_up, release_hold, restore, resume_and_open, FormerStop, Reassociation, StopProof,
    },
    store::SpaceStore,
    support,
    vault::SpaceKey,
};
use machine::*;
use macro_server::host::{HostedSpace, Peer};
use std::{
    fs,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
};
use support::{set_mode, Spaces, A, B};

#[allow(dead_code, reason = "shared with the tests of the host")]
#[path = "../../tests/host/machine.rs"]
mod machine;

const RELAY: &str = "https://relay.example";

fn lock(id: &str, root: &Path) -> LockedSpace {
    SpaceContext::open(space_id(id), root.to_owned(), effective_uid())
        .unwrap()
        .lock()
        .unwrap()
}

async fn open_store(machine: &Machine, id: &str) -> SpaceStore {
    support::create_key(&machine.base());
    let key = SpaceKey::from_credentials(&machine.base()).unwrap();
    SpaceStore::open(lock(id, &machine.root(id)), key)
        .await
        .unwrap()
}

/// Gate that expects the files of this user, instead of those of `root`.
fn gate(store: &SpaceStore) -> PolicyGate {
    let gid = store.space().context().root().metadata().unwrap().gid();
    PolicyGate::with_owner(store.space(), effective_uid(), gid).unwrap()
}

impl PolicyGate {
    /// A synthetic host for the local HTTPS session, with a real policy file.
    pub(crate) fn for_local_owner(
        store: &SpaceStore,
        origin: &RelayOrigin,
        account_id: &str,
    ) -> Self {
        let gate = gate(store);
        let id = store.space().context().space_id();
        let file = gate
            .state
            .join("policy")
            .join(format!("{}.json", id.as_str()));
        let policy = serde_json::json!({
            "v": 1, "spaceId": id.as_str(), "revision": 2, "kind": "owner",
            "account": { "relayOrigin": origin.as_str(), "accountId": account_id },
            "admission": "open", "reason": null
        });
        fs::write(&file, policy.to_string()).unwrap();
        set_mode(&file, 0o640);
        gate
    }
}

/// What the association will record in the space.
async fn associate(store: &SpaceStore, origin: &str, account_id: &str, hold: &str) {
    sqlx::query(
        "UPDATE server_space SET hold = ?, relay_origin = ?, account_id = ?,
         instance_id = 'instance-demo', rights_validated_at_ms = 1",
    )
    .bind(hold)
    .bind(origin)
    .bind(account_id)
    .execute(store.pool())
    .await
    .unwrap();
}

async fn try_admit(gate: &PolicyGate, store: &SpaceStore) -> Result<(), AdmissionError> {
    let mut tx = store.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    let admission = gate.admit(&mut tx).await?;
    tx.commit().await.unwrap();
    admission.confirm()
}

#[track_caller]
fn assert_refused<T: fmt::Debug>(result: Result<T, AdmissionError>, expected: &str, code: &str) {
    let error = result.unwrap_err();
    assert_eq!(format!("{error:?}"), expected);
    assert_eq!(error.code(), code);
}

const CLOSED: &str = "SPACE_ADMISSION_CLOSED";
const MISMATCH: &str = "SPACE_IDENTITY_MISMATCH";

/// Active guest whose own database is associated.
async fn active_guest() -> (Machine, TestHost, HostedSpace, SpaceStore) {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let store = open_store(&machine, alice.space_id.as_str()).await;
    associate(&store, RELAY, ALICE, "none").await;
    (machine, host, alice, store)
}

#[tokio::test]
async fn an_owner_opens_its_storage_before_it_may_start_anything() {
    let machine = Machine::new();
    let mut host = machine.resumed(0).await;
    let store = open_store(&machine, A).await;
    let gate = gate(&store);
    let required = "Closed(AssociationRequired)";

    let policy = gate.storage().unwrap();
    assert_eq!((policy.kind(), policy.account()), (Kind::Owner, None));
    assert_eq!(policy.closed(), Some(ClosedReason::AssociationRequired));
    assert_refused(try_admit(&gate, &store).await, required, CLOSED);
    // The space alone cannot open its admission.
    let associated = crate::connect::association_store::tests::record_owner(&store, &gate).await;
    let binding = associated.binding();
    let confirmed = account(&binding.account_id);
    assert_refused(try_admit(&gate, &store).await, required, CLOSED);

    let owner = Peer(OWNER_UID);
    let space = host
        .bind_space(owner, &confirmed, &binding.instance_id, 0)
        .await
        .unwrap();
    let policy = gate.storage().unwrap();
    assert_eq!(policy.revision(), space.revision);
    assert_eq!(
        (policy.account(), policy.closed()),
        (Some(&confirmed), None)
    );
    try_admit(&gate, &store).await.unwrap();
}

#[test]
fn the_policy_of_the_installation_only_opens_the_storage() {
    let setup = include_str!("../../../../../dev/macro-server/package/macro-server-setup");
    let (_, rest) = setup.split_once("printf '{\"v\":1").unwrap();
    let (rest, _) = rest.split_once("\\n'").unwrap();
    let written = format!("{{\"v\":1{rest}\n").replace("%s", A);
    let policy = Policy::parse(written.as_bytes(), &space_id(A)).unwrap();
    assert_eq!(policy.closed(), Some(ClosedReason::AssociationRequired));
}

#[tokio::test]
async fn each_decision_of_the_host_applies_to_the_next_departure() {
    let (_machine, mut host, alice, store) = active_guest().await;
    let gate = gate(&store);
    let (root, owner, id) = (Peer(0), Peer(OWNER_UID), &alice.space_id);
    try_admit(&gate, &store).await.unwrap();

    host.suspend_space(root, id, 1).await.unwrap();
    assert_refused(try_admit(&gate, &store).await, "Closed(Suspended)", CLOSED);
    // Its current work may still finish, or continue after a restart.
    gate.storage().unwrap();
    host.unsuspend_space(root, id, 1).await.unwrap();
    try_admit(&gate, &store).await.unwrap();

    host.update_guest_authorization(owner, b"withdrawn")
        .await
        .unwrap();
    let withdrawn = "Closed(MachineAuthorizationWithdrawn)";
    assert_refused(try_admit(&gate, &store).await, withdrawn, CLOSED);
    gate.storage().unwrap();
    host.update_guest_authorization(owner, b"active")
        .await
        .unwrap();
    try_admit(&gate, &store).await.unwrap();
}

#[tokio::test]
async fn a_withdrawn_space_opens_nothing_even_with_an_older_policy() {
    let (machine, mut host, alice, store) = active_guest().await;
    let gate = gate(&store);
    let path = machine.policy_path(alice.space_id.as_str());
    let open = fs::read_to_string(&path).unwrap();
    host.retire_space(Peer(0), &alice.space_id, 1)
        .await
        .unwrap();
    for result in [gate.storage().map(drop), try_admit(&gate, &store).await] {
        assert_refused(result, "PolicyUnavailable", CLOSED);
    }

    // Seen by a process that the host has not stopped yet.
    let retired = open.replace(r#""open","reason":null"#, r#""closed","reason":"retired""#);
    write_policy(&path, &retired);
    assert_refused(gate.storage(), "Closed(Retired)", CLOSED);
    assert_refused(try_admit(&gate, &store).await, "Closed(Retired)", CLOSED);

    // A restored policy, once the root is no longer the one of the space.
    write_policy(&path, &open);
    let root = machine.root(alice.space_id.as_str());
    set_mode(&root, 0o711);
    for result in [gate.storage().map(drop), try_admit(&gate, &store).await] {
        assert_refused(result, "Space(Context(InvalidRoot))", "SPACE_ROOT_INVALID");
    }
}

#[tokio::test]
async fn a_policy_set_aside_by_the_host_admits_nothing() {
    let (machine, mut host, alice, store) = active_guest().await;
    let gate = gate(&store);
    let id = alice.space_id.as_str();
    let aside = machine.path(&format!("policy/.closed-{id}"));
    let obstacle = machine.block_policy(&alice);
    host.suspend_space(Peer(0), &alice.space_id, 1)
        .await
        .unwrap_err();
    // It still contains the open policy.
    let open = fs::read_to_string(&aside).unwrap();
    assert!(Policy::parse(open.as_bytes(), &alice.space_id)
        .unwrap()
        .closed()
        .is_none());
    assert_refused(try_admit(&gate, &store).await, "PolicyUnavailable", CLOSED);
    assert_refused(gate.storage(), "PolicyUnavailable", CLOSED);

    // Neither does a policy next to the mark.
    write_policy(&machine.policy_path(id), &open);
    assert_refused(try_admit(&gate, &store).await, "PolicyUnavailable", CLOSED);

    fs::remove_dir(&obstacle).unwrap();
    host.unsuspend_space(Peer(0), &alice.space_id, 2)
        .await
        .unwrap();
    assert!(!aside.exists());
    try_admit(&gate, &store).await.unwrap();
}

#[tokio::test]
async fn a_decision_between_the_commit_and_the_launch_is_seen() {
    let (_machine, mut host, alice, store) = active_guest().await;
    let gate = gate(&store);
    for (reopened, expected) in [(false, "Closed(Suspended)"), (true, "PolicyUnavailable")] {
        let mut tx = store.pool().begin().await.unwrap();
        let admission = gate.admit(&mut tx).await.unwrap();
        assert_eq!(admission.policy().account(), Some(&account(ALICE)));
        tx.commit().await.unwrap();
        host.suspend_space(Peer(0), &alice.space_id, 1)
            .await
            .unwrap();
        if reopened {
            host.unsuspend_space(Peer(0), &alice.space_id, 1)
                .await
                .unwrap();
        }
        assert_refused(admission.confirm(), expected, CLOSED);
        host.unsuspend_space(Peer(0), &alice.space_id, 1)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn a_departure_admitted_under_the_former_instance_does_not_start() {
    let (_machine, mut host, alice, store) = active_guest().await;
    let gate = gate(&store);
    let mut tx = store.pool().begin().await.unwrap();
    let admission = gate.admit(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    replace(&mut host, &alice, "instance-alice", "instance-alice-2")
        .await
        .unwrap();
    assert_refused(admission.confirm(), "PolicyUnavailable", CLOSED);
    try_admit(&gate, &store).await.unwrap();
}

/// Mandate of the only deployment, then state of its last departure.
async fn former_departure(store: &SpaceStore) -> (String, String) {
    sqlx::query_as(
        "SELECT mandate, (SELECT state FROM server_operations WHERE operation_id = 'op-former')
         FROM server_deployments",
    )
    .fetch_one(store.pool())
    .await
    .unwrap()
}

/// The backup, the restoration, the host and its policies are the real ones.
#[tokio::test]
async fn a_restored_space_changes_its_instance_without_its_former_departures() {
    let (former, new) = ("instance-alice", "instance-alice-2");
    let (machine, mut host, alice, store) = active_guest().await;
    let id = alice.space_id.as_str();
    let root = machine.root(id);
    let hash = "a".repeat(64);
    let artifact = "f".repeat(36);
    let content = format!(
        "BEGIN;
         UPDATE server_space SET instance_id = '{former}';
         INSERT INTO architect_projects (id, name) VALUES ('project', 'Synthetic');
         INSERT INTO architect_blueprints (id, project_id, name, artifact_id, storage_state)
             VALUES ('blueprint', 'project', 'Synthetic', '{artifact}', 'draft');
         INSERT INTO architect_versions
             (blueprint_id, number, revision, artifact_id, storage_state, archive_sha256)
             VALUES ('blueprint', 1, 1, '{artifact}', 'archive', '{hash}');
         INSERT INTO server_deployments VALUES ('deploy', 'system', 'enabled', 'active', 1);
         INSERT INTO server_deployment_revisions
             VALUES ('deploy', 1, 'blueprint', 1, '{hash}', '{{}}');
         INSERT INTO server_operations VALUES
             ('op-former', 'actor', 'run.start', 'deploy', '{hash}', 'accepted', NULL, 1);
         COMMIT;"
    );
    sqlx::raw_sql(sqlx::AssertSqlSafe(content))
        .execute(store.pool())
        .await
        .unwrap();
    store.close().await;
    let backup = machine.path("backup");
    back_up(lock(id, &root), &backup).await.unwrap();
    let report = restore(lock(id, &root), &backup).await.unwrap();
    assert_eq!(report.former_instances[0].instance_id, former);
    assert_eq!(report.uncertain_operations, ["op-former"]);

    support::create_key(&machine.base());
    let key = SpaceKey::from_credentials(&machine.base()).unwrap();
    let store = resume_and_open(lock(id, &root), key).await.unwrap();
    let gate = gate(&store);
    let stopped = ("revoked".to_owned(), "unknown".to_owned());
    // The host knows nothing of the restoration: its policy is still open.
    assert_eq!(gate.storage().unwrap().closed(), None);
    assert_refused(try_admit(&gate, &store).await, "Held", CLOSED);

    // Stopped once the policy is closed, before the new instance is recorded.
    assert_code(
        bind(&mut host, &alice, new).await,
        "SPACE_IDENTITY_MISMATCH",
    );
    machine.fail_at(2, false);
    let interrupted = replace(&mut host, &alice, former, new).await;
    assert!(machine.failed());
    assert_code(interrupted, "HOST_SYSTEM_FAILED");
    let required = "Closed(AssociationRequired)";
    assert_refused(try_admit(&gate, &store).await, required, CLOSED);
    drop(host);
    let mut host = machine.resumed(2).await;
    let known = host.own_space(Peer(alice.uid)).await.unwrap();
    assert_eq!(known.instance_id.as_deref(), Some(former));

    let replaced = replace(&mut host, &alice, former, new).await.unwrap();
    machine.assert_live(&replaced, "open", None);
    // The host alone reopens nothing.
    assert_refused(try_admit(&gate, &store).await, "Held", CLOSED);
    assert_eq!(former_departure(&store).await, stopped);

    let association = |instance: &str| Reassociation {
        relay_origin: RELAY.into(),
        account_id: ALICE.into(),
        instance_id: instance.into(),
        rights_generation: 1,
        rights_validated_at_ms: 1,
    };
    let stop = FormerStop {
        relay_origin: RELAY.into(),
        instance_id: former.into(),
        proof: StopProof::Acknowledged,
    };
    let stops = [stop];
    for (instance, stops) in [(new, &stops[..0]), (former, &stops[..])] {
        let refused = release_hold(&store, &association(instance), stops).await;
        assert_eq!(refused.unwrap_err().code(), "FORMER_SERVER_ACTIVE");
        assert_refused(try_admit(&gate, &store).await, "Held", CLOSED);
    }
    release_hold(&store, &association(new), &stops)
        .await
        .unwrap();
    // Only a new departure, under a new mandate, may now be admitted.
    try_admit(&gate, &store).await.unwrap();
    assert_eq!(former_departure(&store).await, stopped);
    assert_eq!(
        replace(&mut host, &alice, former, new).await.unwrap(),
        replaced
    );
    assert_code(
        bind(&mut host, &alice, former).await,
        "SPACE_IDENTITY_MISMATCH",
    );
}

#[tokio::test]
async fn the_database_must_be_free_and_bound_to_the_same_account() {
    let (machine, _host, alice, store) = active_guest().await;
    let gate = gate(&store);
    for hold in ["association", "restore"] {
        associate(&store, RELAY, ALICE, hold).await;
        assert_refused(try_admit(&gate, &store).await, "Held", CLOSED);
    }
    for (origin, account_id) in [
        (RELAY, BOB),
        ("https://other.example", ALICE),
        (RELAY, "ACCT_DEMO_ALICE"),
    ] {
        associate(&store, origin, account_id, "none").await;
        assert_refused(try_admit(&gate, &store).await, "AccountMismatch", MISMATCH);
    }
    associate(&store, RELAY, ALICE, "none").await;
    try_admit(&gate, &store).await.unwrap();

    // The transaction of another space.
    let other = open_store(&machine, A).await;
    associate(&other, RELAY, ALICE, "none").await;
    let foreign = "Space(ForeignDatabase)";
    assert_refused(try_admit(&gate, &other).await, foreign, MISMATCH);
    sqlx::query("DELETE FROM server_space")
        .execute(store.pool())
        .await
        .unwrap();
    assert_refused(try_admit(&gate, &store).await, foreign, MISMATCH);
    assert_ne!(alice.space_id.as_str(), A);
}

#[tokio::test]
async fn an_admission_keeps_other_writers_out_until_the_commit() {
    let (_machine, _host, _alice, store) = active_guest().await;
    let gate = gate(&store);
    let mut other = store.pool().acquire().await.unwrap();
    assert_refused(gate.admit(&mut other).await, "PolicyUnavailable", CLOSED);
    sqlx::query("PRAGMA busy_timeout = 0")
        .execute(&mut *other)
        .await
        .unwrap();
    let hold = "UPDATE server_space SET hold = 'restore'";
    // Not `BEGIN IMMEDIATE`: the admission takes the write lock itself.
    let mut tx = store.pool().begin().await.unwrap();
    let admission = gate.admit(&mut tx).await.unwrap();
    sqlx::query(hold).execute(&mut *other).await.unwrap_err();
    tx.commit().await.unwrap();
    admission.confirm().unwrap();
    sqlx::query(hold).execute(&mut *other).await.unwrap();
    assert_refused(try_admit(&gate, &store).await, "Held", CLOSED);
}

fn write_policy(path: &Path, contents: &str) {
    fs::write(path, contents).unwrap();
    set_mode(path, 0o640);
}

#[test]
fn only_the_exact_content_of_the_contract_is_accepted() {
    let id = space_id(A);
    let valid = format!(
        r#"{{"v":1,"spaceId":"{A}","revision":4,"kind":"guest","account":{{"relayOrigin":"{RELAY}","accountId":"{ALICE}"}},"admission":"open","reason":null}}"#
    );
    assert!(Policy::parse(valid.as_bytes(), &id).is_ok());
    let account = format!(r#"{{"relayOrigin":"{RELAY}","accountId":"{ALICE}"}}"#);
    for (from, to) in [
        (valid.as_str(), ""),
        (valid.as_str(), "{}"),
        (valid.as_str(), "null"),
        (r#""v":1"#, r#""v":2"#),
        (r#""v":1"#, r#""v":"1""#),
        (r#""v":1,"#, ""),
        (r#""v":1,"#, r#""v":1,"v":1,"#),
        (r#""v":1,"#, r#""v":1,"extra":true,"#),
        (A, "instance-demo"),
        (r#""revision":4"#, r#""revision":0"#),
        (r#""revision":4"#, r#""revision":4.5"#),
        ("guest", "Guest"),
        ("guest", "other"),
        // Neither a guest nor an open space may lack an account.
        (account.as_str(), "null"),
        (
            &format!(r#""guest","account":{account}"#),
            r#""owner","account":null"#,
        ),
        (&format!(r#""account":{account},"#), ""),
        (&format!(r#","accountId":"{ALICE}""#), ""),
        (ALICE, ""),
        (RELAY, "http://relay.example"),
        (r#""open""#, r#""closed""#),
        (r#""open""#, r#""other""#),
        (r#","reason":null"#, ""),
        (r#""reason":null"#, r#""reason":"suspended""#),
        (
            r#""open","reason":null"#,
            r#""closed","reason":"somethingNew""#,
        ),
        ("null}", "null}{}"),
    ] {
        assert!(valid.contains(from), "{from}");
        let changed = valid.replacen(from, to, 1);
        let refused = Policy::parse(changed.as_bytes(), &id);
        assert_refused(refused, "PolicyInvalid", CLOSED);
    }
    let other = valid.replacen(A, B, 1);
    let refused = Policy::parse(other.as_bytes(), &id);
    assert_refused(refused, "PolicyMismatch", MISMATCH);
}

#[tokio::test]
async fn only_a_file_that_the_host_alone_can_write_is_read() {
    let (machine, _host, alice, store) = active_guest().await;
    let id = alice.space_id.as_str();
    let path = machine.policy_path(id);
    let contents = fs::read_to_string(&path).unwrap();
    let gate = gate(&store);
    let refused = |expected| assert_refused(gate.storage(), expected, CLOSED);

    for mode in [0o600, 0o644, 0o660, 0o4640] {
        set_mode(&path, mode);
        refused("PolicyInvalid");
    }
    set_mode(&path, 0o640);
    for directory in [machine.base(), machine.path("policy")] {
        set_mode(&directory, 0o777);
        refused("PolicyInvalid");
        set_mode(&directory, 0o711);
    }

    let second = machine.path("second");
    fs::hard_link(&path, &second).unwrap();
    refused("PolicyInvalid");
    fs::remove_file(&path).unwrap();
    refused("PolicyUnavailable");
    symlink(&second, &path).unwrap();
    refused("PolicyUnavailable");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    refused("PolicyInvalid");
    fs::remove_dir(&path).unwrap();

    // Still valid JSON, but too large.
    let padding = " ".repeat(usize::try_from(MAX_POLICY).unwrap());
    write_policy(&path, &(contents.clone() + &padding));
    refused("PolicyInvalid");
    write_policy(&path, &contents);
    gate.storage().unwrap();

    // Files of another user or group. The installed gate only trusts `root`.
    let (uid, gid) = (gate.host_uid, gate.gid);
    for other in [
        PolicyGate::with_owner(store.space(), uid + 1, gid).unwrap(),
        PolicyGate::with_owner(store.space(), uid, gid + 1).unwrap(),
        PolicyGate::new(store.space()).unwrap(),
    ] {
        assert_refused(other.storage(), "PolicyInvalid", CLOSED);
    }
}

#[tokio::test]
async fn a_replacement_during_a_reading_is_not_a_refusal() {
    let (machine, _host, alice, store) = active_guest().await;
    let gate = gate(&store);
    let path = machine.policy_path(alice.space_id.as_str());
    let contents = fs::read_to_string(&path).unwrap();
    let new = machine.path("policy/.new-demo");
    // Replace the file between open and metadata, not at a random point
    // during a busy loop. The very last allowed attempt may still succeed.
    for replacements in [1, MAX_ATTEMPTS - 1, MAX_ATTEMPTS] {
        let mut attempts = 0;
        let result = gate.read_with(|path| {
            let file = PolicyGate::open_file(path)?;
            attempts += 1;
            if attempts <= replacements {
                write_policy(&new, &contents);
                fs::rename(&new, path)?;
            }
            Ok(file)
        });
        if replacements == MAX_ATTEMPTS {
            assert_eq!(attempts, MAX_ATTEMPTS);
            assert_refused(result, "PolicyInvalid", CLOSED);
        } else {
            assert_eq!(attempts, replacements + 1);
            assert_eq!(result.unwrap(), gate.storage().unwrap());
        }
    }
}

#[test]
fn a_root_outside_the_installation_has_no_policy() {
    let spaces = Spaces::new();
    let root: PathBuf = spaces.create(A);
    let gate = PolicyGate::new(&lock(A, &root));
    assert_refused(gate, "PolicyUnavailable", CLOSED);
}
