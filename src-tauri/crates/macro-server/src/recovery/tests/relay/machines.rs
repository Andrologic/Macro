//! Steps of `dev/macro-server/system-test/transfer.sh` that no command of the
//! package offers, because Macro Connect has not agreed on these proofs. They run
//! in two disposable virtual machines, under the account of the installed space
//! and with the key that systemd unseals. The host, its socket and its policy are
//! those of the package. Outside that recipe, they do nothing.
use super::*;
use crate::connect::{
    host_client::{reassociation, Owner},
    hpke,
    service::SystemClock,
};

/// Only set by the units of the recipe.
const SPACE: &str = "MACRO_SERVER_TRANSFER_SPACE";

fn installed() -> Option<SpaceContext> {
    let id = ServerSpaceId::parse(&std::env::var(SPACE).ok()?).unwrap();
    let root = Path::new("/var/lib/macro-server/spaces").join(id.as_str());
    Some(SpaceContext::open(id, root, effective_uid()).unwrap())
}

/// Open the space as its service does. It must be stopped.
async fn unlock(context: &SpaceContext) -> SpaceStore {
    let credentials = std::env::var_os("CREDENTIALS_DIRECTORY").unwrap();
    let key = SpaceKey::from_credentials(credentials.as_ref()).unwrap();
    resume_and_open(context.clone().lock().unwrap(), key)
        .await
        .unwrap()
}

/// The same relay and the same private authority as the installed service.
fn relay(origin: &RelayOrigin) -> Https {
    let pem = fs::read("/etc/macro-server/relay-ca.pem").unwrap();
    Https::trusting(origin.clone(), Certificate::from_pem(&pem).unwrap())
}

/// Start of a line that the recipe reads. The test harness prints the others.
fn say(line: &str) {
    println!("\n@{line}");
}

/// The former server closes its space, checks it, then confirms its stop. It does
/// neither unless the relay says that its instance is revoked.
#[tokio::test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
async fn source_withdraws() {
    let Some(context) = installed() else { return };
    let store = unlock(&context).await;
    let (origin, instance): (String, String) =
        sqlx::query_as("SELECT relay_origin, instance_id FROM server_space")
            .fetch_one(store.pool())
            .await
            .unwrap();
    let origin = RelayOrigin::parse(&origin).unwrap();
    let https = relay(&origin);
    let (_, binding) = SpaceInstanceStore::resume(&store, &origin, &instance)
        .await
        .unwrap();
    let keys = keys::load(&store, Some(&binding), hpke::Suite::import).await;
    let (key, _) = keys.unwrap();
    let state = https.revocation(&key, &binding, false).await.unwrap();
    if state["state"] != "revoked" {
        store.close().await;
        return say("not revoked");
    }
    withdraw(&store).await.unwrap();
    store.close().await;
    let store = unlock(&context).await;
    let admission = admission(&store).await;
    store.close().await;
    assert_eq!(admission, "SPACE_ADMISSION_CLOSED");
    https.acknowledge(&key, &binding).await;
    say("withdrawn");
}

/// The restored space obtains its new instance, then tries to return to work each
/// time that the recipe asks. The association only lives in this process.
#[tokio::test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
async fn target_resumes() {
    let Some(context) = installed() else { return };
    let mut store = unlock(&context).await;
    let owner = Owner::discover(context.space_id()).await.unwrap();
    let https = relay(owner.origin());
    let suite = hpke::Suite::generate().unwrap();
    let signing = keys::initialize(&store, &suite.export().unwrap())
        .await
        .unwrap();
    let now = SystemClock.now();
    let offer = json!({
        "association_id": format!("association-{}", Secret::generate().unwrap().expose()),
        "machine": {
            "machine_id": owner.machine_id(), "label": "Restored server",
            "signing_public_key": owner.public_key(),
            "platform": "ubuntu-24.04", "architecture": std::env::consts::ARCH,
        },
        "space": {
            "space_id": context.space_id().as_str(), "usage": "personal",
            "signing_public_key": signing.public_key(),
            "encryption_public_key": suite.public_key(),
        },
        "issued_at": timestamp(now).unwrap(),
        "expires_at": timestamp(now + 600_000).unwrap(),
    });
    let mut offer = PendingOffer::new(offer, Secret::generate().unwrap()).unwrap();
    // The host of the package signs for the machine.
    let session = owner.register(&https, &SystemClock, &offer, &signing).await;
    let session = session.unwrap();
    say(&offer.fragment());
    let associated = loop {
        match session.poll(&https, &mut offer, &SystemClock).await {
            Ok(Some(associated)) => break associated,
            Ok(None) => {}
            // As the installed command: the clock of the relay is slightly ahead.
            Err(Code("association_expired")) if SystemClock.now() < now + 60_000 => {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(code) => panic!("{code}"),
        }
    };
    say("confirmed");
    for line in std::io::stdin().lines() {
        assert_eq!(line.unwrap(), "resume");
        let import = hpke::Suite::import;
        match reassociation::resume(store, &associated, &https, &SystemClock, import).await {
            Ok(outcome) => return say(&format!("{outcome:?}")),
            Err(error) => {
                store = unlock(&context).await;
                assert_eq!(admission(&store).await, "SPACE_ADMISSION_CLOSED");
                say(error.code());
            }
        }
    }
}
