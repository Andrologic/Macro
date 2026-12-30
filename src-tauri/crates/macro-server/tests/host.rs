//! Life of invited spaces, on synthetic accounts below a temporary directory.
//! Linux accounts, owners, keys and units only exist in [`Machine`].
#![cfg(target_os = "linux")]
#[path = "host/machine.rs"]
mod machine;
#[allow(dead_code, reason = "not every target creates bare spaces")]
mod support;

use machine::*;
use macro_server::host::*;
use std::fs;
use support::A as OWNER;

#[tokio::test]
async fn the_schema_is_the_one_of_the_contract() {
    let contract = include_str!("../../../../docs/macro-server/spaces.md");
    let (_, rest) = contract.split_once("```sql host\n").unwrap();
    let (schema, _) = rest.split_once("```").unwrap();
    assert_eq!(schema, include_str!("../src/host/schema.sql"));
}

#[tokio::test]
async fn the_owner_record_is_imported_once() {
    let machine = Machine::new();
    let host = machine.open(0).await.unwrap();
    let id = host.machine_id().to_owned();
    assert_eq!((id.len(), id.as_bytes()[14]), (36, b'4'));
    host.close().await.unwrap();
    assert!(!machine.path("host/owner-space").exists());

    assert_eq!(
        fs::read_to_string(machine.path("host/owner-imported")).unwrap(),
        format!("prepared {OWNER}\n")
    );
    // As if the previous start had stopped before renaming the record.
    machine.record_owner("prepared");
    let mut host = machine.open(1).await.unwrap();
    assert_eq!(host.machine_id(), id);
    let owner = host.own_space(Peer(OWNER_UID)).await.unwrap();
    assert_eq!(owner.space_id.as_str(), OWNER);
    assert_eq!((owner.kind, owner.state), (Kind::Owner, State::Associating));
    assert!(!machine.path("host/owner-space").exists());
}

#[tokio::test]
async fn a_host_started_before_the_installation_leaves_nothing() {
    let machine = Machine::new();
    fs::remove_file(machine.path("host/owner-space")).unwrap();
    let error = machine.open(0).await.unwrap_err();
    assert_eq!(error.code(), "OWNER_NOT_PREPARED");
    // Otherwise, the installation would refuse to continue.
    assert_eq!(fs::read_dir(machine.path("host")).unwrap().count(), 0);
    machine.record_owner("prepared");
    machine.open(0).await.unwrap();
}

#[tokio::test]
async fn an_unfinished_damaged_or_incomplete_installation_is_not_imported() {
    for (phase, code) in [
        ("provisioning", "OWNER_NOT_PREPARED"),
        ("other", "HOST_STATE_INVALID"),
    ] {
        let machine = Machine::new();
        machine.record_owner(phase);
        assert_eq!(machine.open(0).await.unwrap_err().code(), code);
        assert!(machine.path("host/owner-space").exists());
    }
    for name in ["data", "config", "home"] {
        for fault in ["missing", "open", "link", "foreign"] {
            let machine = Machine::new();
            let path = machine.root(OWNER).join(name);
            match fault {
                "missing" => fs::remove_dir(&path).unwrap(),
                "open" => support::set_mode(&path, 0o750),
                "link" => {
                    fs::rename(&path, machine.path("elsewhere")).unwrap();
                    std::os::unix::fs::symlink(machine.path("elsewhere"), &path).unwrap();
                }
                _ => machine.system().set_owner(&path, 0, 0).unwrap(),
            }
            for _ in 0..2 {
                let error = machine.open(0).await.unwrap_err();
                assert_eq!(error.code(), "SPACE_RESOURCE_LOST", "{name} {fault}");
            }
            assert!(machine.path("host/owner-space").exists());
        }
    }
    let machine = Machine::new();
    fs::remove_file(machine.key(OWNER)).unwrap();
    let error = machine.open(0).await.unwrap_err();
    assert_eq!(error.code(), "SPACE_RESOURCE_LOST");
    assert!(machine.path("host/owner-space").exists());
}

#[tokio::test]
async fn the_state_directory_has_one_host_and_a_lost_database_is_not_replaced() {
    let machine = Machine::new();
    let host = machine.open(0).await.unwrap();
    assert_eq!(machine.open(0).await.unwrap_err().code(), "HOST_LOCKED");
    host.close().await.unwrap();

    let database = machine.path("host/host.db");
    let saved = fs::read(&database).unwrap();
    fs::remove_file(&database).unwrap();
    for _ in 0..2 {
        let error = machine.open(0).await.unwrap_err();
        assert_eq!(error.code(), "HOST_STATE_INVALID");
    }
    assert!(!database.exists());
    fs::write(&database, saved).unwrap();
    support::set_mode(&database, 0o644);
    let error = machine.open(0).await.unwrap_err();
    assert_eq!(error.code(), "HOST_STATE_INVALID");
    support::set_mode(&database, 0o600);
    machine.open(0).await.unwrap().close().await.unwrap();

    // The key of another machine.
    let other = Machine::new();
    other.open(0).await.unwrap().close().await.unwrap();
    fs::copy(
        other.path("host/machine.key"),
        machine.path("host/machine.key"),
    )
    .unwrap();
    let error = machine.open(0).await.unwrap_err();
    assert_eq!(error.code(), "HOST_STATE_INVALID");
}

