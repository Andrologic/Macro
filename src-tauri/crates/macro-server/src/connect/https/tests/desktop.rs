//! Personal space for the local Desktop recipe. Only the machine owner and its
//! installation policy are fixtures. The parent supplies its loopback CA and
//! reads the offer and report archives through private pipes.
use super::*;
use crate::connect::{
    association::PendingOffer,
    association_store::tests::{installed_space, restart_owner},
    canonical::{encode_base64, timestamp},
    host_client::ActiveOwner,
    keys,
    personal::PersonalSpace,
    producer::{register_offer, Clock},
    sealed::SealedSuite,
    service::{qualified, Composition, SystemClock},
    session::{SigningKey, Statement},
};
use crate::policy::PolicyGate;
use tokio::sync::watch;

#[tokio::test]
#[ignore = "started by dev/macro-server/relay/desktop-native.sh --connect"]
async fn personal_space() {
    crate::connect::initialize_test_file_helper();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    let (url, pem, explicit): (String, String, Option<String>) =
        serde_json::from_str(&line).unwrap();
    let archive = if explicit.is_some() {
        report::order_count
    } else {
        report::archive_for
    };
    let model = explicit.as_deref().unwrap_or("synthetic-model");
    let port: u16 = url
        .strip_prefix("https://127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(port, 0);
    let origin = RelayOrigin::parse(&url).unwrap();
    let builder = Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(reqwest::Certificate::from_pem(pem.as_bytes()).unwrap());
    let client = HttpsRelay::build(origin.clone(), builder).unwrap();
    let (machine, _) = SigningKey::generate().unwrap();
    let server = Suite::generate().unwrap();
    let (_spaces, store) = installed_space().await;
    let space = keys::initialize(&store, &server.export().unwrap())
        .await
        .unwrap();
    let now = SystemClock.now();
    let mut offer = PendingOffer::new(json!({
        "association_id": "association-local",
        "machine": {"machine_id": "machine-local", "label": "Synthetic server",
            "signing_public_key": machine.public_key(), "platform": "ubuntu-24.04", "architecture": "aarch64"},
        "space": {"space_id": crate::support::A, "usage": "personal",
            "signing_public_key": space.public_key(), "encryption_public_key": server.public_key()},
        "issued_at": timestamp(now).unwrap(), "expires_at": timestamp(now + 600_000).unwrap()
    }), Secret::generate().unwrap()).unwrap();
    let channel = register_offer(
        &client,
        &origin,
        &SystemClock,
        &offer,
        &space,
        async |subject, challenge| {
            machine.sign(
                &Statement::MachineOffer(subject.clone()),
                &origin,
                challenge,
                SystemClock.now(),
            )
        },
    )
    .await
    .unwrap();
    println!(
        "\n@{}",
        json!({
            "fragment": offer.fragment(),
            "default": encode_base64(&archive(json!({}))),
            "explicit": encode_base64(&archive(json!({"name":format!("second/{model}")}))),
        })
    );
    let associated = channel
        .poll(&client, &mut offer, &SystemClock)
        .await
        .unwrap()
        .unwrap();
    let binding = associated.binding();
    let store = Arc::new(restart_owner(store, &origin, &associated, SystemClock.now()).await);
    let policy = PolicyGate::for_local_owner(&store, &origin, &binding.account_id);
    let owner = ActiveOwner {
        origin,
        space_id: store.space().context().space_id().clone(),
        instance_id: binding.instance_id.clone(),
        machine_id: binding.machine_id.clone(),
        public_key: binding.machine_signing_public_key.clone(),
    };
    let mut settings = qualified().unwrap().settings(owner);
    settings.server_label = "Synthetic server".into();
    let (running, _) =
        PersonalSpace::reopen_under(policy, store, settings, client, SystemClock, Suite::import)
            .await
            .unwrap();
    let (stop, receiver) = watch::channel(false);
    std::thread::spawn(move || {
        std::io::stdin().read_line(&mut line).unwrap();
        let _ = stop.send(true);
    });
    running
        .run(
            receiver,
            |step| {
                step.unwrap();
            },
            |_| {},
        )
        .await
        .unwrap();
}
