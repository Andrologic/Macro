//! Test-only binding of the exact Auth suite to AWS-LC's RFC 9180 API.
//! Nothing here is linked into the installed service.
use crate::connect::{
    canonical::{decode_key, encode_key},
    sealed::{SealedSuite, INFO},
    Check, Code,
};
use aws_lc_sys as lc;
use std::ptr::NonNull;

const FAILED: Code = Code("integrity_failed");
fn success(status: i32) -> Check {
    if status == 1 {
        Ok(())
    } else {
        Err(FAILED)
    }
}

struct Key(NonNull<lc::EVP_HPKE_KEY>);
impl Drop for Key {
    fn drop(&mut self) {
        // SAFETY: uniquely owned allocation from EVP_HPKE_KEY_new.
        unsafe { lc::EVP_HPKE_KEY_free(self.0.as_ptr()) }
    }
}

struct Context(NonNull<lc::EVP_HPKE_CTX>);
impl Context {
    fn new() -> Check<Self> {
        // SAFETY: the allocator takes no parameters. Never reuse a context.
        Ok(Self(
            NonNull::new(unsafe { lc::EVP_HPKE_CTX_new() }).ok_or(FAILED)?,
        ))
    }
}
impl Drop for Context {
    fn drop(&mut self) {
        // SAFETY: uniquely owned allocation from EVP_HPKE_CTX_new.
        unsafe { lc::EVP_HPKE_CTX_free(self.0.as_ptr()) }
    }
}

pub(super) struct Suite {
    key: Key,
    public: String,
}
impl Suite {
    pub(super) fn generate() -> Check<Self> {
        // SAFETY: fresh allocation, owned by Key on every return path.
        unsafe {
            let key = Key(NonNull::new(lc::EVP_HPKE_KEY_new()).ok_or(FAILED)?);
            success(lc::EVP_HPKE_KEY_generate(
                key.0.as_ptr(),
                lc::EVP_hpke_x25519_hkdf_sha256(),
            ))?;
            Self::from_key(key)
        }
    }

    pub(super) fn export(&self) -> Check<zeroize::Zeroizing<[u8; 32]>> {
        let mut private = zeroize::Zeroizing::new([0; 32]);
        let mut len = 0;
        // SAFETY: the live key writes at most the supplied buffer size.
        unsafe {
            success(lc::EVP_HPKE_KEY_private_key(
                self.key.0.as_ptr(),
                private.as_mut_ptr(),
                &mut len,
                private.len(),
            ))?;
        }
        if len != private.len() {
            return Err(FAILED);
        }
        Ok(private)
    }

    pub(super) fn import(private: &[u8; 32]) -> Check<Self> {
        // SAFETY: AWS-LC copies the supplied bytes into the owned allocation.
        unsafe {
            let key = Key(NonNull::new(lc::EVP_HPKE_KEY_new()).ok_or(FAILED)?);
            success(lc::EVP_HPKE_KEY_init(
                key.0.as_ptr(),
                lc::EVP_hpke_x25519_hkdf_sha256(),
                private.as_ptr(),
                private.len(),
            ))?;
            Self::from_key(key)
        }
    }

    fn from_key(key: Key) -> Check<Self> {
        let mut public = [0; 32];
        let mut len = 0;
        // SAFETY: the fresh key is owned by Key. AWS-LC fills the supplied
        // buffer up to its passed capacity and reports the initialized length.
        unsafe {
            success(lc::EVP_HPKE_KEY_public_key(
                key.0.as_ptr(),
                public.as_mut_ptr(),
                &mut len,
                public.len(),
            ))?;
        }
        if len != public.len() {
            return Err(FAILED);
        }
        Ok(Self {
            key,
            public: encode_key(&public),
        })
    }
}

impl SealedSuite for Suite {
    fn public_key(&self) -> &str {
        &self.public
    }

    fn seal(&self, recipient: &str, aad: &[u8], message: &[u8]) -> Check<(String, Vec<u8>)> {
        let peer = decode_key(recipient).ok_or(FAILED)?;
        let ctx = Context::new()?;
        let mut enc = [0; 32];
        let mut len = 0;
        let capacity = message
            .len()
            .checked_add(lc::EVP_HPKE_MAX_OVERHEAD as usize)
            .ok_or(FAILED)?;
        let mut ciphertext = vec![0; capacity];
        // SAFETY: ctx is a fresh allocation, key is initialized. All inputs
        // stay live, outputs are disjoint and passed with their actual sizes.
        unsafe {
            success(lc::EVP_HPKE_CTX_setup_auth_sender(
                ctx.0.as_ptr(),
                enc.as_mut_ptr(),
                &mut len,
                enc.len(),
                self.key.0.as_ptr(),
                lc::EVP_hpke_hkdf_sha256(),
                lc::EVP_hpke_chacha20_poly1305(),
                peer.as_ptr(),
                peer.len(),
                INFO.as_ptr(),
                INFO.len(),
            ))?;
            if len != enc.len() {
                return Err(FAILED);
            }
            success(lc::EVP_HPKE_CTX_seal(
                ctx.0.as_ptr(),
                ciphertext.as_mut_ptr(),
                &mut len,
                ciphertext.len(),
                message.as_ptr(),
                message.len(),
                aad.as_ptr(),
                aad.len(),
            ))?;
        }
        ciphertext.truncate(len);
        Ok((encode_key(&enc), ciphertext))
    }

    fn open(
        &self,
        sender: &str,
        encapsulated: &str,
        aad: &[u8],
        ciphertext: &[u8],
    ) -> Check<Vec<u8>> {
        let peer = decode_key(sender).ok_or(FAILED)?;
        let enc = decode_key(encapsulated).ok_or(FAILED)?;
        let ctx = Context::new()?;
        let mut out = vec![0; ciphertext.len()];
        let mut len = 0;
        // SAFETY: same ownership as seal. The output buffer is at least the
        // ciphertext length and is returned only after successful verification.
        unsafe {
            success(lc::EVP_HPKE_CTX_setup_auth_recipient(
                ctx.0.as_ptr(),
                self.key.0.as_ptr(),
                lc::EVP_hpke_hkdf_sha256(),
                lc::EVP_hpke_chacha20_poly1305(),
                enc.as_ptr(),
                enc.len(),
                INFO.as_ptr(),
                INFO.len(),
                peer.as_ptr(),
                peer.len(),
            ))?;
            success(lc::EVP_HPKE_CTX_open(
                ctx.0.as_ptr(),
                out.as_mut_ptr(),
                &mut len,
                out.len(),
                ciphertext.as_ptr(),
                ciphertext.len(),
                aad.as_ptr(),
                aad.len(),
            ))?;
        }
        out.truncate(len);
        Ok(out)
    }
}

#[test]
fn authenticated_round_trip_binds_sender_and_header() {
    let device = Suite::generate().unwrap();
    let space = Suite::generate().unwrap();
    let seal = || {
        device
            .seal(space.public_key(), b"header", b"private")
            .unwrap()
    };
    let (enc, body) = seal();
    assert_ne!(enc, seal().0);
    assert_eq!(
        space
            .open(device.public_key(), &enc, b"header", &body)
            .unwrap(),
        b"private"
    );
    assert_eq!(
        space.open(space.public_key(), &enc, b"header", &body),
        Err(FAILED)
    );
    assert_eq!(
        space.open(device.public_key(), &enc, b"other", &body),
        Err(FAILED)
    );
}
