//! Association, possession proofs, service session and proposed routes.
use crate::{
    connect::{association::*, canonical::*, message::Message, session::*, transport::*},
    examples::{code, fixture, valid},
};
use ring::hmac;
use serde_json::{json, Value};

pub const NOW: &str = "2026-01-10T07:00:10.000Z";

pub fn now() -> i64 {
    millis(NOW).unwrap()
}

pub fn challenge() -> Challenge {
    Challenge {
        contract: "macro-server-1".into(),
        challenge_id: "challenge-01".into(),
        nonce: encode_key(&[9; 32]),
        issued_at: "2026-01-10T07:00:00Z".into(),
        expires_at: "2026-01-10T07:01:00Z".into(),
    }
}

pub fn relay() -> RelayOrigin {
    RelayOrigin::parse("https://relay.example").unwrap()
}

fn offer() -> Value {
    valid("response-association-read").value()["result"]["offer"].clone()
}

/// The example confirmation, authenticated with the secret of this offer.
fn confirmation(secret: &Secret, change: impl Fn(&mut Value)) -> Message {
    let mut value = valid("request-association-confirm").value().clone();
    change(&mut value);
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.expose().as_bytes());
    let proof = hmac::sign(&key, &association_transcript(&value).unwrap());
    let hex: String = proof.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    value["body"]["confirmation_hmac"] = hex.into();
    Message::new(value).unwrap()
}

fn pending() -> (PendingOffer, Secret) {
    let secret = Secret::generate().unwrap();
    (PendingOffer::new(offer(), secret.clone()).unwrap(), secret)
}

#[test]
fn the_example_proof_is_verified_and_covers_the_account() {
    let secret = fixture("manifest.json")["association_secret"].clone();
    let verify = |value: &Value| {
        let proof = decode_hex(value["body"]["confirmation_hmac"].as_str().unwrap()).unwrap();
        let transcript = association_transcript(value).unwrap();
        verify_hmac(secret.as_str().unwrap().as_bytes(), &transcript, &proof)
    };
    let mut value = valid("request-association-confirm").value().clone();
    assert!(verify(&value));
    value["account_id"] = "account-bruno".into();
    assert!(!verify(&value));
}

#[test]
fn an_offer_is_confirmed_once_and_its_retry_is_accepted() {
    let (mut pending, secret) = pending();
    let request = confirmation(&secret, |_| {});
    assert_eq!(code(pending.confirm(&request, now())), None);
    // The same confirmation after a lost answer, even once the offer expired.
    let retry = confirmation(&secret, |value| {
        value["request_id"] = "request-retry".into()
    });
    assert_eq!(code(pending.confirm(&retry, now() + 3_600_000)), None);
    let other = confirmation(&secret, |value| {
        value["account_id"] = "account-bruno".into()
    });
    assert_eq!(
        code(pending.confirm(&other, now())),
        Some("association_used")
    );
}

#[test]
fn an_offer_refuses_expired_reused_and_repeated_wrong_proofs() {
    let (mut pending, secret) = pending();
    let request = confirmation(&secret, |_| {});
    let expiry = millis("2026-01-10T07:05:00Z").unwrap();
    for time in [expiry, millis("2026-01-10T06:54:59Z").unwrap()] {
        assert_eq!(
            code(pending.confirm(&request, time)),
            Some("association_expired")
        );
    }
    let key = offer()["space"]["encryption_public_key"].clone();
    let reused = confirmation(&secret, |value| {
        value["body"]["device_encryption_public_key"] = key.clone();
    });
    assert_eq!(code(pending.confirm(&reused, now())), Some("key_reused"));

    let wrong = confirmation(&Secret::generate().unwrap(), |_| {});
    for _ in 0..ATTEMPTS {
        assert_eq!(
            code(pending.confirm(&wrong, now())),
            Some("integrity_failed")
        );
    }
    assert_eq!(
        code(pending.confirm(&request, now())),
        Some("association_expired")
    );
}

