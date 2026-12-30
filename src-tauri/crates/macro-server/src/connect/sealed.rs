//! Sealed envelopes between a device and the instance.
//!
//! The contract requires HPKE (RFC 9180) in Auth mode. Macro does not assemble its
//! own from primitives: [`SealedSuite`] is only a boundary, that `connect::hpke`
//! implements with a library for the installed service.
use super::{
    canonical::{date, decode_base64, encode_base64, sealed_associated_data, text, timestamp},
    ensure,
    identity::Binding,
    message::Message,
    operation::{policy_of, Operation, Plane},
    rights::Device,
    Check, Code, CONTRACT,
};
use serde_json::{json, Value};

/// Only suite of the contract.
pub const SUITE: &str = "hpke-auth-x25519-hkdf-sha256-chacha20poly1305";
/// HPKE `info`, in UTF-8.
pub const INFO: &[u8] = b"macro-server-1/sealed";
/// Validity of an answer, equal to the life of an exchange in the relay.
pub const ANSWER_MS: i64 = 60_000;

/// HPKE Auth with the instance's private key. An implementation must use an
/// established library, a new encapsulation per message and [`INFO`]. Its errors
/// must not tell which step failed.
pub trait SealedSuite {
    /// Public key of the instance, as confirmed by the association.
    fn public_key(&self) -> &str;
    /// Return the encapsulated key, in base64url, and the ciphertext.
    fn seal(&self, recipient: &str, aad: &[u8], message: &[u8]) -> Check<(String, Vec<u8>)>;
    /// Authenticate `sender` and return the message.
    fn open(
        &self,
        sender: &str,
        encapsulated: &str,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Check<Vec<u8>>;
}

/// Confirmed identities, never those the relay announces.
#[derive(Debug, Clone, Copy)]
pub struct Peers<'a> {
    pub device: &'a Device,
    pub binding: &'a Binding,
    /// Key registered with the device's rights.
    pub device_key: &'a str,
    pub now: i64,
}

/// Compare an envelope with the confirmed identities. Run before opening it, so
/// that the private key is never used for an unknown sender.
pub fn check_envelope(envelope: &Message, peers: Peers<'_>) -> Check {
    check_scope(envelope, peers)?;
    let value = envelope.value();
    let instance_key = peers.binding.instance_encryption_public_key.as_str();
    let (sender, recipient) = if value["direction"] == "request" {
        (peers.device_key, instance_key)
    } else {
        (instance_key, peers.device_key)
    };
    ensure(
        value["sender_public_key"] == sender && value["recipient_public_key"] == recipient,
        "identity_mismatch",
    )?;
    ensure(peers.now < date(&value["expires_at"])?, "message_expired")
}

/// The envelope names this device and this instance.
fn check_scope(envelope: &Message, peers: Peers<'_>) -> Check {
    ensure(envelope.is_sealed(), "validation_failed")?;
    let value = envelope.value();
    let Peers {
        device, binding, ..
    } = peers;
    ensure(
        value["account_id"] == *device.account_id
            && value["session_id"] == *device.session_id
            && value["device_id"] == *device.device_id
            && value["account_id"] == *binding.account_id
            && value["instance_id"] == *binding.instance_id,
        "exchange_correlation",
    )
}

/// Compare the opened message with its envelope. The relay cannot change the
/// announced operation.
pub fn check_opened(envelope: &Message, message: &Message, peers: Peers<'_>) -> Check {
    ensure(envelope.is_sealed(), "validation_failed")?;
    let request = envelope.value()["direction"] == "request";
    ensure(
        request == message.is_request() && !message.is_sealed(),
        "exchange_type",
    )?;
    if request {
        let policy = policy_of(message.value()).ok_or(Code("validation_failed"))?;
        ensure(policy.plane == Plane::Instance, "sealed_operation")?;
    }
    let correlated = super::canonical::same(
        envelope.value(),
        message.value(),
        &["request_id", "account_id", "instance_id", "operation"],
    );
    ensure(correlated, "exchange_correlation")?;
    check_scope(envelope, peers)?;
    if message.is_response() && message.operation() == Operation::InventoryRead {
        // The inventory names its space and the device whose rights it applies.
        let result = message.result();
        ensure(
            result["space_id"] == *peers.binding.space_id
                && result["rights"]["session_id"] == *peers.device.session_id
                && result["rights"]["device_id"] == *peers.device.device_id,
            "result_scope",
        )?;
    }
    if message.is_response() && message.operation() == Operation::RunRead {
        ensure(
            message.result()["space_id"] == *peers.binding.space_id,
            "result_scope",
        )?;
    }
    check_envelope(envelope, peers)
}

/// Open a request sent by a confirmed device.
pub fn open_request(
    suite: &impl SealedSuite,
    envelope: &Message,
    peers: Peers<'_>,
) -> Check<Message> {
    check_envelope(envelope, peers)?;
    let value = envelope.value();
    ensure(value["direction"] == "request", "exchange_type")?;
    let ciphertext = decode_base64(text(&value["ciphertext"])).ok_or(Code("validation_failed"))?;
    let opened = suite
        .open(
            peers.device_key,
            text(&value["encapsulated_key"]),
            &sealed_associated_data(value)?,
            &ciphertext,
        )
        .map_err(|_| Code("integrity_failed"))?;
    let message = Message::parse(&opened)?;
    check_opened(envelope, &message, peers)?;
    Ok(message)
}

/// Seal an answer for the device that sent the request.
pub fn seal_answer(suite: &impl SealedSuite, answer: &Message, peers: Peers<'_>) -> Check<Message> {
    let message = answer.value();
    let mut value: Value = json!({
        "contract": CONTRACT,
        "type": "sealed",
        "direction": "response",
        "request_id": message["request_id"],
        "account_id": peers.device.account_id,
        "session_id": peers.device.session_id,
        "device_id": peers.device.device_id,
        "instance_id": peers.binding.instance_id,
        "operation": message["operation"],
        "expires_at": timestamp(peers.now + ANSWER_MS)?,
        "suite": SUITE,
        "sender_public_key": suite.public_key(),
        "recipient_public_key": peers.device_key,
    });
    let aad = sealed_associated_data(&value)?;
    let (encapsulated, ciphertext) = suite
        .seal(peers.device_key, &aad, &answer.to_bytes()?)
        .map_err(|_| Code("unavailable"))?;
    value["encapsulated_key"] = encapsulated.into();
    value["ciphertext"] = encode_base64(&ciphertext).into();
    let envelope = Message::new(value)?;
    check_opened(&envelope, answer, peers)?;
    Ok(envelope)
}