#[tokio::test]
async fn an_accepted_invitation_gives_one_private_space() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    invite(&mut host, "invite-alice", ALICE).await.unwrap();
    // Repeating the request is allowed, changing it is not.
    invite(&mut host, "invite-alice", ALICE).await.unwrap();
    assert_code(
        invite(&mut host, "invite-alice", BOB).await,
        "OPERATION_CONFLICT",
    );

    let space = accept(&mut host, "invite-alice", ALICE, 1).await.unwrap();
    assert_eq!((space.kind, space.state), (Kind::Guest, State::Associating));
    assert_eq!(space.uid, OWNER_UID + 1);
    assert_eq!(space.account, Some(account(ALICE)));
    machine.assert_live(&space, "closed", Some("associationRequired"));
    for name in [
        "data", "config", "vault", "connect", "staging", "logs", "home",
    ] {
        let directory = machine.root(space.space_id.as_str()).join(name);
        assert_eq!(machine.owner_and_mode(&directory), (space.uid, 0o700));
    }

    let again = accept(&mut host, "invite-alice", ALICE, EXPIRY + 1)
        .await
        .unwrap();
    assert_eq!(again, space);
    assert_code(
        invite(&mut host, "invite-alice-2", ALICE).await,
        "ACCOUNT_SPACE_EXISTS",
    );

    let active = bind(&mut host, &space, "instance-alice").await.unwrap();
    assert_eq!(active.state, State::Active);
    machine.assert_live(&active, "open", None);
    assert_eq!(
        bind(&mut host, &space, "instance-alice").await.unwrap(),
        active
    );
    assert_code(
        bind(&mut host, &space, "instance-other").await,
        "SPACE_IDENTITY_MISMATCH",
    );
}

#[tokio::test]
async fn an_acceptance_needs_its_proof_its_account_and_a_live_invitation() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    for id in ["invite-expired", "invite-cancelled", "invite-valid"] {
        invite(&mut host, id, ALICE).await.unwrap();
    }
    host.cancel_invitation(Peer(0), "invite-cancelled")
        .await
        .unwrap();
    host.cancel_invitation(Peer(0), "invite-cancelled")
        .await
        .unwrap();
    let before = machine.snapshot();

    assert_code(
        accept(&mut host, "invite-expired", ALICE, EXPIRY).await,
        "INVITATION_CLOSED",
    );
    assert_code(
        accept(&mut host, "invite-cancelled", ALICE, 1).await,
        "INVITATION_CLOSED",
    );
    for (id, account_id) in [("invite-valid", BOB), ("invite-missing", ALICE)] {
        assert_code(
            accept(&mut host, id, account_id, 1).await,
            "RESOURCE_NOT_FOUND",
        );
    }
    let forged = Acceptance {
        invitation_id: "invite-valid",
        account_id: ALICE,
        proof: b"forged",
    };
    assert_code(
        host.accept_invitation(Peer(OWNER_UID), forged, 1).await,
        "PROOF_REFUSED",
    );
    assert_same(&machine.snapshot(), &before);

    accept(&mut host, "invite-valid", ALICE, 1).await.unwrap();
    assert_code(
        host.cancel_invitation(Peer(0), "invite-valid").await,
        "INVITATION_CLOSED",
    );
    // A second pending invitation cannot give a second space either.
    assert_code(
        accept(&mut host, "invite-expired", ALICE, 2).await,
        "ACCOUNT_SPACE_EXISTS",
    );
}

#[tokio::test]
async fn without_a_relay_verifier_nobody_is_invited() {
    let machine = Machine::new();
    let mut host = Host::open(machine.base(), machine.system(), NoRelayProof, RETENTION, 0)
        .await
        .unwrap();
    host.bind_space(Peer(OWNER_UID), &account(OLIVE), "instance-olive", 0)
        .await
        .unwrap();
    let peer = Peer(OWNER_UID);
    assert_code(
        host.update_guest_authorization(peer, b"active").await,
        "PROOF_REFUSED",
    );
    assert_code(
        host.create_invitation(peer, "invite-alice", ALICE, EXPIRY, 0)
            .await,
        "MACHINE_NOT_AUTHORIZED",
    );
}

#[tokio::test]
async fn each_caller_only_administers_what_the_contract_allows() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let owner = host.own_space(Peer(OWNER_UID)).await.unwrap();
    let guest = Peer(alice.uid);
    let before = machine.snapshot();

    assert_code(
        host.create_invitation(guest, "invite-carol", "acct_demo_carol", EXPIRY, 1)
            .await,
        "FORBIDDEN",
    );
    assert_code(host.invitations(guest).await, "FORBIDDEN");
    assert_code(
        host.cancel_invitation(guest, "invite-carol").await,
        "FORBIDDEN",
    );
    assert_code(
        host.suspend_space(guest, &alice.space_id, 1).await,
        "FORBIDDEN",
    );
    // Whether another space exists is not revealed.
    let missing = machine::space_id(support::B);
    for id in [&bob.space_id, &owner.space_id, &missing] {
        assert_code(host.retire_space(guest, id, 1).await, "RESOURCE_NOT_FOUND");
    }
    assert_code(
        host.suspend_space(Peer(OWNER_UID), &owner.space_id, 1)
            .await,
        "RESOURCE_NOT_FOUND",
    );
    assert_code(
        host.create_invitation(Peer(0), "invite-carol", "acct_demo_carol", EXPIRY, 1)
            .await,
        "FORBIDDEN",
    );
    assert_code(host.own_space(Peer(0)).await, "FORBIDDEN");
    assert_code(host.own_space(Peer(1000)).await, "FORBIDDEN");
    assert_same(&machine.snapshot(), &before);

    assert_eq!(host.invitations(Peer(0)).await.unwrap().len(), 2);
    host.retire_space(guest, &alice.space_id, 1).await.unwrap();
    assert_code(host.own_space(guest).await, "FORBIDDEN");
}

