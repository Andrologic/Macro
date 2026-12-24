//! Device side of the `macro-server-1` envelopes: HPKE (RFC 9180) in Auth mode
//! with X25519, HKDF-SHA256 and ChaCha20-Poly1305. The contract rules, headers
//! and confirmed identities are checked by the caller.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hpke::{
    aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256, Deserializable, Kem, OpModeR,
    OpModeS, Serializable,
};

type Suite = X25519HkdfSha256;
type Private = <Suite as Kem>::PrivateKey;
type Public = <Suite as Kem>::PublicKey;

/// HPKE `info`, identical to the instance's.
const INFO: &[u8] = b"macro-server-1/sealed";

/// Which step failed is deliberately not reported.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Refused;

fn decode(value: &str) -> Result<Vec<u8>, Refused> {
    // The engine refuses padding and non-zero trailing bits.
    let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| Refused)?;
    if bytes.len() == 32 {
        Ok(bytes)
    } else {
        Err(Refused)
    }
}

pub(crate) struct DeviceKey {
    private: Private,
    public: Public,
}

impl DeviceKey {
    /// Fresh private key in base64url, ready for the vault.
    pub(crate) fn generate() -> String {
        let (private, _) = Suite::gen_keypair();
        URL_SAFE_NO_PAD.encode(private.to_bytes())
    }

    pub(crate) fn import(private: &str) -> Result<Self, Refused> {
        let private = Private::from_bytes(&decode(private)?).map_err(|_| Refused)?;
        let public = Suite::sk_to_pk(&private);
        Ok(Self { private, public })
    }

    pub(crate) fn public(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.public.to_bytes())
    }

    /// Encapsulated key in base64url, then the ciphertext.
    pub(crate) fn seal(
        &self,
        recipient: &str,
        associated_data: &[u8],
        message: &[u8],
    ) -> Result<(String, Vec<u8>), Refused> {
        let recipient = Public::from_bytes(&decode(recipient)?).map_err(|_| Refused)?;
        let mode = OpModeS::Auth((self.private.clone(), self.public.clone()));
        let (encapsulated, ciphertext) = hpke::single_shot_seal::<
            ChaCha20Poly1305,
            HkdfSha256,
            Suite,
        >(
            &mode, &recipient, INFO, message, associated_data
        )
        .map_err(|_| Refused)?;
        Ok((URL_SAFE_NO_PAD.encode(encapsulated.to_bytes()), ciphertext))
    }

    pub(crate) fn open(
        &self,
        sender: &str,
        encapsulated: &str,
        associated_data: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, Refused> {
        let sender = Public::from_bytes(&decode(sender)?).map_err(|_| Refused)?;
        let encapsulated =
            <Suite as Kem>::EncappedKey::from_bytes(&decode(encapsulated)?).map_err(|_| Refused)?;
        hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, Suite>(
            &OpModeR::Auth(sender),
            &self.private,
            &encapsulated,
            INFO,
            ciphertext,
            associated_data,
        )
        .map_err(|_| Refused)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authenticated_round_trip_binds_sender_header_and_content() {
        let device = DeviceKey::import(&DeviceKey::generate()).unwrap();
        let space = DeviceKey::import(&DeviceKey::generate()).unwrap();
        let seal = || device.seal(&space.public(), b"header", b"private").unwrap();
        let (enc, body) = seal();
        // One encapsulation per message.
        assert_ne!(enc, seal().0);
        assert_eq!(
            space.open(&device.public(), &enc, b"header", &body),
            Ok(b"private".to_vec())
        );
        assert_eq!(
            space.open(&space.public(), &enc, b"header", &body),
            Err(Refused)
        );
        assert_eq!(
            space.open(&device.public(), &enc, b"other", &body),
            Err(Refused)
        );
        let mut altered = body.clone();
        altered[0] ^= 1;
        assert_eq!(
            space.open(&device.public(), &enc, b"header", &altered),
            Err(Refused)
        );
        assert_eq!(
            space.open(&device.public(), &enc, b"header", &[]),
            Err(Refused)
        );
    }

    #[test]
    fn malformed_and_degenerate_keys_are_refused() {
        let device = DeviceKey::import(&DeviceKey::generate()).unwrap();
        let zero = URL_SAFE_NO_PAD.encode([0; 32]);
        for key in ["", "short", zero.as_str(), &format!("{}=", device.public())] {
            assert_eq!(device.seal(key, b"", b"private"), Err(Refused), "{key}");
        }
        assert!(DeviceKey::import("short").is_err());
    }

    /// RFC 7748, section 6.1. The public key must match every other X25519.
    #[test]
    fn public_key_follows_rfc_7748() {
        let private = "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo";
        let public = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo";
        assert_eq!(DeviceKey::import(private).unwrap().public(), public);
    }
}
