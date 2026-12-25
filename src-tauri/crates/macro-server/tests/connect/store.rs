//! The SQLite store of a synthetic space, alone and then under the producer.
use super::*;
use crate::{
    connect::{operation::Operation, receipt::ReceiptState, rights::RightsState, store::*},
    support::*,
};
use macro_server::{
    error::SpaceError,
    identity::{effective_uid, ServerSpaceId, SpaceContext},
    store::SpaceStore,
    vault::SpaceKey,
};
use std::path::{Path, PathBuf};

#[path = "publications.rs"]
mod publications;

async fn open(root: &Path) -> Arc<SpaceStore> {
    let credentials = root.parent().unwrap();
    create_key(credentials);
    let key = SpaceKey::from_credentials(credentials).unwrap();
    let id = ServerSpaceId::parse(A).unwrap();
    let context = SpaceContext::open(id, root.to_owned(), effective_uid()).unwrap();
    let space = SpaceStore::open(context.lock().unwrap(), key).await;
    Arc::new(space.unwrap())
}

async fn sql(space: &SpaceStore, statement: &str) -> Result<(), sqlx::Error> {
    sqlx::raw_sql(sqlx::AssertSqlSafe(statement.to_owned()))
        .execute(space.pool())
        .await
        .map(drop)
}

async fn text(space: &SpaceStore, query: &str) -> String {
    sqlx::query_scalar(sqlx::AssertSqlSafe(query.to_owned()))
        .fetch_one(space.pool())
        .await
        .unwrap()
}

/// Space already associated. The rows are written directly, because the policy
/// that the association requires belongs to `root`. The unit tests of
/// `connect::association_store` cover their recording.
struct Associated {
    _spaces: Spaces,
    root: PathBuf,
    space: Arc<SpaceStore>,
    store: SpaceInstanceStore,
    binding: Binding,
    owner: Device,
}

