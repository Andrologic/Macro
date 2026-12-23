//! Only the hosting process can sign the machine's part of an offer.
use super::{
    is_opaque_id, Authority, Host, HostError, HostedSpace, Peer, RelayVerifier, State, System,
};
use crate::connect::session::{Challenge, OfferSubject, RelayOrigin, SigningKey, Statement};
use zeroize::Zeroizing;

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// Public identity advertised in the owner's association offer.
    pub async fn machine_public_key(&mut self) -> Result<String, HostError> {
        Ok(
            sqlx::query_scalar("SELECT public_key FROM host_machine WHERE singleton = 1")
                .fetch_one(&mut self.db)
                .await?,
        )
    }

    /// The caller supplies the configured origin and kernel peer, never values
    /// taken from the request. Only an unbound owner may create the first offer.
    pub async fn sign_offer(
        &mut self,
        peer: Peer,
        configured_origin: &RelayOrigin,
        subject: &OfferSubject,
        challenge: &Challenge,
        now: i64,
    ) -> Result<String, HostError> {
        let Authority::Owner(HostedSpace {
            state: State::Associating,
            space_id,
            ..
        }) = self.authority(peer).await?
        else {
            return Err(HostError::Forbidden);
        };
        if subject.machine_id != self.machine_id || subject.space_id != space_id.as_str() {
            return Err(HostError::IdentityMismatch);
        }
        if !is_opaque_id(&subject.association_id)
            || subject.offer_sha256.len() != 64
            || !subject
                .offer_sha256
                .bytes()
                .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
            || challenge.check(now).is_err()
        {
            return Err(HostError::InvalidRequest);
        }
        let bytes = Zeroizing::new(self.files.machine_key()?.ok_or(HostError::ResourceLost)?);
        let key = SigningKey::from_pkcs8(&bytes).map_err(|_| HostError::InvalidState)?;
        if key.public_key() != self.machine_public_key().await? {
            return Err(HostError::InvalidState);
        }
        key.sign(
            &Statement::MachineOffer(subject.clone()),
            configured_origin,
            challenge,
            now,
        )
        .map_err(|_| HostError::InvalidRequest)
    }
}