#[tokio::test]
async fn an_account_or_an_instance_in_use_is_refused_without_a_change() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    invite(&mut host, "invite-bob", BOB).await.unwrap();
    let bob = accept(&mut host, "invite-bob", BOB, 1).await.unwrap();
    let before = machine.snapshot();
    let instance = alice.instance_id.as_deref().unwrap();
    assert_code(
        bind(&mut host, &bob, instance).await,
        "SPACE_IDENTITY_MISMATCH",
    );
    assert_code(
        host.bind_space(Peer(bob.uid), &account(ALICE), "instance-bob", 1)
            .await,
        "SPACE_IDENTITY_MISMATCH",
    );
    assert_same(&machine.snapshot(), &before);
}

#[tokio::test]
async fn suspension_only_closes_the_admission_of_one_space() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let others = machine.snapshot_without(&alice);

    let owner = Peer(OWNER_UID);
    let suspended = host.suspend_space(owner, &alice.space_id, 1).await.unwrap();
    machine.assert_live(&suspended, "closed", Some("suspended"));
    host.close().await.unwrap();

    let mut host = machine.resumed(2).await;
    let alice = host.own_space(Peer(alice.uid)).await.unwrap();
    assert_eq!(alice, suspended);
    let active = host
        .unsuspend_space(Peer(0), &alice.space_id, 3)
        .await
        .unwrap();
    machine.assert_live(&active, "open", None);
    assert_same(&machine.snapshot_without(&alice), &others);
    machine.assert_live(&bob, "open", None);
}

#[tokio::test]
async fn withdrawing_the_machine_authorization_spares_the_owner() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    invite(&mut host, "invite-carol", "acct_demo_carol")
        .await
        .unwrap();
    // A lost key must not keep the admission of its space open.
    fs::remove_file(machine.key(alice.space_id.as_str())).unwrap();
    let owner = host.own_space(Peer(OWNER_UID)).await.unwrap();

    assert_code(
        host.update_guest_authorization(Peer(OWNER_UID), b"withdrawn")
            .await,
        "SPACE_RESOURCE_LOST",
    );
    for space in [&alice, &bob] {
        let policy = machine.policy(space.space_id.as_str());
        assert_eq!(policy["admission"], "closed");
        assert_eq!(policy["reason"], "machineAuthorizationWithdrawn");
    }
    machine.assert_live(&owner, "open", None);
    assert_code(
        accept(&mut host, "invite-carol", "acct_demo_carol", 1).await,
        "MACHINE_NOT_AUTHORIZED",
    );
    assert_code(
        invite(&mut host, "invite-dave", "acct_demo_dave").await,
        "MACHINE_NOT_AUTHORIZED",
    );

    // Neither a restart nor a new association opens it.
    host.close().await.unwrap();
    let mut host = machine.open(2).await.unwrap();
    let failures = host.resume(2).await.unwrap();
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].0, alice.space_id);
    assert_eq!(machine.policy(bob.space_id.as_str())["admission"], "closed");
    // Withdrawal still works, and does not need the lost key.
    host.retire_space(Peer(0), &alice.space_id, 3)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_withdrawal_is_final_and_leaves_the_other_spaces_alone() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    invite(&mut host, "invite-old", ALICE).await.unwrap();
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let id = alice.space_id.as_str();
    fs::write(machine.root(id).join("data/note.txt"), "private").unwrap();
    let others = machine.snapshot_without(&alice);
    machine.forget_calls();

    let retired = host
        .retire_space(Peer(OWNER_UID), &alice.space_id, 10)
        .await
        .unwrap();
    assert_eq!(retired.state, State::Retired);
    assert_eq!(retired.purge_after_ms, Some(10 + RETENTION));
    assert_same(&machine.snapshot_without(&alice), &others);
    assert!(machine.calls().iter().all(|(_, space)| space == id));
    machine.assert_withdrawn(&alice);
    assert!(machine.root(id).join("data/note.txt").exists());

    // Neither a repetition, an old invitation, nor files put back help.
    let again = host.retire_space(Peer(0), &alice.space_id, 11).await;
    assert_eq!(again.unwrap(), retired);
    let old = accept(&mut host, "invite-alice-guest", ALICE, 11)
        .await
        .unwrap();
    assert_eq!(old, retired);
    assert_code(
        accept(&mut host, "invite-old", ALICE, 11).await,
        "INVITATION_CLOSED",
    );
    host.close().await.unwrap();
    fs::write(machine.key(id), "restored").unwrap();
    fs::write(machine.policy_path(id), "{}").unwrap();
    machine
        .system()
        .start_unit(&alice.space_id, Kind::Guest)
        .unwrap();
    let mut host = machine.resumed(12).await;
    machine.assert_withdrawn(&alice);

    // A new invitation gives an empty space with another identity.
    invite(&mut host, "invite-again", ALICE).await.unwrap();
    let new = accept(&mut host, "invite-again", ALICE, 13).await.unwrap();
    assert_ne!(new.space_id, alice.space_id);
    assert_eq!(new.uid, bob.uid + 1);
    let data = machine.root(new.space_id.as_str()).join("data");
    assert_eq!(fs::read_dir(data).unwrap().count(), 0);
}

