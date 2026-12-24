//! One outstanding challenge for the personal owner. The host never connects
//! to the relay and never accepts a key, clock or claim supplied by the space.
use super::{AcceptanceClaim, GuestAuthorization, HostError, RelayVerifier, ReplacementClaim};
use crate::connect::{
    canonical::{decode_key, domain_bytes, encode_key},
    session::{verify, Secret},
};
use serde_json::json;
use std::{
    cell::RefCell,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct ReplacementVerifier {
    public_key: Option<String>,
    pending: RefCell<Option<(Instant, String)>>,
}

impl ReplacementVerifier {
    pub fn new(public_key: Option<String>) -> Result<Self, HostError> {
        if let Some(key) = &public_key {
            if !decode_key(key).is_some_and(|bytes| bytes.len() == 32 && encode_key(&bytes) == *key)
            {
                return Err(HostError::InvalidRequest);
            }
        }
        Ok(Self {
            public_key,
            ..Self::default()
        })
    }

    fn bytes(claim: &ReplacementClaim, nonce: &str) -> Result<Vec<u8>, HostError> {
        domain_bytes(
            "instance-replacement",
            &json!({
                "relay_origin": claim.account.relay_origin, "account_id": claim.account.account_id,
                "machine_id": claim.machine_id, "space_id": claim.space_id.as_str(),
                "revoked_instance_id": claim.revoked_instance_id, "instance_id": claim.instance_id,
                "nonce": nonce,
            }),
        )
        .map_err(|_| HostError::ProofRefused)
    }
}

impl RelayVerifier for ReplacementVerifier {
    fn supports_replacement(&self) -> bool {
        self.public_key.is_some()
    }

    fn replacement_challenge(&self) -> Result<String, HostError> {
        self.public_key.as_ref().ok_or(HostError::ProofRefused)?;
        let nonce = Secret::generate()
            .map_err(|_| HostError::ProofRefused)?
            .expose()
            .to_owned();
        self.pending.replace(Some((Instant::now(), nonce.clone())));
        Ok(nonce)
    }

    fn replacement(&self, claim: &ReplacementClaim, proof: &[u8]) -> Result<(), HostError> {
        let (start, nonce) = self.pending.take().ok_or(HostError::ProofRefused)?;
        if start.elapsed() >= Duration::from_secs(60) {
            return Err(HostError::ProofRefused);
        }
        let key = self.public_key.as_ref().ok_or(HostError::ProofRefused)?;
        verify(key, &Self::bytes(claim, &nonce)?, &encode_key(proof))
            .map_err(|_| HostError::ProofRefused)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{host::Account, identity::ServerSpaceId};
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn only_a_fresh_single_use_signature_for_the_exact_claim_works() {
        let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let host = ReplacementVerifier::new(Some(encode_key(key.public_key().as_ref()))).unwrap();
        assert!(ReplacementVerifier::default()
            .replacement_challenge()
            .is_err());
        assert!(ReplacementVerifier::new(Some("invalid".into())).is_err());
        let claim = ReplacementClaim {
            account: Account {
                account_id: "account-demo".into(),
                relay_origin: "https://relay.example".into(),
            },
            machine_id: "machine-demo".into(),
            space_id: ServerSpaceId::parse("abcdefghijklmnopqrstuvwxyz").unwrap(),
            instance_id: "instance-new".into(),
            revoked_instance_id: "instance-old".into(),
        };
        let issue = || {
            let nonce = host.replacement_challenge().unwrap();
            let bytes = format!(
                r#"{{"domain":"macro-server-1/instance-replacement","value":{{"account_id":"account-demo","instance_id":"instance-new","machine_id":"machine-demo","nonce":"{nonce}","relay_origin":"https://relay.example","revoked_instance_id":"instance-old","space_id":"abcdefghijklmnopqrstuvwxyz"}}}}"#
            );
            key.sign(bytes.as_bytes())
        };
        let proof = issue();
        host.replacement(&claim, proof.as_ref()).unwrap();
        assert!(host.replacement(&claim, proof.as_ref()).is_err());
        let mut wrong = claim.clone();
        wrong.account.relay_origin = "https://other.invalid".into();
        let proof = issue();
        assert!(host.replacement(&wrong, proof.as_ref()).is_err());
        assert!(host.replacement(&claim, proof.as_ref()).is_err());
        let stale = issue();
        host.pending.borrow_mut().as_mut().unwrap().0 -= Duration::from_secs(60);
        assert!(host.replacement(&claim, stale.as_ref()).is_err());
        let old = issue();
        let _ = issue();
        assert!(host.replacement(&claim, old.as_ref()).is_err());
    }
}
