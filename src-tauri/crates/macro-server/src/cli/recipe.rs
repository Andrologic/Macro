//! System recipe of `space`, for a disposable virtual machine only. See
//! `dev/macro-server/system-test/service.sh`.
//!
//! The installed command has no qualified composition. This one uses the HPKE
//! binding of the tests and trusts the certificate of one local relay. **It only
//! exists in the test binary**, so the package cannot contain it. The rest is the
//! installed code, compiled without the test doubles of the library: arguments,
//! policy of `root`, credential of systemd, host socket, service and exit codes.
use super::*;
use macro_server::connect::{
    association::PendingOffer,
    canonical::{decode_base64, encode_base64, sealed_associated_data, timestamp},
    host_client::{ActiveOwner, Owner},
    identity::Binding,
    keys,
    message::Message,
    operation::Capability,
    personal::HostSettings,
    producer::Clock,
    rights::Device,
    sealed::{check_envelope, check_opened, Peers, SealedSuite, SUITE},
    session::{RelayOrigin, Secret},
    transport::{Credential, Method, RelayReply, RelayRequest, RelayTransport, TransportError},
    Check, Code, CONTRACT,
};
use macro_server::store::SpaceStore;
use reqwest::{redirect, Certificate, Client};
use serde_json::{json, Value};
use std::{fs, io::BufRead, sync::Arc, time::Duration};

#[path = "../connect/https/tests/hpke.rs"]
mod hpke;
mod providers;

/// Only set by the units of the recipe.
const SPACE: &str = "MACRO_SERVER_RECIPE_SPACE";
/// Certificate of the relay of the virtual machine.
const CERTIFICATE: &str = "/opt/macro-recipe/relay.pem";
/// Owner's device and binding, that the relay returned after the association.
const CONFIRMED: &str = "/opt/macro-recipe/confirmed.json";
const LABEL: &str = "Synthetic server";

/// Identifier and root of the installed space, or `None` outside the recipe.
fn installed() -> Option<(OsString, PathBuf)> {
    let id = std::env::var_os(SPACE)?;
    let root = PathBuf::from("/var/lib/macro-server/spaces").join(&id);
    Some((id, root))
}

/// Open the installed space as its service does, with the credential of systemd,
/// then run `steps`. The unit must be stopped.
fn with_space(steps: impl AsyncFnOnce(SpaceStore)) {
    let Some((id, root)) = installed() else {
        return;
    };
    let space = open_context(&id, root).unwrap().lock().unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let credentials = std::env::var_os("CREDENTIALS_DIRECTORY").unwrap();
        let key = SpaceKey::from_credentials(credentials.as_ref()).unwrap();
        steps(resume_and_open(space, key).await.unwrap()).await;
    });
}

/// Start of a line that the recipe reads. The test harness prints the others.
fn say(line: impl fmt::Display) {
    println!("\n@{line}");
}

/// HTTPS to the local relay. The installed transport only trusts public
/// authorities. It is tested with the same relay in `connect::https`.
struct LocalRelay {
    origin: RelayOrigin,
    client: Client,
}

impl LocalRelay {
    fn new(origin: &RelayOrigin) -> Self {
        let certificate = Certificate::from_pem(&fs::read(CERTIFICATE).unwrap()).unwrap();
        let client = Client::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(certificate)
            .https_only(true)
            .no_proxy()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(35))
            .build()
            .unwrap();
        Self {
            origin: origin.clone(),
            client,
        }
    }
}

impl RelayTransport for LocalRelay {
    async fn send(&self, request: RelayRequest<'_>) -> Result<RelayReply, TransportError> {
        assert_eq!(request.origin, &self.origin);
        let path = request.route.path().map_err(|_| TransportError::Offline)?;
        let url = format!("{}{path}", self.origin.as_str());
        let mut builder = match request.route.method() {
            Method::Get => self.client.get(url),
            Method::Post => self
                .client
                .post(url)
                .header("content-type", "application/json")
                .body(request.body.to_vec()),
        };
        if let Some(session) = request.session {
            builder = builder.bearer_auth(match session {
                Credential::Offer(token) => token.expose(),
                Credential::Instance(session) => session.token().expose(),
            });
        }
        let reply = builder.send().await.map_err(|error| {
            if error.is_connect() {
                TransportError::Offline
            } else {
                TransportError::Interrupted
            }
        })?;
        let status = reply.status().as_u16();
        let body = reply.bytes().await;
        let body = body.map_err(|_| TransportError::Interrupted)?.to_vec();
        Ok(RelayReply { status, body })
    }
}

/// `discover` keeps its default: the real host answers on its own socket.
struct Recipe;

impl Composition for Recipe {
    type Relay = LocalRelay;
    type Suite = hpke::Suite;

    fn settings(&self, owner: ActiveOwner) -> HostSettings {
        // Nothing that would need a model, a tool or a confinement.
        HostSettings {
            owner,
            server_label: LABEL.into(),
            enabled: [
                Capability::Rights,
                Capability::Receipts,
                Capability::Inventory,
            ]
            .into(),
            qualified: [].into(),
        }
    }
    fn relay(&self, origin: &RelayOrigin) -> Check<LocalRelay> {
        Ok(LocalRelay::new(origin))
    }
    fn import(&self, private: &[u8; 32]) -> Check<hpke::Suite> {
        hpke::Suite::import(private)
    }
}

/// Main process of the unit `macro-server@`.
#[test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
fn unit() {
    let Some((id, root)) = installed() else {
        return;
    };
    let args = [
        "space".into(),
        "--space-id".into(),
        id,
        "--root".into(),
        root.into(),
    ];
    std::process::exit(status(args.into_iter(), Some(Recipe)).into());
}