#[test]
fn only_the_instance_of_the_offer_completes_the_association() {
    let (mut pending, secret) = pending();
    let request = confirmation(&secret, |_| {});
    let answer = |change: &dyn Fn(&mut Value)| {
        let mut value = valid("response-association-confirm").value().clone();
        value["result"]["receipt"]["parameters_sha256"] =
            parameters_digest(request.value()).unwrap().into();
        change(&mut value["result"]["receipt"]["result"]);
        Message::new(value).unwrap()
    };
    let good = answer(&|_| {});
    assert_eq!(
        code(pending.complete(&good, now())),
        Some("validation_failed")
    );
    pending.confirm(&request, now()).unwrap();
    let associated = pending.complete(&good, now() + 3_600_000).unwrap();
    assert_eq!(associated.binding().instance_id, "instance-alice-01");
    assert_eq!(associated.rights().generation, 1);
    assert_eq!(
        json!(associated.receipt()),
        good.value()["result"]["receipt"]
    );
    let substituted = answer(&|result| {
        result["binding"]["instance_encryption_public_key"] = encode_key(&[8; 32]).into();
    });
    assert_eq!(
        code(pending.complete(&substituted, now() + 3_600_000)),
        Some("identity_mismatch")
    );
}

#[test]
fn a_link_keeps_its_secret_out_of_debug_output() {
    let (pending, secret) = pending();
    assert!(pending.fragment().ends_with(secret.expose()));
    assert_eq!(format!("{secret:?}"), "Secret");
    assert!(Secret::parse("synthetic").is_err());
}

#[test]
fn a_proof_is_bound_to_its_purpose_relay_subject_and_challenge() {
    let (key, document) = SigningKey::generate().unwrap();
    let public = SigningKey::from_pkcs8(&document).unwrap().public_key();
    assert_eq!(public, key.public_key());
    let subject = pending().0.subject();
    let statement = Statement::MachineOffer(subject.clone());
    let signature = key.sign(&statement, &relay(), &challenge(), now()).unwrap();
    let check = |statement: Statement, relay: &RelayOrigin, challenge: &Challenge| {
        code(verify(
            &public,
            &statement.bytes(relay, challenge).unwrap(),
            &signature,
        ))
    };
    assert_eq!(check(statement.clone(), &relay(), &challenge()), None);

    let refused = Some("unauthorized");
    let other_relay = RelayOrigin::parse("https://other.example").unwrap();
    assert_eq!(
        check(statement.clone(), &other_relay, &challenge()),
        refused
    );
    let mut nonce = challenge();
    nonce.nonce = encode_key(&[8; 32]);
    assert_eq!(check(statement, &relay(), &nonce), refused);
    let space = Statement::SpaceOffer(subject.clone());
    assert_eq!(check(space, &relay(), &challenge()), refused);
    let mut digest = subject;
    digest.offer_sha256 = "0".repeat(64);
    assert_eq!(
        check(Statement::MachineOffer(digest), &relay(), &challenge()),
        refused
    );
}

#[test]
fn unbounded_or_expired_challenges_are_never_signed() {
    let (key, _) = SigningKey::generate().unwrap();
    let statement = Statement::MachineOffer(pending().0.subject());
    let sign = |change: &dyn Fn(&mut Challenge), now| {
        let mut challenge = challenge();
        change(&mut challenge);
        code(key.sign(&statement, &relay(), &challenge, now))
    };
    assert_eq!(sign(&|_| {}, now()), None);
    assert_eq!(sign(&|_| {}, now() + 60_000), Some("clock_untrusted"));
    let invalid = Some("validation_failed");
    assert_eq!(
        sign(&|c| c.expires_at = "2026-01-10T07:02:01Z".into(), now()),
        invalid
    );
    assert_eq!(sign(&|c| c.nonce = "short".into(), now()), invalid);
    assert_eq!(
        sign(&|c| c.challenge_id = "../offers".into(), now()),
        invalid
    );
    assert_eq!(
        sign(&|c| c.contract = "macro-server-2".into(), now()),
        Some("unsupported_version")
    );
    let extra = json!({ "contract": "macro-server-1", "challenge_id": "challenge-01",
        "nonce": encode_key(&[9; 32]), "issued_at": NOW, "expires_at": NOW, "text": "sign me" });
    assert!(serde_json::from_value::<Challenge>(extra).is_err());
}

