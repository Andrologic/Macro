//! `space.replace` through the real socket and the real host, with the answers of
//! the local test relay. The space and the machine stay simulated.
//!
//! The verifier exists only here. It asks the relay itself during the decision and
//! never reads the bytes that the space sent. The installed host has no network
//! and verifies a signed challenge locally.
use super::{
    listen,
    machine::{self, assert_same, FakeSystem, Machine, OLIVE, OWNER_UID, RETENTION},
    refused, replace_request, replaced_by, serving_with, PROMPT,
};
use crate::{
    connect::{
        association_store::{
            tests::{installed_space, restart_owner},
            Outcome,
        },
        canonical::{domain_bytes, encode_key, millis},
        host_client::reassociation::tests::{new_keys, reopen, restored, FakeHost},
        session::{Challenge, RelayOrigin, SigningKey},
        test_hpke::Suite,
        transport::{Method, PREFIX},
        CONTRACT,
    },
    host::{
        database, AcceptanceClaim, Account, GuestAuthorization, Host, HostError, Kind, Peer,
        RelayVerifier, ReplacementClaim,
    },
    identity::effective_uid,
    recovery::check_hold,
    recovery::tests::relay::{Https, Relay, Server},
    support,
};
use reqwest::Certificate;
use ring::signature::Ed25519KeyPair;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    path::PathBuf,
    rc::Rc,
    thread,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

/// Longer than the HTTPS client of the bench may take: the host waits for it.
const DECISION: Duration = Duration::from_secs(80);

async fn ask(path: &PathBuf, request: &str) -> Value {
    let mut stream = UnixStream::connect(path).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    timeout(DECISION, BufReader::new(stream).read_line(&mut answer))
        .await
        .expect("no decision")
        .unwrap();
    serde_json::from_str(&answer).unwrap()
}

