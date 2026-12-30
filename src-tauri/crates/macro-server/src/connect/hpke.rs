//! HPKE of the installed service: [`SealedSuite`] over the `hpke` crate, which
//! implements RFC 9180. Nothing here combines primitives.
//!
//! The crate follows the vectors of the RFC, but **no formal audit of it is
//! published**. `docs/macro-server/connect.md` states what was checked. The tests
//! compare this module with AWS-LC, which the package never links.
//!
//! If the system has no randomness, the library panics rather than sealing with a
//! weak key.
use super::{
    canonical::{decode_key, encode_key},
    sealed::{SealedSuite, INFO},
    Check, Code,
};
use ::hpke::{
    aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256, single_shot_open,
    single_shot_seal, Deserializable, HpkeError, Kem, OpModeR, OpModeS, Serializable,
};
use zeroize::Zeroizing;

type Private = <X25519HkdfSha256 as Kem>::PrivateKey;
type Public = <X25519HkdfSha256 as Kem>::PublicKey;
type Encapsulated = <X25519HkdfSha256 as Kem>::EncappedKey;

/// Same answer for every cause, so that nobody learns which step failed.
const FAILED: Code = Code("integrity_failed");

fn failed(_: HpkeError) -> Code {
    FAILED
}

/// Key with a fixed length, from its base64url form.
fn key<T: Deserializable>(text: &str) -> Check<T> {
    T::from_bytes(&decode_key(text).ok_or(FAILED)?).map_err(failed)
}

/// Encryption key pair of an instance. The library erases the private key when
/// the value is dropped. It never prints itself.
pub struct Suite {
    private: Private,
    public: Public,
    encoded: String,
}

impl Suite {
    /// New pair, from the randomness of the system.
    pub fn generate() -> Check<Self> {
        let (private, public) = X25519HkdfSha256::gen_keypair();
        Ok(Self::new(private, public))
    }

    /// Private key for the vault. Its clamped form may differ from the imported
    /// bytes, but it is the same key.
    pub fn export(&self) -> Check<Zeroizing<[u8; 32]>> {
        let mut private = Zeroizing::new([0; 32]);
        self.private.write_exact(private.as_mut_slice());
        Ok(private)
    }

    /// Recover the pair from the private key of the vault.
    pub fn import(private: &[u8; 32]) -> Check<Self> {
        let private = Private::from_bytes(private).map_err(failed)?;
        let public = X25519HkdfSha256::sk_to_pk(&private);
        Ok(Self::new(private, public))
    }

    fn new(private: Private, public: Public) -> Self {
        let encoded = encode_key(&public.to_bytes());
        Self {
            private,
            public,
            encoded,
        }
    }

    /// `info` only differs from [`INFO`] for the vector of the RFC.
    fn open_with(
        &self,
        info: &[u8],
        sender: &str,
        encapsulated: &str,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Check<Vec<u8>> {
        single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Auth(key(sender)?),
            &self.private,
            &key::<Encapsulated>(encapsulated)?,
            info,
            ciphertext,
            aad,
        )
        .map_err(failed)
    }
}

impl SealedSuite for Suite {
    fn public_key(&self) -> &str {
        &self.encoded
    }

    fn seal(&self, recipient: &str, aad: &[u8], message: &[u8]) -> Check<(String, Vec<u8>)> {
        let sender = OpModeS::Auth((self.private.clone(), self.public.clone()));
        let (encapsulated, ciphertext) = single_shot_seal::<
            ChaCha20Poly1305,
            HkdfSha256,
            X25519HkdfSha256,
        >(&sender, &key(recipient)?, INFO, message, aad)
        .map_err(failed)?;
        Ok((encode_key(&encapsulated.to_bytes()), ciphertext))
    }

    fn open(
        &self,
        sender: &str,
        encapsulated: &str,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Check<Vec<u8>> {
        self.open_with(INFO, sender, encapsulated, aad, ciphertext)
    }
}

#[cfg(test)]
mod tests;
