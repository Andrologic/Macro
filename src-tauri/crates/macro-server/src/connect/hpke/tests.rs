//! The production suite against the RFC, against AWS-LC in both directions, and
//! against altered messages.
use super::*;
use crate::connect::{test_hpke as aws, MESSAGE_BYTES};

fn bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
        .collect()
}

fn private(hex: &str) -> [u8; 32] {
    bytes(hex).try_into().unwrap()
}

/// Seal with one implementation and open with the other.
fn crosses(from: &impl SealedSuite, to: &impl SealedSuite, message: &[u8]) {
    let (encapsulated, ciphertext) = from.seal(to.public_key(), b"header", message).unwrap();
    assert_eq!(ciphertext.len(), message.len() + 16);
    let open = |sender: &str, aad: &[u8]| to.open(sender, &encapsulated, aad, &ciphertext);
    assert_eq!(open(from.public_key(), b"header").unwrap(), message);
    assert_eq!(open(to.public_key(), b"header"), Err(FAILED));
    assert_eq!(open(from.public_key(), b"other"), Err(FAILED));
}

/// RFC 9180, appendix A.2.3: Auth mode of this exact suite, first message.
#[test]
fn the_vector_of_the_rfc_opens() {
    let recipient = Suite::import(&private(
        "3ca22a6d1cda1bb9480949ec5329d3bf0b080ca4c45879c95eddb55c70b80b82",
    ))
    .unwrap();
    let sender = Suite::import(&private(
        "2def0cb58ffcf83d1062dd085c8aceca7f4c0c3fd05912d847b61f3e54121f05",
    ))
    .unwrap();
    for (suite, public) in [
        (
            &recipient,
            "1a478716d63cb2e16786ee93004486dc151e988b34b475043d3e0175bdb01c44",
        ),
        (
            &sender,
            "f0f4f9e96c54aeed3f323de8534fffd7e0577e4ce269896716bcb95643c8712b",
        ),
    ] {
        assert_eq!(suite.public_key(), encode_key(&bytes(public)));
    }
    let encapsulated = encode_key(&bytes(
        "f7674cc8cd7baa5872d1f33dbaffe3314239f6197ddf5ded1746760bfc847e0e",
    ));
    let ciphertext = bytes(
        "ab1a13c9d4f01a87ec3440dbd756e2677bd2ecf9df0ce7ed73869b98e00c09be\
         111cb9fdf077347aeb88e61bdf",
    );
    let open = |info: &[u8]| {
        let sender = sender.public_key();
        recipient.open_with(info, sender, &encapsulated, b"Count-0", &ciphertext)
    };
    assert_eq!(
        open(b"Ode on a Grecian Urn").unwrap(),
        b"Beauty is truth, truth beauty"
    );
    assert_eq!(open(INFO), Err(FAILED));
}

#[test]
fn messages_cross_with_aws_lc_in_both_directions() {
    let (ours, theirs) = (Suite::generate().unwrap(), aws::Suite::generate().unwrap());
    let largest = vec![0x5a; MESSAGE_BYTES];
    for message in [&b""[..], b"private", &largest] {
        crosses(&ours, &theirs, message);
        crosses(&theirs, &ours, message);
        crosses(&ours, &Suite::generate().unwrap(), message);
    }
}

/// The vault may hold a key that either library generated.
#[test]
fn a_private_key_moves_between_both_libraries() {
    let ours = Suite::generate().unwrap();
    let moved = aws::Suite::import(&ours.export().unwrap()).unwrap();
    assert_eq!(moved.public_key(), ours.public_key());

    let theirs = aws::Suite::generate().unwrap();
    let moved = Suite::import(&theirs.export().unwrap()).unwrap();
    assert_eq!(moved.public_key(), theirs.public_key());
    // Clamping changes at most the bytes, never the key.
    let again = Suite::import(&moved.export().unwrap()).unwrap();
    assert_eq!(again.public_key(), theirs.public_key());
    assert_eq!(again.export().unwrap(), moved.export().unwrap());
    crosses(&again, &aws::Suite::generate().unwrap(), b"private");
}

#[test]
fn every_message_has_its_own_encapsulation() {
    let [device, space] = [(); 2].map(|()| Suite::generate().unwrap());
    let seal = || device.seal(space.public_key(), b"header", b"same").unwrap();
    let (first, second) = (seal(), seal());
    assert_ne!(first.0, second.0);
    assert_ne!(first.1, second.1);
}

#[test]
fn altered_or_malformed_values_get_one_answer() {
    let [device, space, other] = [(); 3].map(|()| Suite::generate().unwrap());
    let (encapsulated, ciphertext) = device
        .seal(space.public_key(), b"header", b"private")
        .unwrap();
    let sender = device.public_key();
    let refused = |suite: &Suite, sender: &str, encapsulated: &str, ciphertext: &[u8]| {
        let answer = suite.open(sender, encapsulated, b"header", ciphertext);
        assert_eq!(answer, Err(FAILED));
    };
    refused(&other, sender, &encapsulated, &ciphertext);
    refused(&space, other.public_key(), &encapsulated, &ciphertext);
    refused(&space, sender, other.public_key(), &ciphertext);
    for at in 0..ciphertext.len() {
        let mut altered = ciphertext.clone();
        altered[at] ^= 1;
        refused(&space, sender, &encapsulated, &altered);
        refused(&space, sender, &encapsulated, &ciphertext[..at]);
    }
    // Wrong length, wrong alphabet, and a point whose shared secret is zero.
    let short = encode_key(&[7; 31]);
    let long = encode_key(&[7; 33]);
    let zero = encode_key(&[0; 32]);
    for bad in ["", "not base64!", &short, &long, &zero] {
        refused(&space, bad, &encapsulated, &ciphertext);
        refused(&space, sender, bad, &ciphertext);
        assert_eq!(device.seal(bad, b"header", b"private"), Err(FAILED));
    }
}
