//! System recipe of `space`, for a disposable virtual machine only. See
//! `dev/macro-server/system-test/service.sh`.
//!
//! The installed program runs both association and service. Only the device
//! and checks of synthetic connections use this test executable.
use super::*;
use macro_server::connect::{
    canonical::{decode_base64, encode_base64},
    host_client::ActiveOwner,
    session::RelayOrigin,
};
#[path = "../../../../src/connect/sealed.rs"]
mod desktop;
#[allow(dead_code, reason = "shared by several test targets")]
#[path = "../../tests/support/report.rs"]
mod report;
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

/// Check the credentials configured over the sealed channel after a restart.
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
/// a request to seal, an answer to open, or the model of a report to archive.
#[test]
#[ignore = "started by the relay of the recipe"]
fn device() {
    let key = desktop::DeviceKey::import(&desktop::DeviceKey::generate()).unwrap();
    say(key.public());
    for line in std::io::stdin().lock().lines() {
        let line: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if let Some(model) = line.get("report") {
            let archive = report::archive_with(model.clone(), |project| {
                if let Some(command) = line.get("command").and_then(Value::as_str) {
                    // A nonzero exit is a normal outcome. Only success reaches the model.
                    project["flow"]["entry"] = json!("probe");
                    project["flow"]["steps"]["probe"] = json!({
                        "type": "call", "command": command,
                        "next": { "passed": "summarize", "failed": [] }
                    });
                }
            });
            say(json!({"archive": encode_base64(&archive)}));
            continue;
        }
        let field = |name: &str| line[name].as_str().unwrap();
        let aad = field("associatedData").as_bytes();
        if line.get("message").is_some() {
            let (encapsulated, ciphertext) = key
                .seal(
                    field("recipientPublicKey"),
                    aad,
                    field("message").as_bytes(),
                )
                .unwrap();
            say(json!({"encapsulatedKey": encapsulated, "ciphertext": encode_base64(&ciphertext)}));
        } else {
            let clear = key
                .open(
                    field("senderPublicKey"),
                    field("encapsulatedKey"),
                    aad,
                    &decode_base64(field("ciphertext")).unwrap(),
                )
                .unwrap();
            say(json!({"message": String::from_utf8(clear).unwrap()}));
        }
    }
}