#[tokio::test]
async fn a_purge_erases_the_account_and_never_frees_its_uid() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let id = &alice.space_id;
    host.retire_space(Peer(0), id, 10).await.unwrap();
    let due = 10 + RETENTION;
    host.resume(due - 1).await.unwrap();
    assert!(machine.root(id.as_str()).exists());
    assert_eq!(host.resume(due).await.unwrap().len(), 0);
    assert!(!machine.root(id.as_str()).exists());
    assert_eq!(machine.system().account(id).unwrap(), None);
    assert_eq!(host.invitations(Peer(0)).await.unwrap(), []);
    let purged = host.retire_space(Peer(0), id, due).await.unwrap();
    assert_eq!(purged.state, State::Purged);
    assert_eq!((purged.account, purged.instance_id), (None, None));
    host.close().await.unwrap();
    let database = fs::read(machine.path("host/host.db")).unwrap();
    let alice_id = ALICE.as_bytes();
    assert!(!database
        .windows(alice_id.len())
        .any(|bytes| bytes == alice_id));

    let mut host = machine.open(due).await.unwrap();
    invite(&mut host, "invite-bob", BOB).await.unwrap();
    let bob = accept(&mut host, "invite-bob", BOB, 1).await.unwrap();
    assert_eq!(bob.uid, alice.uid + 1);
}

#[tokio::test]
async fn a_deleted_account_only_loses_its_own_space_at_the_announced_date() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let bob = machine.guest(&mut host, BOB).await;
    let others = machine.snapshot_without(&host.own_space(Peer(OWNER_UID)).await.unwrap());
    let owner = Peer(OWNER_UID);
    let (olive, instance) = (account(OLIVE), "instance-olive");
    fs::write(machine.root(OWNER).join("data/note.txt"), "private").unwrap();

    // A former instance, another account or another caller changes nothing.
    let before = machine.snapshot();
    for (peer, account, instance, code) in [
        (owner, &olive, "instance-former", "SPACE_IDENTITY_MISMATCH"),
        (
            owner,
            &account(BOB),
            "instance-bob",
            "SPACE_IDENTITY_MISMATCH",
        ),
        (Peer(bob.uid), &olive, instance, "SPACE_IDENTITY_MISMATCH"),
        (Peer(0), &olive, instance, "FORBIDDEN"),
    ] {
        let refused = host.retire_deleted_account(peer, account, instance, 10);
        assert_code(refused.await, code);
    }
    // Neither does time: an active or suspended space has no date.
    host.suspend_space(Peer(0), &bob.space_id, 10)
        .await
        .unwrap();
    host.unsuspend_space(Peer(0), &bob.space_id, 10)
        .await
        .unwrap();
    machine.forget_calls();
    assert_eq!(host.purge_due(i64::MAX).await.unwrap().len(), 0);
    assert!(machine.calls().is_empty());
    assert_eq!(machine.snapshot().len(), before.len());

    let retired = host
        .retire_deleted_account(owner, &olive, instance, 10)
        .await
        .unwrap();
    assert_eq!(retired.state, State::Retired);
    assert_eq!(retired.purge_after_ms, Some(10 + RETENTION));
    machine.assert_withdrawn(&retired);
    machine.forget_calls();
    assert_eq!(host.purge_due(9 + RETENTION).await.unwrap().len(), 0);
    assert!(machine.calls().is_empty());
    assert!(machine.root(OWNER).join("data/note.txt").exists());
    host.close().await.unwrap();

    // Another retention in the configuration does not move an announced date.
    let mut host = Host::open(machine.base(), machine.system(), Relay, 10 * RETENTION, 11)
        .await
        .unwrap();
    assert_eq!(host.purge_due(10 + RETENTION).await.unwrap().len(), 0);
    assert!(!machine.root(OWNER).exists());
    let purged = host
        .retire_space(Peer(0), &retired.space_id, 0)
        .await
        .unwrap();
    assert_eq!((purged.state, purged.account), (State::Purged, None));
    let left = machine.snapshot_without(&retired);
    assert_eq!(
        left.keys().collect::<Vec<_>>(),
        others.keys().collect::<Vec<_>>()
    );
    assert!(machine.running(bob.space_id.as_str()));
    host.close().await.unwrap();
    // The host still serves the others after a restart.
    let mut host = machine.resumed(20 + RETENTION).await;
    let bob = host.own_space(Peer(bob.uid)).await.unwrap();
    machine.assert_live(&bob, "open", None);
}

