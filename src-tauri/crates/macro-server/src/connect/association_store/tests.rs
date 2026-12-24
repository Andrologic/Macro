//! Recording in the real database of a synthetic space. The confirmation goes
//! through [`PendingOffer`]. The policy of the host is given directly, because
//! its file must belong to `root`.
use super::*;
use crate::{
    connect::{
        association::{Associated, PendingOffer},
        canonical::{association_transcript, encode_key, offer_digest, parameters_digest},
        message::Message,
        operation::Permission,
        producer::InstanceStore,
        rights::Device,
        session::Secret,
        store::SpaceInstanceStore,
    },
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
    recovery::{
        back_up, release_hold, restore, resume_and_open, FormerStop, Reassociation, StopProof,
    },
    support::{create_key, Spaces, A, B},
    vault::SpaceKey,
};
use ring::hmac;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const ACCOUNT: &str = "account-alice";

macro_rules! example {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            "../../../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/",
            $name,
            ".json"
        )))
        .unwrap()
    };
}

fn now() -> i64 {
    millis("2026-01-10T07:01:00Z").unwrap()
}

fn relay() -> RelayOrigin {
    RelayOrigin::parse("https://relay.example").unwrap()
}

fn lock(id: &str, root: &Path) -> LockedSpace {
    let id = ServerSpaceId::parse(id).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    context.lock().unwrap()
}

fn key(root: &Path) -> SpaceKey {
    let credentials = root.parent().unwrap();
    create_key(credentials);
    SpaceKey::from_credentials(credentials).unwrap()
}

pub(crate) async fn new_space() -> (Spaces, PathBuf, SpaceStore) {
    let spaces = Spaces::new();
    let root = spaces.create(A);
    let store = SpaceStore::open(lock(A, &root), key(&root)).await.unwrap();
    (spaces, root, store)
}

/// Layout of an installation, with the account running this test as the host.
pub(crate) async fn installed_space() -> (Spaces, SpaceStore) {
    use crate::support::set_mode;
    let state = Spaces::new();
    let spaces = state.path().join("spaces");
    let policy = state.path().join("policy");
    std::fs::create_dir(&spaces).unwrap();
    std::fs::create_dir(&policy).unwrap();
    set_mode(state.path(), 0o711);
    set_mode(&policy, 0o711);
    let root = spaces.join(A);
    std::fs::rename(state.create(A), &root).unwrap();
    let store = SpaceStore::open(lock(A, &root), key(&root)).await.unwrap();
    (state, store)
}

/// Persist a real receipt from the local TLS relay under a synthetic host policy.
pub(crate) async fn restart_owner(
    store: SpaceStore,
    origin: &RelayOrigin,
    associated: &Associated,
    now: i64,
) -> SpaceStore {
    record(&store, origin, associated, now, || {
        Ok(waiting(Kind::Owner, None))
    })
    .await
    .unwrap();
    restart(store).await
}

/// Release the lock, then open the same installed space again.
pub(crate) async fn restart(store: SpaceStore) -> SpaceStore {
    let root = store.space().context().root().to_owned();
    store.close().await;
    let credentials = SpaceKey::from_credentials(root.parent().unwrap()).unwrap();
    SpaceStore::open(lock(A, &root), credentials).await.unwrap()
}

/// What the synthetic Connect answers to a valid confirmation.
struct Case {
    space_id: &'static str,
    usage: &'static str,
    instance: &'static str,
    operation: &'static str,
    device_key: [u8; 32],
    /// Signing and encryption keys of the space, those of the example if absent.
    space_keys: Option<[String; 2]>,
    permissions: Value,
}

impl Default for Case {
    fn default() -> Self {
        let answer = example!("response-association-confirm");
        Self {
            space_id: A,
            usage: "personal",
            instance: "instance-alice-01",
            operation: "operation-associate-01",
            device_key: [4; 32],
            space_keys: None,
            permissions: answer["result"]["receipt"]["result"]["rights"]["permissions"].clone(),
        }
    }
}