/// Account of the device that `recovery.ts` opens.
const ACCOUNT: &str = "account-shared";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Attestation {
    contract: String,
    challenge_id: String,
    subject: Value,
    observed_at: String,
    result: Revocation,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revocation {
    revoked_at: String,
}

/// Trusted component of the bench: the key of the machine and the only
/// certificate accepted for the relay.
#[derive(Clone)]
struct Bench {
    origin: RelayOrigin,
    certificate: Certificate,
    key: Vec<u8>,
}

impl Bench {
    /// Body of the attestation, or why there is none.
    async fn attest(&self, claim: &ReplacementClaim) -> Result<Vec<u8>, String> {
        assert_eq!(claim.account.relay_origin, self.origin.as_str());
        let https = Https::trusting(self.origin.clone(), self.certificate.clone());
        let post = async |path: &str, body: Value| {
            let body = body.to_string();
            match https.call(Method::Post, path, None, body.as_bytes()).await {
                Ok(reply) if reply.status == 200 => Ok(reply.body),
                Ok(reply) => Err(reply.status.to_string()),
                Err(_) => Err("unreachable".to_owned()),
            }
        };
        let path = format!("{PREFIX}/machines/{}/state", claim.machine_id);
        let challenges = format!("{path}/challenges");
        let challenge = post(&challenges, json!({ "contract": CONTRACT })).await?;
        let challenge: Challenge = serde_json::from_slice(&challenge).unwrap();
        let subject = json!({
            "kind": "instance.replacement", "machine_id": claim.machine_id,
            "space_id": claim.space_id.as_str(), "account_id": claim.account.account_id,
            "revoked_instance_id": claim.revoked_instance_id, "instance_id": claim.instance_id,
        });
        let statement = json!({
            "relay_origin": self.origin.as_str(), "challenge": challenge, "subject": subject,
        });
        let statement = domain_bytes("machine-state-proof", &statement).unwrap();
        let key = Ed25519KeyPair::from_pkcs8(&self.key).unwrap();
        let body = post(
            &path,
            json!({
                "contract": CONTRACT, "challenge_id": challenge.challenge_id, "subject": subject,
                "signature": encode_key(key.sign(&statement).as_ref()),
            }),
        )
        .await?;
        let answer: Attestation = serde_json::from_slice(&body).map_err(|_| "malformed")?;
        // Only the clock of the relay is compared.
        let at = |date: &str| millis(date).map_err(|_| "malformed".to_owned());
        let observed = at(&answer.observed_at)?;
        let exact = answer.contract == CONTRACT
            && answer.challenge_id == challenge.challenge_id
            && answer.subject == subject
            && (at(&challenge.issued_at)?..at(&challenge.expires_at)?).contains(&observed)
            && at(&answer.result.revoked_at)? <= observed;
        exact.then_some(body).ok_or_else(|| "mismatch".to_owned())
    }
}

/// What the bench concluded for each instance, in order.
type Decisions = Rc<RefCell<Vec<(String, String)>>>;

struct DirectVerifier {
    bench: Bench,
    decisions: Decisions,
}

impl RelayVerifier for DirectVerifier {
    fn replacement(&self, claim: &ReplacementClaim, _: &[u8]) -> Result<(), HostError> {
        let bench = &self.bench;
        // The host waits for this decision, so its runtime cannot make the request.
        let attested = thread::scope(|scope| {
            let request = scope.spawn(|| {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(bench.attest(claim))
            });
            request.join().unwrap()
        });
        let decision = match &attested {
            Ok(_) => "attested",
            Err(reason) => reason,
        };
        let decision = (claim.instance_id.clone(), decision.to_owned());
        self.decisions.borrow_mut().push(decision);
        attested.map(drop).map_err(|_| HostError::ProofRefused)
    }

    fn acceptance(&self, _: &AcceptanceClaim, _: &[u8]) -> Result<(), HostError> {
        Err(HostError::ProofRefused)
    }

    fn guest_authorization(
        &self,
        _: &str,
        _: &str,
        _: &[u8],
    ) -> Result<GuestAuthorization, HostError> {
        Err(HostError::ProofRefused)
    }
}

/// Open the host again with this bench. See `restarted` for the lock.
async fn open(
    machine: &Machine,
    bench: &Bench,
    decisions: &Decisions,
) -> Host<FakeSystem, DirectVerifier> {
    let started = Instant::now();
    loop {
        let verifier = DirectVerifier {
            bench: bench.clone(),
            decisions: decisions.clone(),
        };
        match Host::open(machine.base(), machine.system(), verifier, RETENTION, 2).await {
            Err(HostError::Locked) if started.elapsed() < PROMPT => {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            opened => break opened.unwrap(),
        }
    }
}

/// New keys for the same space, confirmed by the device over HTTPS.
async fn associate(
    relay: &mut Relay,
    https: &Https,
    machine: (&str, &SigningKey),
    name: &str,
) -> String {
    let identity = (
        SigningKey::generate().unwrap().0,
        Suite::generate().unwrap(),
    );
    let server = Server::associate_on(machine, relay, https, support::B, name, identity).await;
    let binding = server.associated.binding();
    assert_eq!(binding.machine_id, machine.0);
    assert_eq!(binding.space_id, support::B);
    assert_eq!(binding.account_id, ACCOUNT);
    binding.instance_id.clone()
}

/// The clock of the relay stops at a revocation. The next offer needs it again.
fn revoke(relay: &mut Relay, instance: &str) {
    relay.send(json!({ "action": "revoke", "instance": instance }));
    assert_eq!(relay.line(), instance);
    relay.send(json!({ "action": "resume" }));
    assert_eq!(relay.line(), "resumed");
}

#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn a_replacement_depends_on_the_relay_and_never_on_the_proof_of_the_space() {
    let (mut relay, https) = Relay::start();
    let machine = Machine::new();
    let origin = &https.origin;
    let account = |account_id: &str| Account {
        relay_origin: origin.as_str().to_owned(),
        account_id: account_id.to_owned(),
    };

    // Simulated machine: the test is the UID of a guest, whose owner may invite.
    let mut host = machine.resumed(0).await;
    let owner = Peer(OWNER_UID);
    host.bind_space(owner, &account(OLIVE), "instance-olive", 0)
        .await
        .unwrap();
    host.update_guest_authorization(owner, b"active")
        .await
        .unwrap();
    let (space, uid) = (machine::space_id(support::B), effective_uid());
    machine.system().adopt(&space, uid);
    let guest = account(ACCOUNT);
    database::insert_space(&mut host.db, &space, Kind::Guest, uid, Some(&guest), 1)
        .await
        .unwrap();
    assert!(host.resume(1).await.unwrap().is_empty());
    let machine_id = host.machine_id().to_owned();
    let bench = Bench {
        origin: origin.clone(),
        certificate: https.certificate.clone(),
        key: host.files.machine_key().unwrap().unwrap(),
    };
    host.close().await.unwrap();
    let signing = SigningKey::from_pkcs8(&bench.key).unwrap();
    let identity = (machine_id.as_str(), &signing);

    let decisions = Decisions::default();
    let decided = |instance: &str, decision: &str| {
        let last = decisions.borrow_mut().pop();
        assert_eq!(last, Some((instance.to_owned(), decision.to_owned())));
        assert!(decisions.borrow().is_empty());
    };
    let (listener, path) = listen(&machine);
    let mut host = open(&machine, &bench, &decisions).await;

    let first = associate(&mut relay, &https, identity, "first").await;
    let bind = json!({"v":1, "op":"space.bind", "operationId":"operation-bind",
        "accountId":ACCOUNT, "instanceId":first});
    let bind = format!("{bind}\n");
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &bind)).await;
    assert_eq!(answer["result"]["instanceId"], first);
    let bound = host.own_space(Peer(uid)).await.unwrap();
    let before = machine.snapshot();
    let others = machine.snapshot_without(&bound);

    // The space claims everything, but the relay knows nothing of it.
    let forged = |instance: &str| {
        json!({
            "contract": CONTRACT, "challenge_id": "challenge-forged",
            "subject": {
                "kind": "instance.replacement", "machine_id": machine_id,
                "space_id": support::B, "account_id": ACCOUNT,
                "revoked_instance_id": first, "instance_id": instance,
            },
            "observed_at": "2026-01-01T00:00:01.000Z",
            "result": { "revoked_at": "2026-01-01T00:00:00.000Z" },
        })
        .to_string()
    };
    let unknown = "instance-forged";
    let request = replace_request(ACCOUNT, unknown, forged(unknown).as_bytes());
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &request)).await;
    assert_eq!(answer, refused("PROOF_REFUSED"));
    decided(unknown, "404");

    // A genuine attestation, copied before the new instance is revoked in turn.
    revoke(&mut relay, &first);
    let second = associate(&mut relay, &https, identity, "second").await;
    let claim = ReplacementClaim {
        machine_id: machine_id.clone(),
        space_id: space.clone(),
        account: guest,
        revoked_instance_id: first.clone(),
        instance_id: second.clone(),
    };
    let copy = bench.attest(&claim).await.unwrap();
    revoke(&mut relay, &second);
    let request = replace_request(ACCOUNT, &second, &copy);
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &request)).await;
    assert_eq!(answer, refused("PROOF_REFUSED"));
    decided(&second, "409");

    // The relay would attest this one, but not under another certificate.
    let third = associate(&mut relay, &https, identity, "third").await;
    let request = replace_request(ACCOUNT, &third, forged(&third).as_bytes());
    let other = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let impostor = Bench {
        certificate: Certificate::from_der(other.cert.der()).unwrap(),
        ..bench.clone()
    };
    host.close().await.unwrap();
    let mut host = open(&machine, &impostor, &decisions).await;
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &request)).await;
    assert_eq!(answer, refused("PROOF_REFUSED"));
    decided(&third, "unreachable");
    assert_same(&machine.snapshot(), &before);
    assert_eq!(host.own_space(Peer(uid)).await.unwrap(), bound);
    host.close().await.unwrap();

    // Same request, same worthless bytes: only the answer of the relay counts.
    let mut host = open(&machine, &bench, &decisions).await;
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &request)).await;
    assert_eq!(answer, replaced_by(&third));
    decided(&third, "attested");
    let replaced = host.own_space(Peer(uid)).await.unwrap();
    assert_eq!(replaced.instance_id.as_deref(), Some(third.as_str()));
    assert_eq!(replaced.revision, bound.revision + 1);
    machine.assert_live(&replaced, "open", None);

    // No way back to a revoked instance.
    let back = replace_request(ACCOUNT, &first, &copy);
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &back)).await;
    assert_eq!(answer, refused("PROOF_REFUSED"));
    decided(&first, "409");

    // Without the relay, a repeated request needs no decision. A new one fails.
    relay.stop();
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &request)).await;
    assert_eq!(answer, replaced_by(&third));
    assert!(decisions.borrow().is_empty());
    let next = replace_request(ACCOUNT, unknown, forged(unknown).as_bytes());
    let answer = serving_with(&mut host, &listener, origin, ask(&path, &next)).await;
    assert_eq!(answer, refused("PROOF_REFUSED"));
    decided(unknown, "unreachable");
    assert_eq!(host.own_space(Peer(uid)).await.unwrap(), replaced);
    assert_same(&machine.snapshot_without(&bound), &others);
}

