//! Pending association offer of a space, before any instance exists.
//!
//! The offer lives in memory only. A restart drops it, and the installation
//! creates a new one.
use super::{
    canonical::{association_transcript, date, offer_digest, text, typed},
    ensure,
    identity::{check_offer, validate_association, Binding},
    message::Message,
    operation::Operation,
    receipt::Receipt,
    rights::Rights,
    session::{OfferSubject, Secret},
    Check, Code,
};
use ring::hmac;
use serde_json::Value;

/// Wrong proofs accepted before the offer is closed.
pub const ATTEMPTS: u8 = 10;

/// First state of an associated space, to store in a single commit.
///
/// Only [`PendingOffer::complete`] creates it, so the proof of the link and the
/// instance were both checked against the offer of this space.
#[derive(Debug, Clone, PartialEq)]
pub struct Associated {
    pub(super) binding: Binding,
    pub(super) rights: Rights,
    pub(super) device_key: String,
    pub(super) receipt: Receipt,
}

impl Associated {
    pub fn binding(&self) -> &Binding {
        &self.binding
    }

    /// Rights of the first device.
    pub fn rights(&self) -> &Rights {
        &self.rights
    }

    /// Receipt of `association.confirm`, as Connect recorded it.
    pub fn receipt(&self) -> &Receipt {
        &self.receipt
    }
}

pub struct PendingOffer {
    offer: Value,
    digest: String,
    secret: Secret,
    failures: u8,
    confirmed: Option<Message>,
}

impl PendingOffer {
    /// Keep an offer and the secret of its link. The space must have built the
    /// offer from its own keys.
    pub fn new(offer: Value, secret: Secret) -> Check<Self> {
        let digest = offer_digest(&offer)?;
        check_offer(&offer, &Value::from(digest.as_str()))?;
        Ok(Self {
            offer,
            digest,
            secret,
            failures: 0,
            confirmed: None,
        })
    }

    /// Only this public payload may accompany the two signatures.
    pub(super) fn public_offer(&self) -> &Value {
        &self.offer
    }

    /// Link fragment. It never reaches the relay, a log or a message.
    pub fn fragment(&self) -> String {
        format!(
            "association_id={}&offer_sha256={}&secret={}",
            text(&self.offer["association_id"]),
            self.digest,
            self.secret.expose()
        )
    }

    /// Subject that the machine and the space sign to register the offer.
    pub fn subject(&self) -> OfferSubject {
        let field = |value: &Value| text(value).to_owned();
        OfferSubject {
            association_id: field(&self.offer["association_id"]),
            offer_sha256: self.digest.clone(),
            machine_id: field(&self.offer["machine"]["machine_id"]),
            space_id: field(&self.offer["space"]["space_id"]),
        }
    }

    /// Verify the proof of a confirmation. Connect creates the instance only
    /// after this succeeds. The first valid confirmation takes the offer, and
    /// only the same one is accepted again. [`Self::complete`] then expects the
    /// answer to its latest `request_id`.
    pub fn confirm(&mut self, request: &Message, now: i64) -> Check {
        ensure(
            request.is_request() && request.operation() == Operation::AssociationConfirm,
            "validation_failed",
        )?;
        if let Some(confirmed) = &self.confirmed {
            let same = confirmed.account_id() == request.account_id()
                && confirmed.body() == request.body();
            ensure(same, "association_used")?;
            self.confirmed = Some(request.clone());
            return Ok(());
        }
        ensure(
            self.failures < ATTEMPTS
                && now >= date(&self.offer["issued_at"])?
                && now < date(&self.offer["expires_at"])?,
            "association_expired",
        )?;
        let body = request.body();
        let proof = decode_hex(text(&body["confirmation_hmac"])).unwrap_or_default();
        let transcript = association_transcript(request.value())?;
        let valid = body["association_id"] == self.offer["association_id"]
            && body["offer_sha256"] == *self.digest
            && verify_hmac(self.secret.expose().as_bytes(), &transcript, &proof);
        if !valid {
            self.failures += 1;
            return Err(Code("integrity_failed"));
        }
        let device_key = &body["device_encryption_public_key"];
        let (machine, space) = (&self.offer["machine"], &self.offer["space"]);
        let reused = [
            &machine["signing_public_key"],
            &space["signing_public_key"],
            &space["encryption_public_key"],
        ]
        .contains(&device_key);
        ensure(!reused, "key_reused")?;
        self.confirmed = Some(request.clone());
        Ok(())
    }

    /// Compare the instance created by Connect with this offer. `response` must
    /// answer the latest accepted confirmation.
    pub fn complete(&self, response: &Message, now: i64) -> Check<Associated> {
        let request = self.confirmed.as_ref().ok_or(Code("validation_failed"))?;
        request.validate_exchange(response)?;
        ensure(response.is_response(), "validation_failed")?;
        let receipt = &response.result()["receipt"];
        let result = &receipt["result"];
        ensure(!result.is_null(), "unavailable")?;
        let binding: Binding = typed(&result["binding"])?;
        validate_association(&self.offer, request, &binding, now, Some(response))?;
        Ok(Associated {
            binding,
            rights: typed(&result["rights"])?,
            device_key: text(&request.body()["device_encryption_public_key"]).to_owned(),
            receipt: typed(receipt)?,
        })
    }
}

/// Constant-time HMAC-SHA256 check. For an association, the key is the text of
/// the secret exactly as it appears in the link.
pub fn verify_hmac(key: &[u8], transcript: &[u8], proof: &[u8]) -> bool {
    hmac::verify(&hmac::Key::new(hmac::HMAC_SHA256, key), transcript, proof).is_ok()
}

pub fn decode_hex(value: &str) -> Option<Vec<u8>> {
    let digits: Option<Vec<u32>> = value.chars().map(|digit| digit.to_digit(16)).collect();
    let digits = digits.filter(|digits| digits.len() % 2 == 0)?;
    let byte = |pair: &[u32]| u8::try_from(pair[0] * 16 + pair[1]).ok();
    digits.chunks_exact(2).map(byte).collect()
}