impl Associated {
    async fn new() -> (Self, SigningKey) {
        let spaces = Spaces::new();
        let root = spaces.create(A);
        let space = open(&root).await;
        let (mut binding, signing_key, record) = association();
        binding.space_id = A.into();
        sqlx::query("UPDATE server_space SET relay_origin = ?, account_id = ?, instance_id = ?")
            .bind(relay().as_str())
            .bind(&binding.account_id)
            .bind(&binding.instance_id)
            .execute(space.pool())
            .await
            .unwrap();
        let owner = device(&json!(record.rights));
        sqlx::query(
            "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
                 published_generation, permissions_json, encryption_key)
             VALUES (?, ?, ?, 1, 1, ?, ?)",
        )
        .bind(&binding.instance_id)
        .bind(&owner.session_id)
        .bind(&owner.device_id)
        .bind(json!(record.rights.permissions).to_string())
        .bind(record.encryption_key)
        .execute(space.pool())
        .await
        .unwrap();
        let store = SpaceInstanceStore::open(&space, &relay(), &binding)
            .await
            .unwrap();
        let associated = Self {
            _spaces: spaces,
            root,
            space,
            store,
            binding,
            owner,
        };
        (associated, signing_key)
    }

    /// Stop everything, then open the same root again.
    async fn restart(mut self) -> Self {
        self.space.pool().close().await;
        drop((self.space, self.store));
        self.space = open(&self.root).await;
        self.store = SpaceInstanceStore::open(&self.space, &relay(), &self.binding)
            .await
            .unwrap();
        self
    }

    fn other(&self) -> Device {
        Device {
            session_id: "session-alice-02".into(),
            device_id: "device-alice-02".into(),
            ..self.owner.clone()
        }
    }

    /// Change of the rights of the second device, from `expected`.
    fn change(&self, operation: &str, expected: i64, permissions: &[Permission]) -> RightsCommit {
        let target = self.other();
        let revoked = permissions.is_empty();
        let rights = Rights {
            account_id: target.account_id,
            session_id: target.session_id,
            device_id: target.device_id,
            instance_id: self.binding.instance_id.clone(),
            generation: expected + 1,
            state: if revoked {
                RightsState::Revoked
            } else {
                RightsState::Granted
            },
            permissions: permissions.to_vec(),
        };
        let at = timestamp(now()).unwrap();
        RightsCommit {
            actor: self.owner.clone(),
            actor_generation: 1,
            expected_generation: expected,
            receipt: Receipt {
                operation_id: operation.into(),
                operation: Operation::RightsSet,
                actor: self.owner.clone(),
                instance_id: Some(self.binding.instance_id.clone()),
                parameters_sha256: sha256_hex(operation.as_bytes()),
                state: ReceiptState::Applied,
                recorded_at: at.clone(),
                completed_at: Some(at),
                result: json!(rights),
                failure: None,
            },
            target: DeviceRecord {
                rights,
                encryption_key: (!revoked).then(|| encode_key(&[5; 32])),
            },
        }
    }

    async fn generation(&self, device: &Device) -> i64 {
        let record = self.store.device(device).await.unwrap();
        record.map_or(0, |record| record.rights.generation)
    }

    async fn add_mandate(&self, id: &str, deployment: &str) -> Mandate {
        let mandate = Mandate {
            mandate_id: id.into(),
            deployment_id: deployment.into(),
            space_id: A.into(),
            ..from(&valid("response-mandate-read-active").value()["result"]["mandate"])
        };
        sqlx::query(
            "INSERT INTO server_mandates (instance_id, mandate_id, revision, deployment_id,
                 deployment_revision, plan_sha256, validated_at, expires_at,
                 applied_through_sequence)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&mandate.instance_id)
        .bind(&mandate.mandate_id)
        .bind(mandate.revision)
        .bind(&mandate.deployment_id)
        .bind(mandate.deployment_revision)
        .bind(&mandate.plan_sha256)
        .bind(&mandate.validated_at)
        .bind(&mandate.expires_at)
        .bind(mandate.applied_through_sequence)
        .execute(self.space.pool())
        .await
        .unwrap();
        mandate
    }

    /// Deployments with an active mandate, without the versions they refer to.
    async fn add_deployments(&self, ids: &[&str]) {
        let mut connection = self.space.pool().acquire().await.unwrap();
        let foreign_keys = |on: &str| sqlx::AssertSqlSafe(format!("PRAGMA foreign_keys = {on}"));
        sqlx::query(foreign_keys("OFF"))
            .execute(&mut *connection)
            .await
            .unwrap();
        for id in ids {
            sqlx::query(
                "INSERT INTO server_deployments (deployment_id, system_key, mandate,
                     active_revision) VALUES (?1, ?1, 'active', 1)",
            )
            .bind(id)
            .execute(&mut *connection)
            .await
            .unwrap();
        }
        sqlx::query(foreign_keys("ON"))
            .execute(&mut *connection)
            .await
            .unwrap();
    }

    async fn deployment(&self, id: &str) -> String {
        let query = format!("SELECT mandate FROM server_deployments WHERE deployment_id = '{id}'");
        text(&self.space, &query).await
    }
}

fn revocation(sequence: i64, mandate: &str, deployment: &str) -> Revocation {
    Revocation {
        sequence,
        operation_id: format!("operation-revoke-{sequence}"),
        mandate_id: mandate.into(),
        mandate_revision: 1,
        deployment_id: deployment.into(),
        revoked_at: "2026-01-10T08:00:00Z".into(),
    }
}

fn renewed(mandate: &Mandate, sequence: i64) -> Mandate {
    Mandate {
        validated_at: "2026-01-10T19:00:00Z".into(),
        expires_at: "2026-01-11T19:00:00Z".into(),
        applied_through_sequence: sequence,
        ..mandate.clone()
    }
}