#[tokio::test]
async fn a_pass_finishes_an_interrupted_withdrawal_and_reports_a_failed_purge() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let account = account(ALICE);
    let peer = Peer(alice.uid);
    machine.break_space(&alice);
    let failed = host.retire_deleted_account(peer, &account, "instance-alice", 10);
    assert_code(failed.await, "HOST_SYSTEM_FAILED");
    assert_eq!(host.purge_due(11).await.unwrap().len(), 1);
    machine.repair();
    // The space asks again, later: the first date stays.
    let retired = host
        .retire_deleted_account(peer, &account, "instance-alice", 500)
        .await
        .unwrap();
    assert_eq!(retired.purge_after_ms, Some(10 + RETENTION));

    machine.break_space(&alice);
    let failures = host.purge_due(10 + RETENTION).await.unwrap();
    assert_eq!(failures[0].0, alice.space_id);
    assert!(machine.root(alice.space_id.as_str()).exists());
    machine.repair();
    assert_eq!(host.purge_due(10 + RETENTION).await.unwrap().len(), 0);
    assert!(!machine.root(alice.space_id.as_str()).exists());
}

/// Stop at every operation on the machine, before and after its effect.
#[tokio::test]
async fn a_creation_stopped_anywhere_resumes_with_the_same_space() {
    let mut stops = 0;
    for after in [false, true] {
        for step in 0.. {
            let machine = Machine::new();
            let mut host = machine.ready().await;
            let bob = machine.guest(&mut host, BOB).await;
            invite(&mut host, "invite-alice", ALICE).await.unwrap();
            let others = machine.snapshot();
            machine.fail_at(step, after);
            let first = accept(&mut host, "invite-alice", ALICE, 1).await;
            if !machine.failed() {
                first.unwrap();
                break;
            }
            stops += 1;
            assert_code(first, "HOST_SYSTEM_FAILED");
            host.close().await.unwrap();

            // The restart finishes alone. The relay then repeats its request.
            let mut host = machine.resumed(2).await;
            let listed = host.invitations(Peer(0)).await.unwrap();
            let reserved = listed
                .into_iter()
                .find(|invitation| invitation.invitation_id == "invite-alice")
                .unwrap()
                .space;
            let space = accept(&mut host, "invite-alice", ALICE, 3).await.unwrap();
            if let Some((id, state)) = reserved {
                assert_eq!((id, state), (space.space_id.clone(), State::Associating));
            }
            machine.assert_live(&space, "closed", Some("associationRequired"));
            assert_eq!(space.uid, bob.uid + 1, "stop {step}");
            assert_eq!(machine.space_count(), 3);
            assert_same(&machine.snapshot_without(&space), &others);
        }
    }
    assert!(stops > 20, "{stops}");
}

#[tokio::test]
async fn a_withdrawal_and_a_purge_stopped_anywhere_resume() {
    let mut stops = 0;
    for after in [false, true] {
        for step in 0.. {
            let machine = Machine::new();
            let mut host = machine.ready().await;
            let alice = machine.guest(&mut host, ALICE).await;
            machine.guest(&mut host, BOB).await;
            let others = machine.snapshot_without(&alice);
            machine.fail_at(step, after);
            let first = host.retire_space(Peer(0), &alice.space_id, 10).await;
            let retired = first.is_ok();
            // Whatever failed, no departure is admitted.
            if machine.policy_path(alice.space_id.as_str()).exists() {
                let policy = machine.policy(alice.space_id.as_str());
                assert_eq!(policy["admission"], "closed");
            }
            let failures = host.resume(10 + RETENTION).await.unwrap();
            let stopped = machine.failed();
            assert!(failures.is_empty() || (retired && stopped));
            host.close().await.unwrap();

            let mut host = machine.resumed(20 + 2 * RETENTION).await;
            machine.assert_withdrawn(&alice);
            assert_eq!(host.resume(30 + 2 * RETENTION).await.unwrap().len(), 0);
            assert!(!machine.root(alice.space_id.as_str()).exists());
            assert_eq!(machine.system().account(&alice.space_id).unwrap(), None);
            assert_same(&machine.snapshot_without(&alice), &others);
            if !stopped {
                break;
            }
            stops += 1;
        }
    }
    assert!(stops > 8, "{stops}");
}

#[tokio::test]
async fn a_failed_stop_neither_blocks_the_others_nor_reopens_the_access() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    machine.break_space(&alice);
    assert_code(
        host.retire_space(Peer(0), &alice.space_id, 1).await,
        "HOST_SYSTEM_FAILED",
    );
    host.close().await.unwrap();
    machine.reboot();

    let mut host = machine.open(2).await.unwrap();
    let failures = host.resume(2).await.unwrap();
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].0, alice.space_id);
    machine.assert_live(&bob, "open", None);
    let state = host.own_space(Peer(alice.uid)).await.unwrap().state;
    assert_eq!(state, State::Retiring);
    machine.repair();
    assert_eq!(host.resume(3).await.unwrap().len(), 0);
    machine.assert_withdrawn(&alice);
}

#[tokio::test]
async fn an_older_host_database_does_not_restore_a_withdrawn_access() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    host.close().await.unwrap();
    let older = fs::read(machine.path("host/host.db")).unwrap();
    let mut host = machine.resumed(1).await;
    host.retire_space(Peer(0), &alice.space_id, 2)
        .await
        .unwrap();
    host.close().await.unwrap();
    fs::write(machine.path("host/host.db"), older).unwrap();

    let mut host = machine.open(3).await.unwrap();
    let failures = host.resume(3).await.unwrap();
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].1.code(), "SPACE_RESOURCE_LOST");
    machine.assert_withdrawn(&alice);
}

