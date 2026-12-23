//! Canonical JSON, digests, dates and encodings shared by every message.
use super::{Check, Code, CONTRACT};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use ring::digest::{digest, SHA256};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const SAFE_INTEGER: i64 = (1 << 53) - 1;

/// Canonical JSON: sorted keys, safe integers, no space. A number written with a
/// fraction or an exponent is refused, even when its value is whole.
pub fn canonical_json(value: &Value) -> Check<String> {
    let mut out = String::new();
    write(value, &mut out)?;
    Ok(out)
}

fn write(value: &Value, out: &mut String) -> Check {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::Number(number) => {
            let integer = number
                .as_i64()
                .filter(|value| (-SAFE_INTEGER..=SAFE_INTEGER).contains(value))
                .ok_or(Code("invalid_shape"))?;
            out.push_str(&integer.to_string());
        }
        Value::String(text) => write_text(text, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write(item, out)?;
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            // JavaScript sorts keys by UTF-16 unit, not by code point.
            fields.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (index, (key, item)) in fields.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_text(key, out);
                out.push(':');
                write(item, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn write_text(text: &str, out: &mut String) {
    out.push_str(&Value::from(text).to_string());
}

/// Lowercase hexadecimal SHA-256 of raw bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    digest(&SHA256, bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Canonical bytes of `{domain, value}`. The domain separates every use.
pub fn domain_bytes(kind: &str, value: &Value) -> Check<Vec<u8>> {
    let domain = format!("{CONTRACT}/{kind}");
    canonical_json(&json!({ "domain": domain, "value": value })).map(String::into_bytes)
}

fn domain_digest(kind: &str, value: &Value) -> Check<String> {
    domain_bytes(kind, value).map(|bytes| sha256_hex(&bytes))
}

pub fn offer_digest(offer: &Value) -> Check<String> {
    domain_digest("offer", offer)
}

pub fn plan_digest(plan: &Value) -> Check<String> {
    domain_digest("plan", plan)
}

pub fn configuration_digest(configuration: &Value) -> Check<String> {
    domain_digest("configuration", configuration)
}

/// Digest of a mutation. It excludes `operation_id`, which names the attempt.
pub fn parameters_digest(request: &Value) -> Check<String> {
    let parameters = without(&request["body"], &["operation_id"]);
    domain_digest(
        "parameters",
        &json!({
            "account_id": request["account_id"],
            "instance_id": request["instance_id"],
            "operation": request["operation"],
            "parameters": parameters,
        }),
    )
}

/// Bytes authenticated with the secret of the association link.
pub fn association_transcript(request: &Value) -> Check<Vec<u8>> {
    let transcript = json!({
        "domain": format!("{CONTRACT}/association-confirm"),
        "account_id": request["account_id"],
        "body": without(&request["body"], &["confirmation_hmac"]),
    });
    canonical_json(&transcript).map(String::into_bytes)
}

/// HPKE associated data: the visible envelope without its key and content.
pub fn sealed_associated_data(envelope: &Value) -> Check<Vec<u8>> {
    let data = json!({
        "domain": format!("{CONTRACT}/sealed"),
        "header": without(envelope, &["encapsulated_key", "ciphertext"]),
    });
    canonical_json(&data).map(String::into_bytes)
}

fn without(value: &Value, removed: &[&str]) -> Value {
    let mut value = value.clone();
    if let Some(fields) = value.as_object_mut() {
        fields.retain(|key, _| !removed.contains(&key.as_str()));
    }
    value
}

/// Milliseconds since the Unix epoch of a contract date.
pub fn millis(text: &str) -> Check<i64> {
    let time = OffsetDateTime::parse(text, &Rfc3339).map_err(|_| Code("invalid_shape"))?;
    i64::try_from(time.unix_timestamp_nanos() / 1_000_000).map_err(|_| Code("invalid_shape"))
}

/// Contract date with millisecond precision, such as `2026-01-10T07:00:00.000Z`.
pub fn timestamp(millis: i64) -> Check<String> {
    let time = OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)
        .ok()
        .filter(|time| (0..=9999).contains(&time.year()))
        .ok_or(Code("clock_untrusted"))?;
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        time.year(),
        u8::from(time.month()),
        time.day(),
        time.hour(),
        time.minute(),
        time.second(),
        time.millisecond()
    ))
}

/// Decode canonical, padded base64.
pub fn decode_base64(text: &str) -> Option<Vec<u8>> {
    STANDARD.decode(text).ok()
}

pub fn encode_base64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

/// Raw bytes in canonical base64url without padding, used for keys and secrets.
pub fn encode_key(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_key(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// Read a typed value from a message whose shape is already checked.
pub(super) fn typed<T: DeserializeOwned>(value: &Value) -> Check<T> {
    T::deserialize(value).map_err(|_| Code("invalid_shape"))
}

pub(super) fn untyped(value: &impl Serialize) -> Check<Value> {
    serde_json::to_value(value).map_err(|_| Code("invalid_shape"))
}

pub(super) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

pub(super) fn integer(value: &Value) -> Check<i64> {
    value.as_i64().ok_or(Code("invalid_shape"))
}

pub(super) fn date(value: &Value) -> Check<i64> {
    millis(text(value))
}

pub(super) fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

/// Whether both objects hold the same values, or lack the same fields.
pub(super) fn same(left: &Value, right: &Value, fields: &[&str]) -> bool {
    fields
        .iter()
        .all(|field| left.get(field) == right.get(field))
}

pub(super) fn distinct<T: Ord>(values: impl IntoIterator<Item = T>) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    values.into_iter().all(|value| seen.insert(value))
}
