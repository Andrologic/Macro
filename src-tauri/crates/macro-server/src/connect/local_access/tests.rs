//! Real database and receipt of a synthetic association.
use super::*;
use crate::connect::{
    association_store::tests::{confirm_owner, new_space, restart, restart_owner},
    canonical::millis,
    producer::InstanceStore,
    rights::RightsState,
    store::SpaceInstanceStore,
};

/// Written by Desktop, see `serverAccessCodes.test.ts`.
const DESKTOP: &str = "macro-device-1:eyJhY2NvdW50X2lkIjoiYWNjb3VudC1hbGljZSIsImRldmljZV9pZCI6ImRldmljZS1uZXctMDEiLCJsYWJlbCI6IlBvcnRhYmxlIGTigJlBbGljZSIsInB1YmxpY19rZXkiOiJCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjIiwicmVsYXlfb3JpZ2luIjoiaHR0cHM6Ly9yZWxheS5leGFtcGxlIiwic2Vzc2lvbl9pZCI6InNlc3Npb24tbmV3LTAxIn0";
const RELAY: &str = "https://relay.example";

fn account() -> Account {
    Account {
        relay_origin: RELAY.into(),
        account_id: "account-alice".into(),
    }
}

fn wire() -> Value {
    json!({
        "relay_origin": RELAY, "account_id": "account-alice", "session_id": "session-new-01",
        "device_id": "device-new-01", "label": "Portable d’Alice",
        "public_key": encode_key(&[7; 32]),
    })
}

fn code(value: &Value) -> String {
    format!(
        "{DEVICE}{}",
        encode_key(canonical_json(value).unwrap().as_bytes())
    )
}

fn device() -> DeviceCode {
    DeviceCode::parse(&code(&wire())).unwrap()
}

/// Space associated by its first device, whose session is now over.
async fn associated() -> (crate::support::Spaces, SpaceStore, SpaceInstanceStore) {
    let (spaces, _, store) = new_space().await;
    let owner = confirm_owner([encode_key(&[8; 32]), encode_key(&[9; 32])], [4; 32]);
    let origin = RelayOrigin::parse(RELAY).unwrap();
    let now = millis("2026-01-10T07:01:00Z").unwrap();
    let store = restart_owner(store, &origin, &owner, now).await;
    let (instance, _) = SpaceInstanceStore::resume(&store, &origin, &owner.binding().instance_id)
        .await
        .unwrap();
    (spaces, store, instance)
}

fn target(session: &str, device: &str) -> Device {
    Device {
        account_id: "account-alice".into(),
        session_id: session.into(),
        device_id: device.into(),
    }
}

async fn sql(store: &SpaceStore, statement: &'static str) {
    sqlx::raw_sql(statement)
        .execute(store.pool())
        .await
        .unwrap();
}

#[test]
fn a_code_is_read_like_desktop_writes_it() {
    // Same expected text as `serverAccessCodes.test.ts`.
    assert_eq!(key_check(&encode_key(&[7; 32])), "3fda 7faa 97ac e12a");
    let text = code(&wire());
    assert_eq!(text, DESKTOP);
    let wrapped = format!(" {}\r\n{}\n", &text[..40], &text[40..]);
    assert_eq!(DeviceCode::parse(&wrapped).unwrap(), device());
    assert_eq!(device().label(), "Portable d’Alice");

    let mut refused = vec![
        String::new(),
        "macro-device-1:".into(),
        text.replace("macro-device-1:", "macro-access-1:"),
        format!("{text}{}", "A".repeat(MAX_CODE)),
        text[..text.len() - 4].into(),
    ];
    for (field, value) in [
        ("relay_origin", json!("http://relay.example")),
        ("relay_origin", json!("https://relay.example/")),
        ("account_id", json!("bad id")),
        ("session_id", json!("")),
        ("label", json!("a\u{202e}b")),
        ("label", json!("a\nb")),
        ("public_key", json!("AAAA")),
        ("role", json!("owner")),
    ] {
        let mut changed = wire();
        changed[field] = value;
        refused.push(code(&changed));
    }
    for text in refused {
        assert_eq!(
            DeviceCode::parse(&text).unwrap_err().as_str(),
            "validation_failed",
            "{text}"
        );
    }
}

