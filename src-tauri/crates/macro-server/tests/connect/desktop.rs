//! Sealed exchanges between the code Desktop ships and the installed service's.
//! The Desktop file is compiled as is, so this suite needs neither its crate nor
//! Tauri. Its own unit tests run here too.
use crate::{
    connect::{
        canonical::*, hpke::Suite, identity::Binding, message::Message, rights::Device, sealed::*,
        Check, Code,
    },
    examples::valid,
    session::now,
};
use desktop::{DeviceKey, Refused};
use serde_json::{json, Value};

#[path = "../../../../src/connect/sealed.rs"]
mod desktop;

const FAILED: Code = Code("integrity_failed");

fn text<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap()
}

/// Both ends with new keys, both recovered from their vault form.
struct Ends {
    desktop: DeviceKey,
    device_key: String,
    server: Suite,
    device: Device,
    binding: Binding,
}

impl Ends {
    fn new() -> Self {
        let desktop = DeviceKey::import(&DeviceKey::generate()).unwrap();
        let server = Suite::import(&Suite::generate().unwrap().export().unwrap()).unwrap();
        let association = valid("response-association-confirm");
        let result = &association.value()["result"]["receipt"]["result"];
        let mut binding: Binding = serde_json::from_value(result["binding"].clone()).unwrap();
        binding.instance_encryption_public_key = server.public_key().into();
        let rights = &result["rights"];
        Self {
            device_key: desktop.public(),
            desktop,
            server,
            device: Device {
                account_id: text(rights, "account_id").into(),
                session_id: text(rights, "session_id").into(),
                device_id: text(rights, "device_id").into(),
            },
            binding,
        }
    }

    fn peers(&self) -> Peers<'_> {
        Peers {
            device: &self.device,
            binding: &self.binding,
            device_key: &self.device_key,
            now: now(),
        }
    }

    /// Envelope of `serverChannel.ts`, sealed by the native code of Desktop.
    fn request(&self, message: &Message) -> Value {
        let clear = message.value();
        let mut envelope = json!({
            "contract": "macro-server-1", "type": "sealed", "direction": "request",
            "request_id": clear["request_id"], "account_id": self.device.account_id,
            "session_id": self.device.session_id, "device_id": self.device.device_id,
            "instance_id": self.binding.instance_id, "operation": clear["operation"],
            "expires_at": timestamp(now() + 60_000).unwrap(), "suite": SUITE,
            "sender_public_key": self.device_key,
            "recipient_public_key": self.server.public_key(),
        });
        let (encapsulated, ciphertext) = self
            .desktop
            .seal(
                self.server.public_key(),
                &sealed_associated_data(&envelope).unwrap(),
                &message.to_bytes().unwrap(),
            )
            .unwrap();
        envelope["encapsulated_key"] = encapsulated.into();
        envelope["ciphertext"] = encode_base64(&ciphertext).into();
        envelope
    }

    fn server_opens(&self, envelope: &Value) -> Check<Message> {
        open_request(&self.server, &wire(envelope), self.peers())
    }

    fn desktop_opens(&self, envelope: &Value) -> Result<Vec<u8>, Refused> {
        self.desktop.open(
            self.server.public_key(),
            text(envelope, "encapsulated_key"),
            &sealed_associated_data(envelope).unwrap(),
            &decode_base64(text(envelope, "ciphertext")).unwrap(),
        )
    }
}

/// Validated again from its bytes, as after the relay.
fn wire(envelope: &Value) -> Message {
    Message::parse(envelope.to_string().as_bytes()).unwrap()
}

fn altered(envelope: &Value) -> Value {
    let mut ciphertext = decode_base64(text(envelope, "ciphertext")).unwrap();
    ciphertext[0] ^= 1;
    let mut envelope = envelope.clone();
    envelope["ciphertext"] = encode_base64(&ciphertext).into();
    envelope
}

fn expiring_later(envelope: &Value) -> Value {
    let mut envelope = envelope.clone();
    envelope["expires_at"] = timestamp(now() + 50_000).unwrap().into();
    envelope
}

#[test]
fn a_request_from_desktop_and_the_answer_of_the_server_cross() {
    let ends = Ends::new();
    for name in [
        "capabilities-personal",
        "publication-confirm",
        "rights-grant",
    ] {
        let request = valid(&format!("request-{name}"));
        let opened = ends.server_opens(&ends.request(&request)).unwrap();
        assert_eq!(opened.value(), request.value(), "{name}");

        let answer = valid(&format!("response-{name}"));
        opened.validate_exchange(&answer).unwrap();
        let sealed = seal_answer(&ends.server, &answer, ends.peers()).unwrap();
        let received = wire(sealed.value());
        let clear = ends.desktop_opens(received.value()).unwrap();
        assert_eq!(clear, answer.to_bytes().unwrap(), "{name}");
    }
}

#[test]
fn both_ends_refuse_an_altered_envelope() {
    let ends = Ends::new();
    let request = ends.request(&valid("request-publication-confirm"));
    let answer = valid("response-publication-confirm");
    let answer = seal_answer(&ends.server, &answer, ends.peers()).unwrap();
    for change in [altered, expiring_later] {
        assert_eq!(ends.server_opens(&change(&request)).err(), Some(FAILED));
        assert_eq!(ends.desktop_opens(&change(answer.value())), Err(Refused));
    }
    ends.server_opens(&request).unwrap();
    ends.desktop_opens(answer.value()).unwrap();
}

/// The relay knows every public key, but holds no private key of either end.
#[test]
fn both_ends_refuse_another_sender_or_recipient() {
    let (ends, other) = (Ends::new(), Ends::new());
    let (aad, message) = (b"header", b"private");
    let to_server = |from: &Ends| {
        let sealed = from.desktop.seal(ends.server.public_key(), aad, message);
        sealed.unwrap()
    };
    let to_desktop = |from: &Ends| from.server.seal(&ends.device_key, aad, message).unwrap();

    let (key, body) = to_server(&ends);
    let open =
        |server: &Suite, key: &str, body: &[u8]| server.open(&ends.device_key, key, aad, body);
    assert_eq!(open(&ends.server, &key, &body).unwrap(), message);
    assert_eq!(open(&other.server, &key, &body), Err(FAILED));
    let (key, body) = to_server(&other);
    assert_eq!(open(&ends.server, &key, &body), Err(FAILED));

    let (key, body) = to_desktop(&ends);
    let open = |desktop: &DeviceKey, key: &str, body: &[u8]| {
        desktop.open(ends.server.public_key(), key, aad, body)
    };
    assert_eq!(open(&ends.desktop, &key, &body).unwrap(), message);
    assert_eq!(open(&other.desktop, &key, &body), Err(Refused));
    let (key, body) = to_desktop(&other);
    assert_eq!(open(&ends.desktop, &key, &body), Err(Refused));
}
