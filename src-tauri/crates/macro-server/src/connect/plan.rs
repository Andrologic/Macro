//! Internal rules of a publication plan and of its transfer.
use super::{
    canonical::{date, distinct, integer, items, same, text},
    ensure, Check, Code,
};
use serde_json::Value;

const SENSITIVE: [&str; 2] = ["custom_scripts", "local_network"];

pub(super) fn sensitive(capability: &Value) -> bool {
    SENSITIVE.contains(&text(capability))
}

/// Both cursors match their last chunk, and the state matches the cursors.
pub(super) fn check_transfer(transfer: &Value) -> Check {
    let mut complete = true;
    for part in [&transfer["archive"], &transfer["settings"]] {
        let (next, bytes) = (integer(&part["next_offset"])?, integer(&part["bytes"])?);
        let last = &part["last_chunk"];
        let received = if last.is_null() {
            0
        } else {
            integer(&last["offset"])? + integer(&last["bytes"])?
        };
        ensure(next <= bytes && next == received, "transfer_cursor")?;
        complete &= next == bytes;
    }
    let coherent = match text(&transfer["state"]) {
        "receiving" => !complete,
        "aborted" => true,
        _ => complete,
    };
    ensure(coherent, "transfer_state")
}

pub(super) fn connections_distinct(connections: &Value) -> bool {
    distinct(
        items(connections)
            .iter()
            .map(|item| (text(&item["component"]), text(&item["connection_id"]))),
    )
}

/// Identifiers of the approvals a plan requires.
pub(super) fn approvals(plan: &Value) -> Vec<&str> {
    items(&plan["permissions"])
        .iter()
        .filter_map(|item| item["approval_id"].as_str())
        .collect()
}

pub(super) fn check_plan(plan: &Value) -> Check {
    let base = &plan["deployment"]["base_revision"];
    let current = if base.is_null() { 0 } else { integer(base)? };
    ensure(
        integer(&plan["deployment"]["next_revision"])? == current + 1,
        "plan_revision",
    )?;
    ensure(
        !base.is_null() || items(&plan["changes"]).is_empty(),
        "plan_changes",
    )?;
    ensure(
        date(&plan["expires_at"])? > date(&plan["prepared_at"])?,
        "plan_lifetime",
    )?;

    let invited = plan["usage"] == "invited";
    let models = items(&plan["models"]);
    ensure(!invited || !models.is_empty(), "provider_forbidden")?;
    let connections = items(&plan["connections"]);
    let permissions = items(&plan["permissions"]);
    ensure(
        models
            .iter()
            .all(|model| (model["provider"] == "macro_ai") == invited),
        "provider_forbidden",
    )?;
    ensure(
        connections_distinct(&plan["connections"]),
        "duplicate_connection",
    )?;
    let clear = |item: &Value| !text(&item["destination"]).starts_with("https://");
    ensure(
        !(invited && models.iter().any(clear)),
        "insecure_destination",
    )?;
    let local_access = |item: &Value| {
        permissions.iter().any(|grant| {
            grant["capability"] == "local_network"
                && same(grant, item, &["component", "destination"])
        })
    };
    ensure(
        connections
            .iter()
            .all(|item| !clear(item) || local_access(item)),
        "insecure_destination",
    )?;
    for item in permissions {
        check_permission(item, models, invited, clear(item))?;
    }
    if models.is_empty() {
        ensure(
            permissions
                .iter()
                .any(|p| p["capability"] == "private_files" && p["access"] == "read")
                && permissions
                    .iter()
                    .any(|p| matches!(text(&p["capability"]), "custom_scripts" | "remote_mcp"))
                && !permissions.iter().any(|p| {
                    p["access"] == "write" || text(&p["component"]).starts_with("agents/")
                }),
            "permission_access",
        )?;
    }
    ensure(distinct(approvals(plan)), "duplicate_approval")
}

fn check_permission(item: &Value, models: &[Value], invited: bool, clear: bool) -> Check {
    let sensitive = sensitive(&item["capability"]);
    ensure(!(sensitive && invited), "capability_forbidden")?;
    ensure(
        sensitive != item["approval_id"].is_null(),
        "approval_required",
    )?;
    let (access, destination): (&[&str], bool) = match text(&item["capability"]) {
        "models" | "remote_mcp" | "local_network" => (&["call"], true),
        "private_files" => (&["read", "write"], false),
        "custom_scripts" => (&["execute"], false),
        _ => return Err(Code("invalid_shape")),
    };
    ensure(
        (item["capability"] == "custom_scripts") != item["subject_sha256"].is_null(),
        "permission_subject",
    )?;
    ensure(
        destination != item["destination"].is_null(),
        "permission_destination",
    )?;
    ensure(access.contains(&text(&item["access"])), "permission_access")?;
    if item["capability"] == "models" {
        let known = |model: &Value| same(model, item, &["component", "destination"]);
        ensure(models.iter().any(known), "permission_destination")?;
    }
    ensure(
        !(item["capability"] == "remote_mcp" && clear),
        "insecure_destination",
    )
}