#[tokio::test]
async fn a_policy_that_cannot_be_replaced_is_closed_anyway() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let policy = machine.policy_path(alice.space_id.as_str());
    let owner = Peer(OWNER_UID);

    // Suspension.
    let others = machine.snapshot_without(&alice);
    let obstacle = machine.block_policy(&alice);
    assert_code(
        host.suspend_space(owner, &alice.space_id, 1).await,
        "HOST_SYSTEM_FAILED",
    );
    assert!(!policy.exists());
    assert_same(&machine.snapshot_without(&alice), &others);
    // The closure survives a restart that fails again.
    host.close().await.unwrap();
    let mut host = machine.open(2).await.unwrap();
    assert_eq!(host.resume(2).await.unwrap().len(), 1);
    assert!(!policy.exists());
    fs::remove_dir(&obstacle).unwrap();
    assert_eq!(host.resume(3).await.unwrap().len(), 0);
    let suspended = host.own_space(Peer(alice.uid)).await.unwrap();
    machine.assert_live(&suspended, "closed", Some("suspended"));
    let active = host
        .unsuspend_space(owner, &alice.space_id, 4)
        .await
        .unwrap();
    machine.assert_live(&active, "open", None);

    // Withdrawal of the machine authorization, then its return.
    let obstacle = machine.block_policy(&alice);
    assert_code(
        host.update_guest_authorization(owner, b"withdrawn").await,
        "HOST_SYSTEM_FAILED",
    );
    assert!(!policy.exists());
    assert_eq!(machine.policy(bob.space_id.as_str())["admission"], "closed");
    fs::remove_dir(&obstacle).unwrap();
    host.update_guest_authorization(owner, b"active")
        .await
        .unwrap();
    let active = host.own_space(Peer(alice.uid)).await.unwrap();
    machine.assert_live(&active, "open", None);

    // Without the mark of the host, a missing policy is a loss.
    fs::remove_file(&policy).unwrap();
    let failures = host.resume(5).await.unwrap();
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].1.code(), "SPACE_RESOURCE_LOST");
    assert!(!policy.exists());
}

#[tokio::test]
async fn a_space_is_stopped_if_its_policy_can_neither_be_replaced_nor_moved() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    support::set_mode(&machine.path("policy"), 0o500);
    let result = host.suspend_space(Peer(0), &alice.space_id, 1).await;
    support::set_mode(&machine.path("policy"), 0o711);
    assert_code(result, "HOST_SYSTEM_FAILED");
    assert!(!machine.running(alice.space_id.as_str()));
    machine.assert_live(&bob, "open", None);

    assert_eq!(host.resume(2).await.unwrap().len(), 0);
    let suspended = host.own_space(Peer(alice.uid)).await.unwrap();
    machine.assert_live(&suspended, "closed", Some("suspended"));
}

#[tokio::test]
async fn a_late_withdrawal_does_not_extend_the_retention() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let due = 10 + RETENTION;
    for space in [&alice, &bob] {
        machine.break_space(space);
        assert_code(
            host.retire_space(Peer(0), &space.space_id, 10).await,
            "HOST_SYSTEM_FAILED",
        );
        let retiring = host.own_space(Peer(space.uid)).await.unwrap();
        assert_eq!(retiring.state, State::Retiring);
        assert_eq!(retiring.purge_after_ms, Some(due));
    }
    machine.repair();
    // Asking again just before the deadline does not move it.
    let retired = host
        .retire_space(Peer(0), &bob.space_id, due - 1)
        .await
        .unwrap();
    assert_eq!(retired.state, State::Retired);
    assert_eq!(retired.purge_after_ms, Some(due));
    host.close().await.unwrap();

    let mut host = machine.resumed(due).await;
    for space in [&alice, &bob] {
        assert!(!machine.root(space.space_id.as_str()).exists());
        let purged = host.retire_space(Peer(0), &space.space_id, due).await;
        assert_eq!(purged.unwrap().state, State::Purged);
    }
}

#[tokio::test]
async fn a_revoked_instance_is_replaced_once_and_never_comes_back() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let others = machine.snapshot_without(&alice);
    let (first, second, third) = ("instance-alice", "instance-alice-2", "instance-alice-3");

    let replaced = replace(&mut host, &alice, first, second).await.unwrap();
    assert_eq!(replaced.instance_id.as_deref(), Some(second));
    assert_eq!(replaced.revision, alice.revision + 1);
    assert_eq!(
        (replaced.state, &replaced.space_id),
        (State::Active, &alice.space_id)
    );
    machine.assert_live(&replaced, "open", None);

    // The answer was lost: the same request, or a plain binding, changes nothing.
    let before = machine.snapshot();
    let again = replace(&mut host, &alice, first, second).await.unwrap();
    assert_eq!(again, replaced);
    assert_eq!(bind(&mut host, &alice, second).await.unwrap(), replaced);
    host.close().await.unwrap();
    let mut host = machine.resumed(2).await;
    assert_eq!(bind(&mut host, &alice, second).await.unwrap(), replaced);
    assert_same(&machine.snapshot(), &before);

    // A late request of a former instance, with the proof it had.
    let latest = replace(&mut host, &alice, second, third).await.unwrap();
    for (former, instance) in [(first, second), (first, first), (second, first)] {
        let late = replace(&mut host, &alice, former, instance).await;
        assert_code(late, "PROOF_REFUSED");
        let late = bind(&mut host, &alice, instance).await;
        assert_code(late, "SPACE_IDENTITY_MISMATCH");
    }
    machine.assert_live(&latest, "open", None);
    assert_same(&machine.snapshot_without(&alice), &others);
}