impl Case {
    fn guest() -> Self {
        Self {
            usage: "invited",
            permissions: json!(["server.read", "devices.manage"]),
            ..Self::default()
        }
    }

    /// Offer, proof of the link, answer of Connect, then the checks of the space.
    fn confirm(&self) -> Associated {
        let mut offer = example!("response-association-read")["result"]["offer"].clone();
        offer["space"]["space_id"] = self.space_id.into();
        offer["space"]["usage"] = self.usage.into();
        if let Some([signing, encryption]) = &self.space_keys {
            offer["space"]["signing_public_key"] = signing.as_str().into();
            offer["space"]["encryption_public_key"] = encryption.as_str().into();
        }
        let digest = offer_digest(&offer).unwrap();
        let secret = Secret::generate().unwrap();

        let mut request = example!("request-association-confirm");
        request["body"]["operation_id"] = self.operation.into();
        request["body"]["offer_sha256"] = digest.as_str().into();
        request["body"]["device_encryption_public_key"] = encode_key(&self.device_key).into();
        let mac = hmac::Key::new(hmac::HMAC_SHA256, secret.expose().as_bytes());
        let proof = hmac::sign(&mac, &association_transcript(&request).unwrap());
        let hex: String = proof.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        request["body"]["confirmation_hmac"] = hex.into();

        let mut answer = example!("response-association-confirm");
        let receipt = &mut answer["result"]["receipt"];
        receipt["operation_id"] = self.operation.into();
        receipt["instance_id"] = self.instance.into();
        receipt["parameters_sha256"] = parameters_digest(&request).unwrap().into();
        let result = &mut receipt["result"];
        result["binding"]["offer_sha256"] = digest.into();
        result["binding"]["space_id"] = self.space_id.into();
        for key in ["signing_public_key", "encryption_public_key"] {
            result["binding"][format!("instance_{key}")] = offer["space"][key].clone();
        }
        result["binding"]["usage"] = self.usage.into();
        result["binding"]["instance_id"] = self.instance.into();
        result["rights"]["instance_id"] = self.instance.into();
        result["rights"]["permissions"] = self.permissions.clone();

        let mut pending = PendingOffer::new(offer, secret).unwrap();
        let request = Message::new(request).unwrap();
        pending.confirm(&request, now()).unwrap();
        pending
            .complete(&Message::new(answer).unwrap(), now())
            .unwrap()
    }
}

/// First association of an owner with the keys that its space really holds.
pub(crate) fn confirm_owner(space_keys: [String; 2], device_key: [u8; 32]) -> Associated {
    Case {
        device_key,
        space_keys: Some(space_keys),
        ..Case::default()
    }
    .confirm()
}

/// Second association of the same owner and space, with new keys.
pub(crate) fn confirm_replacement(space_keys: [String; 2]) -> Associated {
    Case {
        instance: "instance-alice-02",
        operation: "operation-associate-02",
        space_keys: Some(space_keys),
        ..Case::default()
    }
    .confirm()
}

/// The host tests provide the policy file from their simulated installation.
pub(crate) async fn record_owner(space: &SpaceStore, gate: &PolicyGate) -> Associated {
    let owner = Case::default().confirm();
    let result = record(space, &relay(), &owner, now(), || {
        gate.storage().map(HostView::from)
    })
    .await;
    assert_eq!(result.unwrap(), Outcome::Recorded);
    owner
}

fn account(id: &str) -> Option<Account> {
    Some(Account {
        relay_origin: relay().as_str().into(),
        account_id: id.into(),
    })
}

/// Policy of a space that waits for its association.
fn waiting(kind: Kind, account: Option<Account>) -> HostView {
    HostView {
        kind,
        account,
        closed: Some(ClosedReason::AssociationRequired),
    }
}

/// Policy once the host has bound the space.
fn bound(kind: Kind) -> HostView {
    HostView {
        kind,
        account: account(ACCOUNT),
        closed: None,
    }
}

