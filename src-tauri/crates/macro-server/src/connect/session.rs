//! Possession proofs and the service session of an instance.
//!
//! This exchange is a **proposal to validate with the relay**. It is described
//! in `docs/macro-server/connect.md`.
//!
//! The relay only chooses a nonce. Each signer builds the rest of the statement
//! from its own state, so it can never be made to sign arbitrary bytes.
use super::{
    canonical::{decode_key, domain_bytes, encode_key, millis},
    ensure, Check, Code, CONTRACT,
};
use ring::{
    rand::{SecureRandom, SystemRandom},
    signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fmt;

/// Longest validity of a challenge.
pub const CHALLENGE_MS: i64 = 2 * 60_000;
/// Longest validity of a service session.
pub const SESSION_MS: i64 = 60 * 60_000;
/// A session is renewed when less than this remains.
pub const RENEW_MS: i64 = 5 * 60_000;

/// HTTPS origin from the server's own configuration, never from a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayOrigin(String);

impl RelayOrigin {
    /// Accept a lowercase `https://host[:port]` only, without a trailing slash.
    pub fn parse(value: &str) -> Check<Self> {
        let valid = value.strip_prefix("https://").is_some_and(|authority| {
            let (host, port) = match authority.split_once(':') {
                Some((host, port)) => (host, Some(port)),
                None => (authority, None),
            };
            let label = |label: &str| {
                !label.is_empty()
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
            };
            let port_valid = |port: &str| {
                port.parse::<u16>()
                    .is_ok_and(|number| number != 0 && number != 443 && number.to_string() == port)
            };
            host.len() <= 253 && host.split('.').all(label) && port.is_none_or(port_valid)
        });
        ensure(valid, "validation_failed")?;
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// 256-bit secret. It has neither `Debug` content nor serialization.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn generate() -> Check<Self> {
        let mut bytes = [0; 32];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| Code("unavailable"))?;
        Ok(Self(encode_key(&bytes)))
    }

    /// Accept 32 bytes in canonical base64url only.
    pub fn parse(value: &str) -> Check<Self> {
        ensure(is_32_bytes(value), "validation_failed")?;
        Ok(Self(value.to_owned()))
    }

    /// Text placed in a link fragment or an authorization header.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret")
    }
}

pub(super) fn is_32_bytes(value: &str) -> bool {
    decode_key(value).is_some_and(|bytes| bytes.len() == 32)
}

/// Challenge of the relay: single use, short, and without any free text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Challenge {
    pub contract: String,
    pub challenge_id: String,
    pub nonce: String,
    pub issued_at: String,
    pub expires_at: String,
}

impl Challenge {
    pub fn check(&self, now: i64) -> Check {
        ensure(self.contract == CONTRACT, "unsupported_version")?;
        ensure(
            is_opaque_id(&self.challenge_id) && is_32_bytes(&self.nonce),
            "validation_failed",
        )?;
        let expires = millis(&self.expires_at)?;
        let lifetime = expires - millis(&self.issued_at)?;
        ensure(
            lifetime > 0 && lifetime <= CHALLENGE_MS,
            "validation_failed",
        )?;
        ensure(now < expires, "clock_untrusted")
    }
}

/// `opaqueId` of the contract. It is also safe as one URL path segment.
pub(super) fn is_opaque_id(value: &str) -> bool {
    (8..=128).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// What a signature attests. Each case has its own domain, so a proof is never
/// valid for another purpose.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Statement {
    /// The machine accepts to carry this offer. Only the host process holds the
    /// machine key: this is the typed challenge behind `machine.sign`.
    MachineOffer(OfferSubject),
    ReplacementOffer(OfferSubject, String),
    /// The space holds the signing key of the same offer.
    SpaceOffer(OfferSubject),
    /// The instance opens a service session.
    Session(SessionSubject),
}

/// The digest covers every identity and public key of the offer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OfferSubject {
    pub association_id: String,
    pub offer_sha256: String,
    pub machine_id: String,
    pub space_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionSubject {
    pub account_id: String,
    pub instance_id: String,
    pub space_id: String,
    /// New at each start, so the relay can close the previous session.
    pub producer_generation: String,
}

impl Statement {
    /// Exact bytes to sign or verify.
    pub fn bytes(&self, relay: &RelayOrigin, challenge: &Challenge) -> Check<Vec<u8>> {
        let (domain, subject): (_, Value) = match self {
            Self::MachineOffer(subject) => ("machine-offer-proof", json!(subject)),
            Self::ReplacementOffer(subject, former) => (
                "machine-replacement-offer-proof",
                json!({"offer":subject,"revoked_instance_id":former}),
            ),
            Self::SpaceOffer(subject) => ("space-offer-proof", json!(subject)),
            Self::Session(subject) => ("service-session-proof", json!(subject)),
        };
        domain_bytes(
            domain,
            &json!({
                "relay_origin": relay.as_str(),
                "challenge": challenge,
                "subject": subject,
            }),
        )
    }
}

