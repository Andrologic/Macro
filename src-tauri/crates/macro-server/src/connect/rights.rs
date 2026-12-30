//! Rights of a device on one instance, checked again before every effect.
use super::{
    canonical::typed,
    ensure,
    identity::{Binding, Usage},
    message::Message,
    operation::{policy_of, Capability, Operation, Permission, Principal},
    Check, Code,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Device session, as recorded in receipts.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Device {
    pub account_id: String,
    pub session_id: String,
    pub device_id: String,
}

/// Author of a request, authenticated by the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Actor {
    Session {
        device: Device,
        active: bool,
    },
    Instance {
        account_id: String,
        instance_id: String,
        active: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RightsState {
    Granted,
    Revoked,
}

/// Current rights of one device session on one instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rights {
    pub account_id: String,
    pub session_id: String,
    pub device_id: String,
    pub instance_id: String,
    pub generation: i64,
    pub state: RightsState,
    pub permissions: Vec<Permission>,
}

impl Rights {
    /// An empty list and a revocation always go together.
    pub fn check(&self) -> Check {
        ensure(
            (self.state == RightsState::Granted) != self.permissions.is_empty(),
            "rights_state",
        )
    }

    pub fn belongs_to(&self, device: &Device) -> bool {
        self.account_id == device.account_id
            && self.session_id == device.session_id
            && self.device_id == device.device_id
    }

    pub(super) fn can_resolve_publication(&self) -> bool {
        self.permissions.contains(&Permission::DeploymentsRead)
            && self.permissions.contains(&Permission::DeploymentsPublish)
            && self.permissions.contains(&Permission::DeploymentsActivate)
    }
}

/// Verified state against which a request is authorized.
#[derive(Debug, Clone, Copy)]
pub struct Scope<'a> {
    pub actor: &'a Actor,
    pub binding: &'a Binding,
    /// Rights of the acting device, or `None` when it has none.
    pub rights: Option<&'a Rights>,
    /// Functions this instance really serves.
    pub capabilities: &'a BTreeSet<Capability>,
}

/// Decide whether a request may take effect now. An instance of another account
/// answers `not_found`, so its existence is never confirmed.
pub fn authorize(request: &Message, scope: Scope<'_>) -> Check {
    let value = request.request()?;
    let operation = request.operation();
    let required = policy_of(value).ok_or(Code("validation_failed"))?;
    let account = request.account_id();
    let (active, principal, actor_account) = match scope.actor {
        Actor::Session { device, active } => (*active, Principal::Session, &device.account_id),
        Actor::Instance {
            account_id, active, ..
        } => (*active, Principal::Instance, account_id),
    };
    ensure(active, "unauthorized")?;
    ensure(principal == required.principal, "forbidden")?;
    ensure(actor_account == account, "not_found")?;
    if operation.is_association() {
        return Ok(());
    }
    let binding = scope.binding;
    let targeted = binding.account_id == account
        && request.instance_id() == Some(binding.instance_id.as_str());
    ensure(targeted, "not_found")?;
    match scope.actor {
        Actor::Instance { instance_id, .. } => {
            ensure(*instance_id == binding.instance_id, "not_found")?;
        }
        Actor::Session { device, .. } => {
            let rights = scope
                .rights
                .filter(|rights| {
                    rights.belongs_to(device)
                        && rights.instance_id == binding.instance_id
                        && rights.state == RightsState::Granted
                })
                .ok_or(Code("forbidden"))?;
            if let Some(generation) = value.get("rights_generation") {
                ensure(
                    generation.as_i64() == Some(rights.generation),
                    "stale_rights",
                )?;
            }
            if let Some(permission) = required.permission {
                ensure(rights.permissions.contains(&permission), "forbidden")?;
            }
            if operation == Operation::InventoryRead
                && value["body"].get("publication_source").is_some()
            {
                ensure(rights.can_resolve_publication(), "forbidden")?;
            }
            if operation == Operation::RightsSet {
                check_grant(request, rights, binding)?;
            }
        }
    }
    if required
        .capability
        .is_some_and(|capability| Capability::PERSONAL.contains(&capability))
    {
        ensure(binding.usage == Usage::Personal, "capability_unavailable")?;
    }
    let served = |capability| scope.capabilities.contains(&capability);
    ensure(
        required.capability.is_none_or(served),
        "capability_unavailable",
    )
}

/// Rights that no device of a guest space may hold.
pub(super) fn reserved(usage: Usage, permission: Permission) -> bool {
    usage == Usage::Invited
        && matches!(
            permission,
            Permission::ProvidersManage | Permission::InvitationsManage
        )
}

/// An actor only grants rights it holds. A guest space never shares its owner's.
fn check_grant(request: &Message, rights: &Rights, binding: &Binding) -> Check {
    let wanted: Vec<Permission> = typed(&request.body()["permissions"])?;
    let allowed = wanted.iter().all(|permission| {
        rights.permissions.contains(permission) && !reserved(binding.usage, *permission)
    });
    ensure(allowed, "forbidden")
}