#[tokio::test]
async fn only_the_recorded_association_opens_the_store() {
    let (it, _) = Associated::new().await;
    let changes: [fn(&mut Binding); 3] = [
        |binding| binding.account_id = "account-bruno".into(),
        |binding| binding.instance_id = "instance-other-01".into(),
        |binding| binding.space_id = B.into(),
    ];
    for change in changes {
        let mut binding = it.binding.clone();
        change(&mut binding);
        let refused = SpaceInstanceStore::open(&it.space, &relay(), &binding).await;
        assert!(matches!(refused, Err(SpaceError::ForeignDatabase)));
    }
    let elsewhere = RelayOrigin::parse("https://other.example").unwrap();
    let refused = SpaceInstanceStore::open(&it.space, &elsewhere, &it.binding).await;
    assert!(matches!(refused, Err(SpaceError::ForeignDatabase)));

    // A device of another account is unknown, without any detail.
    let mut foreign = it.owner.clone();
    foreign.account_id = "account-bruno".into();
    assert_eq!(it.store.device(&foreign).await, Ok(None));

    // The space was restored, then associated again, while this producer ran.
    for change in [
        "UPDATE server_space SET hold = 'restore'",
        "UPDATE server_space SET hold = 'association', instance_id = 'instance-alice-02'",
    ] {
        sql(&it.space, change).await.unwrap();
        assert_eq!(it.store.device(&it.owner).await, Err(StoreError));
        assert_eq!(it.store.unpublished_rights().await, Err(StoreError));
        assert_eq!(it.store.revocation_sequence().await, Err(StoreError));
        let commit = it.change("operation-1", 0, &[Permission::ServerRead]);
        assert_eq!(it.store.commit_rights(commit).await, Err(StoreError));
    }
    // The new instance inherits neither a device nor a receipt.
    let binding = Binding {
        instance_id: "instance-alice-02".into(),
        ..it.binding.clone()
    };
    let next = SpaceInstanceStore::open(&it.space, &relay(), &binding)
        .await
        .unwrap();
    assert_eq!(next.device(&it.owner).await, Ok(None));
}

#[tokio::test]
async fn rights_their_receipt_and_their_publication_survive_a_restart() {
    let (it, _) = Associated::new().await;
    assert_eq!(it.store.unpublished_rights().await, Ok(vec![]));
    let first = it.change("operation-1", 0, &[Permission::ServerRead]);
    assert_eq!(
        it.store.commit_rights(first.clone()).await,
        Ok(Committed::Applied)
    );

    let it = it.restart().await;
    let other = it.other();
    assert_eq!(
        it.store.device(&other).await,
        Ok(Some(first.target.clone()))
    );
    assert_eq!(
        it.store.receipt("operation-1").await,
        Ok(Some(first.receipt.clone()))
    );
    assert_eq!(it.store.receipt("operation-2").await, Ok(None));
    assert_eq!(
        it.store.unpublished_rights().await,
        Ok(vec![first.target.rights.clone()])
    );

    // The rights change while Connect confirms the first generation.
    let second = it.change("operation-2", 1, &[]);
    assert_eq!(
        it.store.commit_rights(second.clone()).await,
        Ok(Committed::Applied)
    );
    it.store
        .rights_published(&first.target.rights)
        .await
        .unwrap();
    assert_eq!(
        it.store.unpublished_rights().await,
        Ok(vec![second.target.rights.clone()])
    );
    // The revoked device stays known, without its key.
    assert_eq!(
        it.store.device(&other).await,
        Ok(Some(second.target.clone()))
    );
    for _ in 0..2 {
        it.store
            .rights_published(&second.target.rights)
            .await
            .unwrap();
        assert_eq!(it.store.unpublished_rights().await, Ok(vec![]));
    }
}

#[tokio::test]
async fn a_repeated_or_stale_change_writes_nothing() {
    let (it, _) = Associated::new().await;
    let first = it.change("operation-1", 0, &[Permission::ServerRead]);
    assert_eq!(
        it.store.commit_rights(first.clone()).await,
        Ok(Committed::Applied)
    );
    // The receipt wins over the generations, which changed with it.
    let existing = Committed::Existing(Box::new(first.receipt.clone()));
    assert_eq!(it.store.commit_rights(first.clone()).await, Ok(existing));

    let mut actor = it.change("operation-2", 1, &[]);
    actor.actor_generation = 2;
    let mut unknown_actor = it.change("operation-2", 1, &[]);
    unknown_actor.actor.device_id = "device-unknown".into();
    unknown_actor.receipt.actor = unknown_actor.actor.clone();
    let target = it.change("operation-2", 0, &[]);
    for commit in [actor, unknown_actor, target] {
        assert_eq!(it.store.commit_rights(commit).await, Ok(Committed::Stale));
    }

    // A receipt that describes another change is refused.
    let changes: [fn(&mut RightsCommit); 5] = [
        |commit| commit.receipt.result["generation"] = 9.into(),
        |commit| commit.receipt.state = ReceiptState::Pending,
        |commit| commit.receipt.instance_id = Some("instance-other-01".into()),
        |commit| commit.receipt.actor.device_id = "device-unknown".into(),
        |commit| commit.target.encryption_key = Some(encode_key(&[5; 32])),
    ];
    for change in changes {
        let mut commit = it.change("operation-2", 1, &[]);
        change(&mut commit);
        assert_eq!(it.store.commit_rights(commit).await, Err(StoreError));
    }
    assert_eq!(it.store.receipt("operation-2").await, Ok(None));
    assert_eq!(it.store.device(&it.other()).await, Ok(Some(first.target)));
}