#[tokio::test]
async fn the_owner_gets_the_rights_of_the_first_device_until_connect_publishes_them() {
    let (_spaces, store, instance) = associated().await;
    let first = target("session-alice-01", "device-alice-01");
    let before = instance.device(&first).await.unwrap().unwrap();

    let granted = grant_access(&store, &account(), &device(), Others::Keep, "Salon")
        .await
        .unwrap();
    assert_eq!(granted.revoked, 0);
    let new = target("session-new-01", "device-new-01");
    let record = instance.device(&new).await.unwrap().unwrap();
    let mut expected = before.rights.permissions.clone();
    expected.retain(|permission| *permission != Permission::InvitationsManage);
    assert_eq!(record.rights.permissions, expected);
    assert!(expected.contains(&Permission::DevicesManage));
    assert_eq!(record.encryption_key, Some(encode_key(&[7; 32])));
    // Connect knows nothing yet, and the first device is unchanged.
    let pending = instance.unpublished_rights().await.unwrap();
    assert_eq!(pending, [record.rights.clone()]);
    assert_eq!(instance.device(&first).await.unwrap().unwrap(), before);

    // The code holds what Desktop needs, for this session only.
    let encoded = granted.code.strip_prefix(SERVER).unwrap();
    let answer: Value = serde_json::from_slice(&decode_key(encoded).unwrap()).unwrap();
    let fields = |value: &Value| {
        let names: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
        names.join(" ")
    };
    // `readServerCode` accepts exactly these fields.
    assert_eq!(
        fields(&answer),
        "account_id binding device_id machine relay_origin session_id"
    );
    assert_eq!(
        fields(&answer["machine"]),
        "architecture label machine_id platform"
    );
    assert_eq!(answer["session_id"], "session-new-01");
    assert_eq!(answer["machine"]["label"], "Salon");
    assert_eq!(answer["binding"]["account_id"], "account-alice");
    let key = answer["binding"]["instance_encryption_public_key"]
        .as_str()
        .unwrap();
    assert_eq!(granted.check, key_check(key));

    // After a lost terminal, the same command gives the same answer.
    let again = grant_access(&store, &account(), &device(), Others::Keep, "Salon").await;
    assert_eq!(again.unwrap(), granted);
    assert_eq!(instance.device(&new).await.unwrap().unwrap(), record);
}

#[tokio::test]
async fn a_lost_device_loses_its_access_in_the_same_transaction() {
    let (_spaces, store, instance) = associated().await;
    let granted = grant_access(&store, &account(), &device(), Others::Revoke, "Salon")
        .await
        .unwrap();
    assert_eq!(granted.revoked, 1);
    let first = target("session-alice-01", "device-alice-01");
    let lost = instance.device(&first).await.unwrap().unwrap();
    assert_eq!(lost.rights.state, RightsState::Revoked);
    assert_eq!(lost.encryption_key, None);
    // Connect hears the revocation first.
    let pending = instance.unpublished_rights().await.unwrap();
    assert_eq!(pending[0], lost.rights);
    assert_eq!(pending.len(), 2);

    // A revoked session never comes back, even from the machine.
    let mut old = wire();
    old["session_id"] = "session-alice-01".into();
    old["device_id"] = "device-alice-01".into();
    let old = DeviceCode::parse(&code(&old)).unwrap();
    let refused = grant_access(&store, &account(), &old, Others::Revoke, "Salon").await;
    assert_eq!(refused.unwrap_err().as_str(), "session_revoked");
    let kept = target("session-new-01", "device-new-01");
    let kept = instance.device(&kept).await.unwrap().unwrap();
    assert_eq!(kept.rights.state, RightsState::Granted);
}

/// Code of the refusal, once the devices were seen unchanged.
async fn refused(store: &SpaceStore, account: Account) -> &'static str {
    let result = grant_access(store, &account, &device(), Others::Revoke, "Salon").await;
    let devices: Vec<i64> = sqlx::query_scalar("SELECT generation FROM server_devices")
        .fetch_all(store.pool())
        .await
        .unwrap();
    assert_eq!(devices, [1]);
    result.unwrap_err().as_str()
}

#[tokio::test]
async fn another_account_and_a_closed_space_are_refused_without_a_change() {
    let (_spaces, store, _) = associated().await;
    // The policy of the host names another account, then another relay.
    for (relay_origin, account_id) in [
        (RELAY, "account-other"),
        ("https://other.example", "account-alice"),
    ] {
        let other = Account {
            relay_origin: relay_origin.into(),
            account_id: account_id.into(),
        };
        let code = refused(&store, other).await;
        assert_eq!(code, "not_found");
    }
    // The database is bound to another account than the policy.
    sql(
        &store,
        "UPDATE server_space SET account_id = 'account-other'",
    )
    .await;
    let code = refused(&store, account()).await;
    assert_eq!(code, "admission_closed");
    sql(
        &store,
        "UPDATE server_space SET account_id = 'account-alice'",
    )
    .await;

    // Connect confirmed the withdrawal: a restart does not help either.
    crate::recovery::withdraw(&store).await.unwrap();
    let store = restart(store).await;
    let code = refused(&store, account()).await;
    assert_eq!(code, "admission_closed");
}