async fn write(
    space: &SpaceStore,
    associated: &Associated,
    host: HostView,
) -> Result<Outcome, AssociationError> {
    record(space, &relay(), associated, now(), || Ok(host)).await
}

async fn sql(space: &SpaceStore, statement: &'static str) {
    sqlx::raw_sql(statement)
        .execute(space.pool())
        .await
        .unwrap();
}

/// Every row that this module may write.
async fn rows(space: &SpaceStore) -> String {
    sqlx::query_scalar(
        "SELECT json_array(
             (SELECT json_array(hold, relay_origin, account_id, instance_id, rights_generation,
                  rights_validated_at_ms, clock_floor_ms) FROM server_space),
             (SELECT json_group_array(json_array(instance_id, session_id, device_id, generation,
                  published_generation, permissions_json, encryption_key)) FROM server_devices),
             (SELECT json_group_array(receipt_json) FROM server_connect_receipts))",
    )
    .fetch_one(space.pool())
    .await
    .unwrap()
}

#[track_caller]
fn assert_refused(result: Result<Outcome, AssociationError>, code: &str) {
    assert_eq!(result.unwrap_err().code(), code);
}

#[tokio::test]
async fn the_first_association_is_recorded_whole_and_survives_a_restart() {
    let (_spaces, root, space) = new_space().await;
    let associated = Case::default().confirm();
    let host = waiting(Kind::Owner, None);
    let outcome = write(&space, &associated, host).await.unwrap();
    assert_eq!(outcome, Outcome::Recorded);
    space.close().await;

    let space = SpaceStore::open(lock(A, &root), key(&root)).await.unwrap();
    let (hold, generation, validated, floor): (String, i64, i64, i64) = sqlx::query_as(
        "SELECT hold, rights_generation, rights_validated_at_ms, clock_floor_ms FROM server_space",
    )
    .fetch_one(space.pool())
    .await
    .unwrap();
    // The 24 hours count from the check made by Connect, not from the recording.
    let recorded = millis("2026-01-10T07:00:10Z").unwrap();
    assert_eq!(
        (hold.as_str(), generation, validated, floor),
        ("none", 1, recorded, now())
    );

    let (store, binding) =
        SpaceInstanceStore::resume(&space, &relay(), &associated.binding().instance_id)
            .await
            .unwrap();
    assert_eq!(&binding, associated.binding());
    assert!(
        SpaceInstanceStore::resume(&space, &relay(), "instance-other")
            .await
            .is_err()
    );
    let other = RelayOrigin::parse("https://other.example").unwrap();
    assert!(
        SpaceInstanceStore::resume(&space, &other, &binding.instance_id)
            .await
            .is_err()
    );
    let rights = associated.rights();
    let device = Device {
        account_id: rights.account_id.clone(),
        session_id: rights.session_id.clone(),
        device_id: rights.device_id.clone(),
    };
    let known = store.device(&device).await.unwrap().unwrap();
    assert_eq!(known.rights, *rights);
    assert_eq!(known.encryption_key, Some(encode_key(&[4; 32])));
    let receipt = store.receipt("operation-associate-01").await.unwrap();
    assert_eq!(receipt.as_ref(), Some(associated.receipt()));
    // Connect already knows the rights that it granted.
    assert_eq!(store.unpublished_rights().await, Ok(vec![]));
}

#[tokio::test]
async fn a_repetition_writes_nothing_even_after_the_host_bound_the_space() {
    let (_spaces, _, space) = new_space().await;
    let associated = Case::default().confirm();
    let (left, right) = tokio::join!(
        write(&space, &associated, waiting(Kind::Owner, None)),
        write(&space, &associated, waiting(Kind::Owner, None))
    );
    let outcomes = [left.unwrap(), right.unwrap()];
    assert!(outcomes.contains(&Outcome::Recorded), "{outcomes:?}");
    assert!(outcomes.contains(&Outcome::Existing), "{outcomes:?}");

    // The device was revoked since. A late repetition must not restore it.
    sql(
        &space,
        "UPDATE server_devices SET generation = 2, permissions_json = '[]', encryption_key = NULL",
    )
    .await;
    let before = rows(&space).await;
    let suspended = HostView {
        closed: Some(ClosedReason::Suspended),
        ..bound(Kind::Owner)
    };
    for host in [bound(Kind::Owner), suspended] {
        let outcome = write(&space, &associated, host).await.unwrap();
        assert_eq!(outcome, Outcome::Existing);
    }
    assert_eq!(rows(&space).await, before);
}