#[tokio::test]
async fn an_interrupted_change_leaves_neither_rights_nor_receipt() {
    let (it, _) = Associated::new().await;
    // The receipt is the last write of the transaction.
    let fail = "CREATE TRIGGER synthetic_failure BEFORE INSERT ON server_connect_receipts
                BEGIN SELECT RAISE(ABORT, 'synthetic'); END";
    sql(&it.space, fail).await.unwrap();
    let commit = it.change("operation-1", 0, &[Permission::ServerRead]);
    assert_eq!(
        it.store.commit_rights(commit.clone()).await,
        Err(StoreError)
    );
    assert_eq!(it.generation(&it.other()).await, 0);
    assert_eq!(it.store.unpublished_rights().await, Ok(vec![]));

    sql(&it.space, "DROP TRIGGER synthetic_failure")
        .await
        .unwrap();
    assert_eq!(it.store.commit_rights(commit).await, Ok(Committed::Applied));
}

#[tokio::test]
async fn concurrent_changes_have_one_effect() {
    let (it, _) = Associated::new().await;
    let commit = it.change("operation-1", 0, &[Permission::ServerRead]);
    let (left, right) = tokio::join!(
        it.store.commit_rights(commit.clone()),
        it.store.commit_rights(commit.clone())
    );
    let existing = Committed::Existing(Box::new(commit.receipt));
    let results = [left.unwrap(), right.unwrap()];
    assert!(results.contains(&Committed::Applied), "{results:?}");
    assert!(results.contains(&existing), "{results:?}");

    // Two operations from the same generation: only one applies.
    let (left, right) = tokio::join!(
        it.store.commit_rights(it.change("operation-2", 1, &[])),
        it.store
            .commit_rights(it.change("operation-3", 1, &[Permission::RunsRead]))
    );
    let results = [left.unwrap(), right.unwrap()];
    assert!(results.contains(&Committed::Applied), "{results:?}");
    assert!(results.contains(&Committed::Stale), "{results:?}");
    assert_eq!(it.generation(&it.other()).await, 2);
}

#[tokio::test]
async fn a_page_of_revocations_is_applied_entirely_or_not_at_all() {
    let (it, _) = Associated::new().await;
    it.add_deployments(&["deployment-01", "deployment-02", "deployment-03"])
        .await;
    let first = it.add_mandate("mandate-1", "deployment-01").await;
    it.add_mandate("mandate-2", "deployment-02").await;
    // A new agreement already replaced the second mandate.
    let replacement = it.add_mandate("mandate-3", "deployment-02").await;

    let mut page = vec![
        revocation(1, "mandate-1", "deployment-01"),
        revocation(3, "mandate-2", "deployment-02"),
    ];
    assert_eq!(
        it.store.apply_revocations(0, page.clone()).await,
        Err(StoreError)
    );
    assert_eq!(it.store.revocation_sequence().await, Ok(0));
    assert_eq!(it.deployment("deployment-01").await, "active");

    page[1].sequence = 2;
    // The instance never recorded this mandate, nor another one for the deployment.
    page.push(revocation(3, "mandate-unknown", "deployment-03"));
    assert_eq!(
        it.store.apply_revocations(1, page.clone()).await,
        Err(StoreError)
    );
    it.store.apply_revocations(0, page.clone()).await.unwrap();
    // A second reading of the same page changes nothing.
    assert_eq!(it.store.apply_revocations(0, page).await, Err(StoreError));

    let it = it.restart().await;
    assert_eq!(it.store.revocation_sequence().await, Ok(3));
    assert_eq!(it.deployment("deployment-01").await, "revoked");
    assert_eq!(it.deployment("deployment-02").await, "active");
    assert_eq!(it.deployment("deployment-03").await, "revoked");
    assert!(it.store.mandate_revoked(&first.mandate_id).await.unwrap());
    assert!(it.store.mandate_revoked("mandate-unknown").await.unwrap());
    assert!(!it
        .store
        .mandate_revoked(&replacement.mandate_id)
        .await
        .unwrap());
    let refused = it.store.renew_mandate(&first, &renewed(&first, 3)).await;
    assert_eq!(refused, Err(StoreError));
    let next = renewed(&replacement, 3);
    it.store.renew_mandate(&replacement, &next).await.unwrap();

    // The revocation of an unknown mandate also applies to its late recording.
    let late = "INSERT INTO server_mandates VALUES ('instance-alice-01', 'mandate-unknown', 1,
        'deployment-03', 1, printf('%064d', 0), 'now', 'later', NULL, 3)";
    let error = sql(&it.space, late).await.unwrap_err().to_string();
    assert!(error.contains("mandate_revoked"), "{error}");
}

