//! System recipe of `space`, for a disposable virtual machine only. See
//! `dev/macro-server/system-test/service.sh`.
//!
//! The installed program runs both association and service. Only the device
//! and checks of synthetic connections use this test executable.
use super::*;
use macro_server::connect::{
    canonical::{decode_base64, encode_base64, sealed_associated_data, timestamp},
    host_client::ActiveOwner,
    hpke,
    identity::Binding,
    message::Message,
    producer::Clock,
    rights::Device,
    sealed::{check_envelope, check_opened, Peers, SealedSuite, SUITE},
    session::RelayOrigin,
    Check, Code, CONTRACT,
};
use macro_server::store::SpaceStore;
use serde_json::{json, Value};
use std::{fs, io::BufRead, sync::Arc};

mod providers;

/// Only set by the units of the recipe.
const SPACE: &str = "MACRO_SERVER_RECIPE_SPACE";
/// Owner's device and binding, that the relay returned after the association.
const CONFIRMED: &str = "/opt/macro-recipe/confirmed.json";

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

/// Seed the synthetic connections with the service stopped.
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