#[tokio::test]
async fn a_replacement_without_every_guarantee_changes_nothing() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let (former, new) = ("instance-alice", "instance-alice-2");
    let valid = replacement_proof(&host, &alice, former, new);
    let known = account(ALICE);
    let peer = Peer(alice.uid);
    let before = machine.snapshot();

    // The proof of another instance, or of another space, is worth nothing.
    for proof in [
        Vec::new(),
        replacement_proof(&host, &alice, former, "instance-alice-3"),
        replacement_proof(&host, &alice, "instance-bob", new),
        replacement_proof(&host, &bob, former, new),
    ] {
        let refused = host.replace_instance(peer, &known, new, &proof, 1).await;
        assert_code(refused, "PROOF_REFUSED");
    }
    let mut elsewhere = account(ALICE);
    elsewhere.relay_origin = "https://other.example".to_owned();
    for (peer, account, instance, code) in [
        (peer, &account(BOB), new, "SPACE_IDENTITY_MISMATCH"),
        (peer, &elsewhere, new, "SPACE_IDENTITY_MISMATCH"),
        (peer, &known, "short", "INVALID_REQUEST"),
        (Peer(bob.uid), &known, new, "SPACE_IDENTITY_MISMATCH"),
        (Peer(0), &known, new, "FORBIDDEN"),
        (Peer(1000), &known, new, "FORBIDDEN"),
    ] {
        let refused = host
            .replace_instance(peer, account, instance, &valid, 1)
            .await;
        assert_code(refused, code);
    }
    // Even attested, the instance of another space stays there.
    let taken = replace(&mut host, &alice, former, "instance-bob").await;
    assert_code(taken, "SPACE_IDENTITY_MISMATCH");
    assert_same(&machine.snapshot(), &before);
    assert_eq!(host.own_space(peer).await.unwrap(), alice);

    // A first association goes through `bind_space` only.
    invite(&mut host, "invite-carol", "acct_demo_carol")
        .await
        .unwrap();
    let carol = accept(&mut host, "invite-carol", "acct_demo_carol", 1)
        .await
        .unwrap();
    let refused = replace(&mut host, &carol, "instance-carol", "instance-carol-2").await;
    assert_code(refused, "SPACE_IDENTITY_MISMATCH");
    machine.assert_live(&carol, "closed", Some("associationRequired"));

    host.retire_space(Peer(0), &alice.space_id, 2)
        .await
        .unwrap();
    let refused = replace(&mut host, &alice, former, new).await;
    assert_code(refused, "FORBIDDEN");
    machine.assert_withdrawn(&alice);
    host.close().await.unwrap();

    // Until the relay has a format, every replacement is refused.
    let mut host = Host::open(machine.base(), machine.system(), NoRelayProof, RETENTION, 3)
        .await
        .unwrap();
    let refused = host
        .replace_instance(Peer(bob.uid), &account(BOB), "instance-bob-2", b"", 3)
        .await;
    assert_code(refused, "PROOF_REFUSED");
    machine.assert_live(&bob, "open", None);
}

#[tokio::test]
async fn a_replacement_does_not_lift_another_closure() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    host.suspend_space(Peer(0), &alice.space_id, 1)
        .await
        .unwrap();
    let suspended = replace(&mut host, &alice, "instance-alice", "instance-alice-2")
        .await
        .unwrap();
    assert_eq!(suspended.state, State::Suspended);
    machine.assert_live(&suspended, "closed", Some("suspended"));

    host.update_guest_authorization(Peer(OWNER_UID), b"withdrawn")
        .await
        .unwrap();
    let withdrawn = replace(&mut host, &bob, "instance-bob", "instance-bob-2")
        .await
        .unwrap();
    machine.assert_live(&withdrawn, "closed", Some("machineAuthorizationWithdrawn"));
}

/// The policy may come from an older `host.db`, after a withdrawal.
#[tokio::test]
async fn a_replacement_never_creates_a_lost_resource_again() {
    let machine = Machine::new();
    let mut host = machine.ready().await;
    let alice = machine.guest(&mut host, ALICE).await;
    let bob = machine.guest(&mut host, BOB).await;
    let policy = machine.policy_path(alice.space_id.as_str());
    fs::remove_file(&policy).unwrap();
    fs::remove_file(machine.key(bob.space_id.as_str())).unwrap();
    for (space, former) in [(&alice, "instance-alice"), (&bob, "instance-bob")] {
        let lost = replace(&mut host, space, former, "instance-next").await;
        assert_code(lost, "SPACE_RESOURCE_LOST");
        assert_eq!(host.own_space(Peer(space.uid)).await.unwrap(), *space);
    }
    assert!(!policy.exists());
    assert_eq!(machine.policy(bob.space_id.as_str())["admission"], "closed");
}