#[tokio::test]
async fn a_mandate_is_renewed_only_from_its_stored_state() {
    let (it, _) = Associated::new().await;
    let mandate = it.add_mandate("mandate-1", "deployment-01").await;
    let next = renewed(&mandate, 0);
    let changes: [fn(&mut Mandate); 4] = [
        |mandate| mandate.revision = 2,
        |mandate| mandate.deployment_revision = 2,
        |mandate| mandate.plan_sha256 = "0".repeat(64),
        |mandate| mandate.space_id = B.into(),
    ];
    for change in changes {
        let mut other = next.clone();
        change(&mut other);
        assert_eq!(
            it.store.renew_mandate(&mandate, &other).await,
            Err(StoreError)
        );
        // The same difference on both sides is not the stored mandate either.
        let mut previous = mandate.clone();
        change(&mut previous);
        assert_eq!(
            it.store.renew_mandate(&previous, &other).await,
            Err(StoreError)
        );
    }
    it.store.renew_mandate(&mandate, &next).await.unwrap();
    // The former state is no longer the stored one.
    assert_eq!(
        it.store.renew_mandate(&mandate, &next).await,
        Err(StoreError)
    );

    // A revocation of another mandate arrives after the validation was admitted.
    let page = vec![revocation(1, "mandate-other", "deployment-02")];
    it.store.apply_revocations(0, page).await.unwrap();
    let late = Mandate {
        expires_at: "2026-01-11T18:00:00Z".into(),
        ..next.clone()
    };
    assert_eq!(it.store.renew_mandate(&next, &late).await, Err(StoreError));
    let stored = "SELECT expires_at || applied_through_sequence FROM server_mandates";
    assert_eq!(text(&it.space, stored).await, "2026-01-11T19:00:00Z0");
}

#[tokio::test]
async fn the_schema_keeps_generations_receipts_and_revocations() {
    let (it, _) = Associated::new().await;
    it.add_mandate("mandate-1", "deployment-01").await;
    let commit = it.change("operation-1", 0, &[Permission::ServerRead]);
    it.store.commit_rights(commit).await.unwrap();
    let page = vec![revocation(1, "mandate-1", "deployment-01")];
    it.store.apply_revocations(0, page).await.unwrap();
    for (statement, expected) in [
        (
            "UPDATE server_devices SET generation = generation + 2",
            "stale_device_rights",
        ),
        (
            "UPDATE server_devices SET permissions_json = '[\"runs.read\"]'",
            "stale_device_rights",
        ),
        (
            "UPDATE server_devices SET published_generation = 0 WHERE published_generation = 1",
            "stale_device_rights",
        ),
        ("DELETE FROM server_devices", "retained_device_rights"),
        (
            "UPDATE server_connect_receipts SET receipt_json = receipt_json",
            "immutable_receipt",
        ),
        ("DELETE FROM server_connect_receipts", "retained_receipt"),
        ("DELETE FROM server_revocations", "retained_revocation"),
        (
            "UPDATE server_revocations SET sequence = 2",
            "immutable_revocation",
        ),
        (
            "UPDATE server_mandates SET revoked_at = NULL",
            "immutable_mandate",
        ),
    ] {
        let error = sql(&it.space, statement).await.unwrap_err().to_string();
        assert!(error.contains(expected), "{statement}: {error}");
    }
}