#[test]
fn routes_and_origins_accept_no_foreign_segment() {
    let path = Route::Result {
        instance: "instance-alice-01",
        delivery: "delivery-01",
    };
    assert_eq!(
        path.path().unwrap(),
        "/pilot/v2/macro-server/instances/instance-alice-01/deliveries/delivery-01/result"
    );
    for id in [
        "../../account",
        "short",
        "instance/01",
        "instance%2f01",
        "instance-01?x",
    ] {
        assert!(Route::Poll { instance: id }.path().is_err(), "{id}");
        let instance = "instance-alice-01";
        let delivery = Route::Authorize {
            instance,
            delivery: id,
        };
        assert!(delivery.path().is_err(), "{id}");
    }
    for origin in ["https://relay.example", "https://relay.example:8443"] {
        assert_eq!(RelayOrigin::parse(origin).unwrap().as_str(), origin);
    }
    for origin in [
        "http://relay.example",
        "https://",
        "https://relay.example/",
        "https://Relay.example",
        "https://user@relay.example",
        "https://relay.example:443",
        "https://relay.example:0",
        "https://relay.example?x",
        "https://relay..example",
    ] {
        assert!(RelayOrigin::parse(origin).is_err(), "{origin}");
    }
}

#[test]
fn only_an_exact_contract_is_negotiated() {
    let reply = |status, body: Value| {
        code(negotiate(&RelayReply {
            status,
            body: body.to_string().into_bytes(),
        }))
    };
    assert_eq!(
        reply(200, json!({ "contracts": ["macro-server-1"], "later": 1 })),
        None
    );
    let refused = Some("unsupported_version");
    assert_eq!(
        reply(200, json!({ "contracts": ["macro-server-2"] })),
        refused
    );
    assert_eq!(reply(200, json!({})), refused);
    assert_eq!(
        reply(404, json!({ "contracts": ["macro-server-1"] })),
        refused
    );
    assert_eq!(reply(503, json!({})), Some("unavailable"));
}

/// Connect answers a repeated confirmation under its new `request_id`, with the
/// receipt recorded while the offer was valid.
#[test]
fn a_repeated_confirmation_recovers_the_association_after_expiry() {
    let (mut pending, secret) = pending();
    let request = confirmation(&secret, |_| {});
    let retry = confirmation(&secret, |value| {
        value["request_id"] = "request-retry".into()
    });
    let answer = |request: &Message| {
        let mut value = valid("response-association-confirm").value().clone();
        value["request_id"] = request.value()["request_id"].clone();
        value["result"]["replayed"] = true.into();
        value["result"]["receipt"]["parameters_sha256"] =
            parameters_digest(request.value()).unwrap().into();
        Message::new(value).unwrap()
    };
    let late = millis("2026-01-10T07:05:00Z").unwrap() + 3_600_000;
    pending.confirm(&request, now()).unwrap();
    let original = pending.complete(&answer(&request), late).unwrap();
    pending.confirm(&retry, late).unwrap();
    let recovered = pending.complete(&answer(&retry), late).unwrap();
    assert_eq!(recovered, original);
    assert_eq!(
        code(pending.complete(&answer(&request), late)),
        Some("exchange_correlation")
    );

    // A refused confirmation does not change the expected answer.
    let other = confirmation(&secret, |value| {
        value["request_id"] = "request-other".into();
        value["account_id"] = "account-bruno".into();
    });
    assert_eq!(
        code(pending.confirm(&other, late)),
        Some("association_used")
    );
    assert_eq!(pending.complete(&answer(&retry), late).unwrap(), original);
}