/// Restoration in place. The host is simulated, but its decision comes from the
/// relay, as above, and the space is real.
#[tokio::test]
#[ignore = "requires Bun, openssl and frontend dependencies"]
async fn a_space_restored_in_place_resumes_only_with_the_attested_instance() {
    let (mut relay, https) = Relay::start();
    let (signing, key) = SigningKey::generate().unwrap();
    let machine_id = "machine-restored";
    let machine = (machine_id, &signing);
    let bench = Bench {
        origin: https.origin.clone(),
        certificate: https.certificate.clone(),
        key,
    };
    let other = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let impostor = Bench {
        certificate: Certificate::from_der(other.cert.der()).unwrap(),
        ..bench.clone()
    };

    let (state, store) = installed_space().await;
    let space = store.space().context().space_id().clone();
    let id = space.as_str();
    let keys = new_keys(&store).await;
    let former = Server::associate_on(machine, &mut relay, &https, id, "former", keys).await;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let store = restart_owner(store, &https.origin, &former.associated, now).await;
    let store = restored(&state, store).await;
    let former = former.associated.binding().instance_id.clone();
    revoke(&mut relay, &former);
    let keys = new_keys(&store).await;
    let new = Server::associate_on(machine, &mut relay, &https, id, "restored", keys).await;
    let instance = &new.associated.binding().instance_id;

    let public_key = signing.public_key();
    let identity = (machine_id, public_key.as_str());
    let host = FakeHost::new(&store, &https.origin, identity, Some(&former));
    let context = store.space().context().clone();
    let decide = async |bench: &Bench, former: &str, new: &str| {
        let claim = ReplacementClaim {
            machine_id: machine_id.into(),
            space_id: space.clone(),
            account: Account {
                relay_origin: https.origin.as_str().into(),
                account_id: ACCOUNT.into(),
            },
            revoked_instance_id: former.into(),
            instance_id: new.into(),
        };
        bench.attest(&claim).await.is_ok()
    };

    let refused = host
        .resume(store, &new.associated, &https, async |former, new| {
            decide(&impostor, former, new).await
        })
        .await;
    assert_eq!(refused.unwrap_err().code(), "proof_refused");
    assert_eq!(*host.instance.borrow(), Some(former));
    let store = reopen(&context).await;
    let mut connection = store.pool().acquire().await.unwrap();
    assert!(check_hold(&mut connection).await.is_err());
    drop(connection);

    // This server is the one that was restored, so no delay is needed.
    let resumed = host
        .resume(store, &new.associated, &https, async |former, new| {
            decide(&bench, former, new).await
        })
        .await;
    assert_eq!(resumed.unwrap(), Outcome::Recorded);
    assert_eq!(
        host.called(),
        "space.self space.replace space.self space.bind"
    );
    assert_eq!(host.instance.borrow().as_ref(), Some(instance));
    let store = reopen(&context).await;
    let mut connection = store.pool().acquire().await.unwrap();
    check_hold(&mut connection).await.unwrap();
    drop(connection);
    store.close().await;
    relay.stop();
}