/// Associate the space, which the service does not do. Runs under the account of
/// the space, with its credential, while the unit is stopped.
#[test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
fn associate() {
    with_space(async |store| {
        let space_id = store.space().context().space_id().clone();
        let owner = Owner::discover(&space_id).await.unwrap();
        let relay = LocalRelay::new(owner.origin());
        let suite = hpke::Suite::generate().unwrap();
        let signing = keys::initialize(&store, &suite.export().unwrap())
            .await
            .unwrap();
        let now = SystemClock.now();
        let offer = json!({
            "association_id": "association-recipe",
            "machine": { "machine_id": owner.machine_id(), "label": LABEL,
                "signing_public_key": owner.public_key(),
                "platform": "ubuntu-24.04", "architecture": std::env::consts::ARCH },
            "space": { "space_id": space_id.as_str(), "usage": "personal",
                "signing_public_key": signing.public_key(),
                "encryption_public_key": suite.public_key() },
            "issued_at": timestamp(now).unwrap(),
            "expires_at": timestamp(now + 600_000).unwrap(),
        });
        let mut offer = PendingOffer::new(offer, Secret::generate().unwrap()).unwrap();
        // The host signs the part of the machine.
        let session = owner
            .register(&relay, &SystemClock, &offer, &signing)
            .await
            .unwrap();
        say(offer.fragment());
        let associated = loop {
            let answer = session.poll(&relay, &mut offer, &SystemClock).await;
            if let Some(associated) = answer.unwrap() {
                break associated;
            }
        };
        match owner.bind(store, &associated, &SystemClock).await {
            Ok(_) => say("bound"),
            Err(error) => say(error.code()),
        }
    });
}

/// Configure two providers and an MCP server, which no command does yet. Runs as
/// `associate`, with the device that confirmed the association.
#[test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
fn configure() {
    with_space(async |store| {
        let (store, origin, confirmed) = associated(store).await;
        providers::configure(store.clone(), &origin, &confirmed, SystemClock).await;
        store.pool().close().await;
        say("configured");
    });
}

/// Find again what `configure` stored, after any number of restarts.
#[test]
#[ignore = "started by systemd in the virtual machine of the recipe"]
fn restored() {
    with_space(async |store| {
        let (store, origin, confirmed) = associated(store).await;
        providers::restored(store.clone(), &origin, &confirmed, SystemClock).await;
        store.pool().close().await;
        say("restored");
    });
}

/// The host gives the origin of the associated space, as to its service.
async fn associated(store: SpaceStore) -> (Arc<SpaceStore>, RelayOrigin, providers::Confirmed) {
    let space_id = store.space().context().space_id();
    let owner = ActiveOwner::discover(space_id).await.unwrap();
    let confirmed = serde_json::from_slice(&fs::read(CONFIRMED).unwrap()).unwrap();
    (Arc::new(store), owner.origin().clone(), confirmed)
}

/// Encryption of the owner's device, for the process of the relay. Each line gives
/// a request to seal, or an answer to open.
#[test]
#[ignore = "started by the relay of the recipe"]
fn device() {
    let suite = hpke::Suite::generate().unwrap();
    say(suite.public_key());
    for line in std::io::stdin().lock().lines() {
        let line: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let binding: Binding = serde_json::from_value(line["binding"].clone()).unwrap();
        let device: Device = serde_json::from_value(line["device"].clone()).unwrap();
        let answer = if line["seal"].is_null() {
            open(&suite, &binding, &device, &line["open"])
        } else {
            seal(&suite, &binding, &device, &line["seal"])
        };
        say(answer.unwrap());
    }
}

fn seal(suite: &hpke::Suite, binding: &Binding, device: &Device, request: &Value) -> Check<Value> {
    let request = Message::new(request.clone())?;
    let recipient = &binding.instance_encryption_public_key;
    let mut envelope = json!({
        "contract": CONTRACT, "type": "sealed", "direction": "request",
        "request_id": request.value()["request_id"], "account_id": device.account_id,
        "session_id": device.session_id, "device_id": device.device_id,
        "instance_id": binding.instance_id, "operation": request.value()["operation"],
        "expires_at": timestamp(SystemClock.now() + 60_000)?, "suite": SUITE,
        "sender_public_key": suite.public_key(), "recipient_public_key": recipient,
    });
    let associated = sealed_associated_data(&envelope)?;
    let (key, sealed) = suite.seal(recipient, &associated, &request.to_bytes()?)?;
    envelope["encapsulated_key"] = key.into();
    envelope["ciphertext"] = encode_base64(&sealed).into();
    Ok(envelope)
}

fn open(suite: &hpke::Suite, binding: &Binding, device: &Device, answer: &Value) -> Check<Value> {
    let envelope = Message::new(answer.clone())?;
    let peers = Peers {
        device,
        binding,
        device_key: suite.public_key(),
        now: SystemClock.now(),
    };
    check_envelope(&envelope, peers)?;
    let field = |name: &str| answer[name].as_str().ok_or(Code("validation_failed"));
    let clear = suite.open(
        &binding.instance_encryption_public_key,
        field("encapsulated_key")?,
        &sealed_associated_data(answer)?,
        &decode_base64(field("ciphertext")?).ok_or(Code("validation_failed"))?,
    )?;
    let message = Message::parse(&clear)?;
    check_opened(&envelope, &message, peers)?;
    Ok(message.value().clone())
}