#[tokio::test]
async fn another_association_never_replaces_the_recorded_one() {
    let (_spaces, _, space) = new_space().await;
    let first = Case::default().confirm();
    write(&space, &first, waiting(Kind::Owner, None))
        .await
        .unwrap();
    let before = rows(&space).await;
    let other_instance = Case {
        instance: "instance-alice-02",
        ..Case::default()
    };
    let other_key = Case {
        device_key: [5; 32],
        ..Case::default()
    };
    let other_operation = Case {
        operation: "operation-associate-02",
        ..Case::default()
    };
    for (case, code) in [
        (other_instance, "already_associated"),
        (other_key, "operation_conflict"),
        (other_operation, "operation_conflict"),
    ] {
        let result = write(&space, &case.confirm(), bound(Kind::Owner)).await;
        assert_refused(result, code);
    }
    let elsewhere = RelayOrigin::parse("https://other.example").unwrap();
    let host = || Ok(waiting(Kind::Owner, None));
    let result = record(&space, &elsewhere, &first, now(), host).await;
    assert_refused(result, "already_associated");
    assert_eq!(rows(&space).await, before);
}

#[tokio::test]
async fn the_space_its_usage_and_its_account_must_match_the_host() {
    let (_spaces, _, space) = new_space().await;
    let before = rows(&space).await;
    let foreign = Case {
        space_id: B,
        ..Case::default()
    };
    let excessive = |permission| Case {
        permissions: json!(["server.read", permission]),
        ..Case::guest()
    };
    let retained = || waiting(Kind::Guest, account(ACCOUNT));
    for (case, host, code) in [
        (foreign, waiting(Kind::Owner, None), "identity_mismatch"),
        // A guest never becomes the owner, nor the reverse.
        (Case::default(), retained(), "identity_mismatch"),
        (
            Case::guest(),
            waiting(Kind::Owner, None),
            "identity_mismatch",
        ),
        (
            Case::guest(),
            waiting(Kind::Guest, account("account-bruno")),
            "SPACE_IDENTITY_MISMATCH",
        ),
        (excessive("providers.manage"), retained(), "forbidden"),
        (excessive("invitations.manage"), retained(), "forbidden"),
        // The host already bound an instance that this database does not know.
        (Case::default(), bound(Kind::Owner), "already_associated"),
    ] {
        assert_refused(write(&space, &case.confirm(), host).await, code);
    }
    let elsewhere = RelayOrigin::parse("https://other.example").unwrap();
    let guest = Case::guest().confirm();
    let result = record(&space, &elsewhere, &guest, now(), || Ok(retained())).await;
    assert_refused(result, "SPACE_IDENTITY_MISMATCH");
    assert_eq!(rows(&space).await, before);

    let outcome = write(&space, &guest, retained()).await.unwrap();
    assert_eq!(outcome, Outcome::Recorded);
    assert!(!guest
        .rights()
        .permissions
        .contains(&Permission::ProvidersManage));
}

#[tokio::test]
async fn an_unavailable_policy_or_an_untrusted_clock_records_nothing() {
    let (_spaces, _, space) = new_space().await;
    let before = rows(&space).await;
    let associated = Case::default().confirm();
    // The public entry only trusts a policy written by `root`.
    let result = record_association(&space, &relay(), &associated, now()).await;
    assert_refused(result, "SPACE_ADMISSION_CLOSED");
    let retired = || Err(AdmissionError::Closed(ClosedReason::Retired));
    let result = record(&space, &relay(), &associated, now(), retired).await;
    assert_refused(result, "SPACE_ADMISSION_CLOSED");
    let early = millis("2026-01-10T07:00:09Z").unwrap();
    let host = || Ok(waiting(Kind::Owner, None));
    let result = record(&space, &relay(), &associated, early, host).await;
    assert_refused(result, "clock_untrusted");
    assert_eq!(rows(&space).await, before);
}