impl Bench<SpaceInstanceStore> {
    async fn ask_space(&mut self, message: &Value) -> Value {
        self.deliver(message, |_| {});
        assert_eq!(self.producer.step().await.unwrap(), Step::Answered);
        self.opened()
    }
}

#[tokio::test]
async fn the_producer_recovers_a_lost_answer_after_a_restart() {
    let (it, signing_key) = Associated::new().await;
    let producer = |it: &Associated, key| {
        let (store, binding) = (it.store.clone(), it.binding.clone());
        bench_on(store, &ALL, binding, key, it.owner.clone())
    };
    let mut bench = producer(&it, signing_key);
    // The rights are committed, then the answer and the publication are lost.
    bench.relay.0.lock().unwrap().result_status = 404;
    bench.deliver(&grant(), |_| {});
    assert_eq!(code(bench.producer.step().await), Some("not_found"));
    assert_eq!(
        code(bench.producer.publish_rights().await),
        Some("unavailable")
    );
    drop(bench);

    // A synthetic key: the association of a restarted instance is not under test.
    let mut it = it.restart().await;
    let (signing_key, _) = SigningKey::generate().unwrap();
    it.binding.instance_signing_public_key = signing_key.public_key();
    let mut bench = producer(&it, signing_key);
    let replayed = bench.ask_space(&grant()).await;
    assert_eq!(replayed["result"]["replayed"], true);
    let mut conflict = grant();
    conflict["body"]["permissions"] = json!(["server.read"]);
    assert_eq!(
        bench.ask_space(&conflict).await["code"],
        "operation_conflict"
    );
    let mut late = grant();
    late["body"]["operation_id"] = "operation-rights-002".into();
    assert_eq!(bench.ask_space(&late).await["code"], "stale_revision");
    assert_eq!(it.generation(&it.other()).await, 1);

    let mut answer = valid("response-rights-publish").value().clone();
    answer["result"]["rights"] = replayed["result"]["receipt"]["result"].clone();
    bench.relay.0.lock().unwrap().messages.push_back(answer);
    assert_eq!(bench.producer.publish_rights().await.unwrap(), 1);
    assert_eq!(bench.producer.publish_rights().await.unwrap(), 0);
}

#[tokio::test]
async fn the_producer_applies_every_page_before_a_renewal() {
    let (it, signing_key) = Associated::new().await;
    let mandate = it.add_mandate("mandate-0001", "deployment-01").await;
    let (store, binding) = (it.store.clone(), it.binding.clone());
    let mut bench = bench_on(store, &ALL, binding, signing_key, it.owner.clone());
    let mut renewal = valid("response-mandate-validate").value().clone();
    renewal["result"]["applied_through_sequence"] = 3.into();
    let validated = millis(renewal["result"]["validated_at"].as_str().unwrap()).unwrap();
    bench.clock.0.store(validated, Ordering::Relaxed);
    let pages = [page(0, 2, false), page(2, 1, true), renewal];
    bench.relay.0.lock().unwrap().messages.extend(pages);
    let renewed = bench.producer.renew_mandate(&mandate).await.unwrap();
    assert_eq!(renewed.applied_through_sequence, 3);
    let stored = "SELECT validated_at || applied_through_sequence FROM server_mandates";
    let expected = format!("{}3", renewed.validated_at);
    assert_eq!(text(&it.space, stored).await, expected);

    // Its own revocation then closes it for good.
    let mut last = page(3, 1, true);
    last["result"]["revocations"][0]["mandate_id"] = "mandate-0001".into();
    bench.relay.0.lock().unwrap().messages.push_back(last);
    // Neither the reconnect nor a later empty page may trigger validation
    // of a stale in-memory copy.
    for _ in 0..2 {
        assert_eq!(
            code(bench.producer.renew_mandate(&renewed).await),
            Some("mandate_revoked")
        );
        let mut relay = bench.relay.0.lock().unwrap();
        assert_eq!(
            relay.received.last().unwrap().value()["operation"],
            "mandate.sync"
        );
        relay.messages.push_back(page(4, 0, true));
    }
    assert_eq!(it.store.revocation_sequence().await.unwrap(), 4);
    let revoked = "SELECT revoked_at FROM server_mandates";
    assert_eq!(text(&it.space, revoked).await, "2026-01-10T07:00:10Z");
}