/// Stop at every operation on the machine, before and after its effect.
#[tokio::test]
async fn a_replacement_stopped_anywhere_is_undone_or_completed() {
    let (former, new) = ("instance-alice", "instance-alice-2");
    let (mut undone, mut completed) = (0, 0);
    for after in [false, true] {
        for step in 0.. {
            let machine = Machine::new();
            let mut host = machine.ready().await;
            let alice = machine.guest(&mut host, ALICE).await;
            let others = machine.snapshot_without(&alice);
            machine.fail_at(step, after);
            let first = replace(&mut host, &alice, former, new).await;
            if !machine.failed() {
                first.unwrap();
                break;
            }
            assert_code(first, "HOST_SYSTEM_FAILED");
            // The policy of the former instance is never left open.
            let id = alice.space_id.as_str();
            if machine.policy_path(id).exists() && machine.policy(id)["admission"] == "open" {
                assert_eq!(machine.policy(id)["revision"], alice.revision + 1);
            }
            // Not closed properly, as after a crash.
            drop(host);

            let mut host = machine.resumed(2).await;
            let resumed = host.own_space(Peer(alice.uid)).await.unwrap();
            machine.assert_live(&resumed, "open", None);
            if resumed == alice {
                undone += 1;
            } else {
                assert_eq!(resumed.instance_id.as_deref(), Some(new));
                completed += 1;
            }
            let replaced = replace(&mut host, &alice, former, new).await.unwrap();
            assert_eq!(replaced.revision, alice.revision + 1, "stop {step}");
            assert_eq!(replaced.instance_id.as_deref(), Some(new));
            machine.assert_live(&replaced, "open", None);
            assert_same(&machine.snapshot_without(&alice), &others);
        }
    }
    assert!(undone > 5 && completed > 5, "{undone} {completed}");
}

#[tokio::test]
async fn the_machine_signs_only_the_initial_offer_of_its_owner() {
    use macro_server::connect::{
        canonical::{encode_key, timestamp},
        session::{verify, Challenge, OfferSubject, RelayOrigin, Statement},
    };
    let machine = Machine::new();
    let mut host = machine.resumed(0).await;
    let owner = Peer(OWNER_UID);
    let origin = RelayOrigin::parse("https://relay.example").unwrap();
    let challenge = Challenge {
        contract: "macro-server-1".into(),
        nonce: encode_key(&[7; 32]),
        challenge_id: "challenge-local".into(),
        issued_at: timestamp(0).unwrap(),
        expires_at: timestamp(60_000).unwrap(),
    };
    let subject = OfferSubject {
        association_id: "association-local".into(),
        offer_sha256: "ab".repeat(32),
        machine_id: host.machine_id().into(),
        space_id: OWNER.into(),
    };
    let public = host.machine_public_key().await.unwrap();
    let signature = host
        .sign_offer(owner, &origin, &subject, &challenge, 1)
        .await
        .unwrap();
    let statement = Statement::MachineOffer(subject.clone());
    verify(
        &public,
        &statement.bytes(&origin, &challenge).unwrap(),
        &signature,
    )
    .unwrap();
    for peer in [Peer(0), Peer(OWNER_UID + 1)] {
        assert!(matches!(
            host.sign_offer(peer, &origin, &subject, &challenge, 1)
                .await,
            Err(HostError::Forbidden)
        ));
    }
    for invalid in [
        OfferSubject {
            space_id: support::B.into(),
            ..subject.clone()
        },
        OfferSubject {
            machine_id: "another-machine".into(),
            ..subject.clone()
        },
        OfferSubject {
            offer_sha256: "x".repeat(64),
            ..subject.clone()
        },
    ] {
        assert!(host
            .sign_offer(owner, &origin, &invalid, &challenge, 1)
            .await
            .is_err());
    }
    assert!(host
        .sign_offer(owner, &origin, &subject, &challenge, 60_000)
        .await
        .is_err());
    host.bind_space(owner, &account(OLIVE), "instance-olive", 1)
        .await
        .unwrap();
    assert!(matches!(
        host.sign_offer(owner, &origin, &subject, &challenge, 2)
            .await,
        Err(HostError::Forbidden)
    ));
}

#[tokio::test]
async fn the_local_socket_never_accepts_an_identity_from_the_message() {
    use macro_server::connect::{producer::Clock, session::RelayOrigin};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::UnixStream,
    };
    struct Now;
    impl Clock for Now {
        fn now(&self) -> i64 {
            1
        }
    }
    let machine = Machine::new();
    let mut host = machine.resumed(0).await;
    let origin = RelayOrigin::parse("https://relay.example").unwrap();
    let own = macro_server::identity::effective_uid() == OWNER_UID;
    for (extra, expected) in [
        ("", if own { None } else { Some("FORBIDDEN") }),
        (",\"uid\":70000", Some("INVALID_REQUEST")),
        (",\"path\":\"/tmp\"", Some("INVALID_REQUEST")),
    ] {
        let (mut client, server) = UnixStream::pair().unwrap();
        let request = format!(
            "{{\"v\":1,\"op\":\"space.self\",\"operationId\":\"operation-self\"{extra}}}\n"
        );
        client.write_all(request.as_bytes()).await.unwrap();
        host.serve_association(server, &origin, &Now).await.unwrap();
        let mut answer = String::new();
        client.read_to_string(&mut answer).await.unwrap();
        let response: serde_json::Value = serde_json::from_str(&answer).unwrap();
        if let Some(code) = expected {
            assert_eq!(response, serde_json::json!({"v":1,"code":code}));
        } else {
            assert_eq!(response["result"]["spaceId"], OWNER);
        }
    }
}