#[tokio::test]
async fn an_interrupted_recording_leaves_nothing() {
    let (_spaces, _, space) = new_space().await;
    let before = rows(&space).await;
    let associated = Case::default().confirm();
    // The receipt is the last write of the transaction.
    sql(
        &space,
        "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_connect_receipts
         BEGIN SELECT RAISE(ABORT, 'synthetic'); END",
    )
    .await;
    let result = write(&space, &associated, waiting(Kind::Owner, None)).await;
    assert_refused(result, "SPACE_STORAGE_FAILED");
    assert_eq!(rows(&space).await, before);
    sql(&space, "DROP TRIGGER synthetic_failure").await;
    let outcome = write(&space, &associated, waiting(Kind::Owner, None)).await;
    assert_eq!(outcome.unwrap(), Outcome::Recorded);
}

#[tokio::test]
async fn only_the_release_of_a_restoration_ends_its_hold() {
    let (spaces, root, space) = new_space().await;
    let former = Case::default().confirm();
    write(&space, &former, waiting(Kind::Owner, None))
        .await
        .unwrap();
    space.close().await;
    let backup = spaces.path().join("backup");
    back_up(lock(A, &root), &backup).await.unwrap();
    restore(lock(A, &root), &backup).await.unwrap();
    let space = resume_and_open(lock(A, &root), key(&root)).await.unwrap();

    let next = Case {
        instance: "instance-alice-02",
        operation: "operation-associate-02",
        ..Case::default()
    }
    .confirm();
    let before = rows(&space).await;
    for associated in [&former, &next] {
        for host in [waiting(Kind::Owner, None), bound(Kind::Owner)] {
            let result = write(&space, associated, host).await;
            assert_refused(result, "SPACE_ADMISSION_CLOSED");
        }
    }
    assert_eq!(rows(&space).await, before);

    let binding = next.binding();
    let association = Reassociation {
        relay_origin: relay().as_str().into(),
        account_id: binding.account_id.clone(),
        instance_id: binding.instance_id.clone(),
        rights_generation: next.rights().generation,
        rights_validated_at_ms: millis(&next.receipt().recorded_at).unwrap(),
    };
    // Without the proof that the former server stopped, the hold remains.
    assert!(release_hold(&space, &association, &[]).await.is_err());
    let result = write(&space, &next, bound(Kind::Owner)).await;
    assert_refused(result, "SPACE_ADMISSION_CLOSED");
    let stop = FormerStop {
        relay_origin: relay().as_str().into(),
        instance_id: former.binding().instance_id.clone(),
        proof: StopProof::Acknowledged,
    };
    release_hold(&space, &association, &[stop]).await.unwrap();

    sql(
        &space,
        "UPDATE server_space SET rights_validated_at_ms = rights_validated_at_ms + 1",
    )
    .await;
    let result = write(&space, &next, bound(Kind::Owner)).await;
    assert_refused(result, "operation_conflict");
    sql(
        &space,
        "UPDATE server_space SET rights_validated_at_ms = rights_validated_at_ms - 1",
    )
    .await;

    let result = write(&space, &former, bound(Kind::Owner)).await;
    assert_refused(result, "already_associated");
    for expected in [Outcome::Recorded, Outcome::Existing] {
        let outcome = write(&space, &next, bound(Kind::Owner)).await.unwrap();
        assert_eq!(outcome, expected);
    }
    let store = SpaceInstanceStore::open(&space, &relay(), binding)
        .await
        .unwrap();
    let receipt = store.receipt("operation-associate-02").await.unwrap();
    assert_eq!(receipt.as_ref(), Some(next.receipt()));
}