#[tokio::test]
async fn a_clock_set_back_before_a_restart_renews_nothing() {
    let (it, signing_key) = Associated::new().await;
    let mandate = it.add_mandate("mandate-0001", "deployment-01").await;
    let renewal = valid("response-mandate-validate").value().clone();
    let validated = millis(renewal["result"]["validated_at"].as_str().unwrap()).unwrap();
    sqlx::query("UPDATE server_space SET clock_floor_ms = ?")
        .bind(validated + 1)
        .execute(it.space.pool())
        .await
        .unwrap();
    let it = it.restart().await;
    let (store, binding) = (it.store.clone(), it.binding.clone());
    let mut bench = bench_on(store, &ALL, binding, signing_key, it.owner.clone());
    bench.clock.0.store(validated, Ordering::Relaxed);
    let answers = [page(0, 0, true), page(0, 0, true), renewal];
    bench.relay.0.lock().unwrap().messages.extend(answers);
    let refused = bench.producer.renew_mandate(&mandate).await;
    assert_eq!(code(refused), Some("clock_untrusted"));
    assert_eq!(bench.relay.0.lock().unwrap().received.len(), 1);
    // At the recorded time exactly, the same mandate is renewed.
    bench.clock.0.store(validated + 1, Ordering::Relaxed);
    let renewed = bench.producer.renew_mandate(&mandate).await.unwrap();
    assert_eq!(millis(&renewed.validated_at).unwrap(), validated);
}

#[tokio::test]
async fn a_publication_id_cannot_be_reused_to_change_rights() {
    let (it, _) = Associated::new().await;
    let change = it.change("operation-shared", 0, &[Permission::ServerRead]);
    let mut publication = change.receipt.clone();
    publication.operation = Operation::PublicationBegin;
    publication.result = json!({"publication_id": "publication-1"});
    sqlx::query(
        "INSERT INTO server_operations
         VALUES (?, 'actor', 'publication.begin', 'publication-1', ?, 'succeeded', ?, 1)",
    )
    .bind(&publication.operation_id)
    .bind(&publication.parameters_sha256)
    .bind(json!(publication).to_string())
    .execute(it.space.pool())
    .await
    .unwrap();
    let it = it.restart().await;
    assert_eq!(
        it.store.commit_rights(change).await.unwrap(),
        Committed::Existing(Box::new(publication))
    );
    assert_eq!(it.generation(&it.other()).await, 0);
}

