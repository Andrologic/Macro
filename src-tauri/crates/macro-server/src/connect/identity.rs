//! Machine, space and instance identities confirmed by an association.
use super::{
    canonical::{date, distinct, offer_digest, text, untyped},
    ensure,
    message::Message,
    operation::Operation,
    Check, Code, OFFER_MS,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Usage {
    Personal,
    Invited,
}

/// Confirmed link between an account, a space and its single instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub association_id: String,
    pub offer_sha256: String,
    pub account_id: String,
    pub machine_id: String,
    pub space_id: String,
    pub instance_id: String,
    pub usage: Usage,
    pub machine_signing_public_key: String,
    pub instance_signing_public_key: String,
    pub instance_encryption_public_key: String,
}

impl Binding {
    /// Neither an identifier nor a key serves two roles.
    pub fn check(&self) -> Check {
        ensure(
            distinct([&self.machine_id, &self.space_id, &self.instance_id]),
            "identity_reused",
        )?;
        ensure(
            distinct([
                &self.machine_signing_public_key,
                &self.instance_signing_public_key,
                &self.instance_encryption_public_key,
            ]),
            "key_reused",
        )
    }
}

/// Internal rules of an offer and of the digest that accompanies it.
pub(super) fn check_offer(offer: &Value, expected: &Value) -> Check {
    let lifetime = date(&offer["expires_at"])? - date(&offer["issued_at"])?;
    ensure(lifetime > 0 && lifetime <= OFFER_MS, "offer_lifetime")?;
    let (machine, space) = (&offer["machine"], &offer["space"]);
    ensure(
        machine["machine_id"] != space["space_id"],
        "identity_reused",
    )?;
    ensure(
        distinct([
            text(&machine["signing_public_key"]),
            text(&space["signing_public_key"]),
            text(&space["encryption_public_key"]),
        ]),
        "key_reused",
    )?;
    ensure(*expected == offer_digest(offer)?, "integrity_failed")
}

/// Compare the created instance with the offer the link designated.
///
/// `applied` is the authenticated answer read again after the offer expired.
/// Reading it again creates no right.
pub fn validate_association(
    offer: &Value,
    request: &Message,
    binding: &Binding,
    now: i64,
    applied: Option<&Message>,
) -> Check {
    let body = request.body();
    ensure(
        body["offer_sha256"] == offer_digest(offer)?
            && body["association_id"] == offer["association_id"],
        "integrity_failed",
    )?;
    let mut confirmed_at = now;
    if let Some(response) = applied {
        let receipt = &response.value()["result"]["receipt"];
        let matches = request.operation() == Operation::AssociationConfirm
            && request.validate_exchange(response).is_ok()
            && response.is_response()
            && receipt["state"] == "applied"
            && receipt["result"]["binding"] == untyped(binding)?;
        ensure(matches, "result_correlation")?;
        confirmed_at = date(&receipt["recorded_at"])?;
    }
    ensure(
        confirmed_at >= date(&offer["issued_at"])?
            && confirmed_at < date(&offer["expires_at"])?
            && now >= confirmed_at,
        "association_expired",
    )?;
    ensure(
        binding.account_id == request.account_id()
            && body["association_id"] == *binding.association_id
            && body["offer_sha256"] == *binding.offer_sha256,
        "result_correlation",
    )?;
    let (machine, space) = (&offer["machine"], &offer["space"]);
    ensure(
        machine["machine_id"] == *binding.machine_id
            && space["space_id"] == *binding.space_id
            && space["usage"] == untyped(&binding.usage)?
            && machine["signing_public_key"] == *binding.machine_signing_public_key
            && space["signing_public_key"] == *binding.instance_signing_public_key
            && space["encryption_public_key"] == *binding.instance_encryption_public_key,
        "identity_mismatch",
    )?;
    binding.check()
}

/// Rules across the known associations: one instance per space, one personal
/// space per machine and one space per account on a machine.
pub fn validate_bindings(bindings: &[Binding]) -> Check {
    let mut machines: BTreeMap<&str, &str> = BTreeMap::new();
    for binding in bindings {
        binding.check()?;
    }
    let owned = bindings
        .iter()
        .flat_map(|item| [&item.space_id, &item.instance_id])
        .map(String::as_str);
    let machine_ids: std::collections::BTreeSet<_> = bindings
        .iter()
        .map(|item| item.machine_id.as_str())
        .collect();
    ensure(distinct(owned.chain(machine_ids)), "identity_reused")?;
    for item in bindings {
        let key = item.machine_signing_public_key.as_str();
        ensure(
            *machines.entry(&item.machine_id).or_insert(key) == key,
            "identity_mismatch",
        )?;
    }
    let keys = bindings.iter().flat_map(|item| {
        [
            item.instance_signing_public_key.as_str(),
            item.instance_encryption_public_key.as_str(),
        ]
    });
    ensure(
        distinct(keys.chain(machines.values().copied())),
        "key_reused",
    )?;
    let personal = bindings
        .iter()
        .filter(|item| item.usage == Usage::Personal)
        .map(|item| &item.machine_id);
    ensure(distinct(personal), "personal_space_exists")?;
    let accounts = bindings
        .iter()
        .map(|item| (&item.machine_id, &item.account_id));
    distinct(accounts)
        .then_some(())
        .ok_or(Code("account_space_exists"))
}