/// Ed25519 key of a machine or of an instance. It never prints itself.
pub struct SigningKey(Ed25519KeyPair);

impl SigningKey {
    /// Generate a key and return the PKCS#8 document for the vault.
    pub fn generate() -> Check<(Self, Vec<u8>)> {
        let document = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
            .map_err(|_| Code("unavailable"))?;
        let bytes = document.as_ref().to_vec();
        Ok((Self::from_pkcs8(&bytes)?, bytes))
    }

    pub fn from_pkcs8(document: &[u8]) -> Check<Self> {
        Ed25519KeyPair::from_pkcs8(document)
            .map(Self)
            .map_err(|_| Code("validation_failed"))
    }

    /// Public key in the format of the contract.
    pub fn public_key(&self) -> String {
        encode_key(self.0.public_key().as_ref())
    }

    /// Question about the revocation of this instance. `applied` also
    /// confirms its stop, once the space closed its admission.
    #[cfg(target_os = "linux")]
    pub(super) fn prove_revocation(
        &self,
        binding: &super::identity::Binding,
        applied: bool,
        relay: &RelayOrigin,
        challenge: &Challenge,
        now: i64,
    ) -> Check<Value> {
        challenge.check(now)?;
        ensure(
            self.public_key() == binding.instance_signing_public_key,
            "identity_mismatch",
        )?;
        let subject = json!({"instance_id": binding.instance_id, "account_id": binding.account_id,
            "space_id": binding.space_id, "applied": applied});
        let bytes = domain_bytes(
            "instance-revocation-proof",
            &json!({
                "relay_origin": relay.as_str(), "challenge":challenge, "subject":subject,
            }),
        )?;
        Ok(
            json!({"contract":CONTRACT, "challenge_id":challenge.challenge_id, "subject":subject,
            "signature":encode_key(self.0.sign(&bytes).as_ref())}),
        )
    }

    pub fn sign(
        &self,
        statement: &Statement,
        relay: &RelayOrigin,
        challenge: &Challenge,
        now: i64,
    ) -> Check<String> {
        challenge.check(now)?;
        let bytes = statement.bytes(relay, challenge)?;
        Ok(encode_key(self.0.sign(&bytes).as_ref()))
    }
}

/// Verify a proof, as the relay must do before it accepts one.
pub fn verify(public_key: &str, statement: &[u8], signature: &str) -> Check {
    let key = decode_key(public_key).ok_or(Code("unauthorized"))?;
    let signature = decode_key(signature).ok_or(Code("unauthorized"))?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(statement, &signature)
        .map_err(|_| Code("unauthorized"))
}

/// Answer of the relay to a session proof.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionGrant {
    contract: String,
    account_id: String,
    instance_id: String,
    producer_generation: String,
    session_token: String,
    issued_at: String,
    expires_at: String,
}

/// Service session of a single instance. It is not a device session: it carries
/// no user right and no access to Macro AI.
#[derive(Debug, Clone)]
pub struct ServiceSession {
    pub(super) extensions: super::transport::Extensions,
    token: Secret,
    deadline: i64,
}

impl ServiceSession {
    /// Admit a grant for exactly the requested subject. The delay counts from
    /// the moment the request was sent.
    pub fn admit(
        grant: &SessionGrant,
        subject: &SessionSubject,
        started: i64,
        now: i64,
    ) -> Check<Self> {
        ensure(grant.contract == CONTRACT, "unsupported_version")?;
        ensure(
            grant.account_id == subject.account_id
                && grant.instance_id == subject.instance_id
                && grant.producer_generation == subject.producer_generation,
            "identity_mismatch",
        )?;
        let lifetime = millis(&grant.expires_at)? - millis(&grant.issued_at)?;
        ensure(lifetime > 0 && lifetime <= SESSION_MS, "validation_failed")?;
        let deadline = started + lifetime;
        ensure(now >= started && now < deadline, "clock_untrusted")?;
        Ok(Self {
            extensions: Default::default(),
            token: Secret::parse(&grant.session_token)?,
            deadline,
        })
    }

    pub fn token(&self) -> &Secret {
        &self.token
    }

    pub fn needs_renewal(&self, now: i64) -> bool {
        now >= self.deadline - RENEW_MS
    }
}