#[tokio::test]
async fn the_space_proof_and_the_mandate_commit_together_or_not_at_all() {
    use crate::connect::mandate::SpaceRightsContext;
    let (it, _) = Associated::new().await;
    let mandate = it.add_mandate("mandate-0001", "deployment-01").await;
    let next = renewed(&mandate, 0);
    let now = millis(&next.validated_at).unwrap();
    sql(
        &it.space,
        "UPDATE server_space SET hold='none', rights_generation=1, rights_validated_at_ms=1",
    )
    .await
    .unwrap();
    let previous = it.store.space_rights().await.unwrap();
    let mut request = valid("request-mandate-validate").value().clone();
    request["body"]["space_rights"] = json!({"space_id": A, "rights_generation": 1});
    let request = Message::new(request).unwrap();
    let mut response = valid("response-mandate-validate").value().clone();
    response["result"]["space_rights"] = json!({
        "account_id": mandate.account_id, "instance_id": mandate.instance_id,
        "space_id": A, "rights_generation": 1, "validated_at": next.validated_at,
        "applied_through_sequence": 0,
    });
    let response = Message::new(response).unwrap();
    let next =
        crate::connect::mandate::admit_validation(&mandate, &request, &response, now, now, 0)
            .unwrap();
    let origin = relay();
    let proof = || SpaceProof {
        previous: &previous,
        request: &request,
        response: &response,
        context: SpaceRightsContext {
            relay_origin: origin.as_str(),
            started: now,
            now,
            last_observed: 0,
            applied_through: 0,
        },
    };
    // A concurrent rights update must survive a late reply.
    sql(
        &it.space,
        "UPDATE server_space SET rights_validated_at_ms=2",
    )
    .await
    .unwrap();
    assert_eq!(
        it.store.renew_with_rights(&mandate, &next, proof()).await,
        Err(StoreError)
    );
    assert_eq!(
        text(&it.space, "SELECT validated_at FROM server_mandates").await,
        mandate.validated_at
    );
    assert_eq!(
        it.store
            .space_rights()
            .await
            .unwrap()
            .rights_validated_at_ms,
        2
    );
    sql(
        &it.space,
        "UPDATE server_space SET rights_validated_at_ms=1",
    )
    .await
    .unwrap();
    // The mandate CAS fails after the rights write. The transaction must roll it back.
    let mut stale = mandate.clone();
    stale.expires_at = "2026-01-11T18:30:00Z".into();
    assert_eq!(
        it.store.renew_with_rights(&stale, &next, proof()).await,
        Err(StoreError)
    );
    assert_eq!(it.store.space_rights().await.unwrap(), previous);
    it.store
        .renew_with_rights(&mandate, &next, proof())
        .await
        .unwrap();
    assert_eq!(
        it.store
            .space_rights()
            .await
            .unwrap()
            .rights_validated_at_ms,
        now
    );
    assert_eq!(it.generation(&it.owner).await, 1);
}

#[tokio::test]
async fn a_space_without_a_mandate_only_takes_a_proof_of_its_current_state() {
    use crate::connect::mandate::{SpaceRights, SpaceRightsContext, SpaceRightsProof};
    const DAY: i64 = 24 * 60 * 60_000;
    let (it, _) = Associated::new().await;
    sql(
        &it.space,
        "UPDATE server_space SET hold='none', rights_generation=1, rights_validated_at_ms=1",
    )
    .await
    .unwrap();
    let previous = it.store.space_rights().await.unwrap();
    let floor = it.store.clock_floor().await.unwrap();
    // More than a day after the last validation.
    let started = floor.max(1) + 2 * DAY;
    let origin = relay();
    let context = |now: i64, applied_through: i64| SpaceRightsContext {
        relay_origin: origin.as_str(),
        started,
        now,
        last_observed: 0,
        applied_through,
    };
    let proof = SpaceRightsProof {
        account_id: previous.account_id.clone(),
        instance_id: previous.instance_id.clone(),
        space_id: A.into(),
        rights_generation: 1,
        validated_at: timestamp(started + 5_000).unwrap(),
        applied_through_sequence: 0,
    };
    let refused = async |space: &SpaceRights, proof: &SpaceRightsProof, context| {
        assert_eq!(
            it.store.renew_space(space, proof, context).await,
            Err(StoreError)
        );
        assert_eq!(it.store.space_rights().await.unwrap(), previous);
    };
    let changed = |change: fn(&mut SpaceRightsProof)| {
        let mut proof = proof.clone();
        change(&mut proof);
        proof
    };
    for wrong in [
        changed(|it| it.account_id = "account-other".into()),
        changed(|it| it.instance_id = "instance-other".into()),
        changed(|it| it.space_id = "space-other".into()),
        changed(|it| it.rights_generation = 2),
        changed(|it| it.applied_through_sequence = 1),
        changed(|it| it.validated_at = "1970-01-01T00:00:00.000Z".into()),
    ] {
        refused(&previous, &wrong, context(started, 0)).await;
    }
    // Another revocation, a clock set back, an answer a day late, another state.
    refused(&previous, &proof, context(started, 1)).await;
    refused(&previous, &proof, context(started - 1, 0)).await;
    refused(&previous, &proof, context(started + DAY, 0)).await;
    let mut stale = previous.clone();
    stale.rights_validated_at_ms += 1;
    refused(&stale, &proof, context(started, 0)).await;

    it.store
        .renew_space(&previous, &proof, context(started + 1, 0))
        .await
        .unwrap();
    // The relay is ahead: the date is still that of the question.
    let renewed = it.store.space_rights().await.unwrap();
    assert_eq!(renewed.rights_validated_at_ms, started);
}
