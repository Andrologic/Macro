//! Conservative exclusive-startup recovery for a single archive Call route.
use super::*;
use crate::agsdl_host_action_approval030::ArchiveActionPolicy030;
use crate::db::agsdl_execution::{dto::EngineStartRequest, start030::StartCapture030};
use argentic_runtime::{api::StreamTasks, host::HostContext};
use sqlx::Row;
use std::sync::Arc;

pub(super) struct Approved {
    capture: StartCapture030,
    context: HostContext,
}

/// Must run on the fresh host before the pool admits any Starts. The desktop
/// single-instance guard excludes the previous desktop owner.
pub(crate) async fn startup(
    host: &crate::agsdl_host::HostState,
    pool: &SqlitePool,
    manager: &ConfigManager,
    data: &Path,
    tasks: &StreamTasks,
) -> Result<()> {
    delete_run::prepare_previous_owners(pool).await?;
    let rows = if schema_ready(pool).await? {
        sqlx::query(
            "SELECT s.capture_json,s.request_json,l.blueprint_id,l.number,l.configuration_json
         FROM engine_flow030_owners o
         JOIN engine_flow030_runs r ON r.system_id=o.system_id AND r.invocation_id=o.invocation_id
         JOIN engine_start030_requests s ON s.system_id=o.system_id
         JOIN architect_launch_runs l ON l.system_id=o.system_id
         WHERE o.status='live' AND json_extract(r.state_json,'$.verdict') IS NULL
         ORDER BY o.system_id LIMIT 2",
        )
        .fetch_all(pool)
        .await?
    } else {
        Vec::new()
    };
    let approved = if rows.len() == 1 {
        match authorize(pool, manager, data, &rows[0]).await {
            Ok(approved) => Some(approved),
            Err(error) if error.code == "STORAGE" => return Err(error),
            Err(error) => {
                tracing::info!(code = %error.code, "Previous archive run is not authorized for recovery");
                None
            }
        }
    } else {
        None
    };
    let (context, captures) = match approved {
        Some(approved) => (approved.context, vec![approved.capture]),
        None => (manager.engine_context(), Vec::new()),
    };
    let policy = Arc::new(ArchiveActionPolicy030 {
        pool: pool.clone(),
        config: manager.clone(),
    });
    host.recover_call_routes(pool, &context, tasks, &captures, policy)
        .await?;
    Ok(())
}

pub(super) async fn authorize(
    pool: &SqlitePool,
    manager: &ConfigManager,
    data: &Path,
    row: &sqlx::sqlite::SqliteRow,
) -> Result<Approved> {
    let refused = || failure("CAPTURE_CHANGED", "recovery", "Run cannot be reauthorized");
    // A live non-archive owner has no matching launch or start row.
    for field in [
        "blueprint_id",
        "capture_json",
        "request_json",
        "configuration_json",
    ] {
        if row.try_get::<Option<&str>, _>(field)?.is_none() {
            return Err(refused());
        }
    }
    let capture: StartCapture030 = serde_json::from_str(row.try_get("capture_json")?)?;
    let request: EngineStartRequest = serde_json::from_str(row.try_get("request_json")?)?;
    let key = VersionKey {
        blueprint_id: row.try_get("blueprint_id")?,
        number: row.try_get("number")?,
    };
    let configuration: LaunchConfiguration =
        serde_json::from_str(row.try_get("configuration_json")?)?;
    let input = VersionInput::read(pool, &Storage::new(data), key).await?;
    if capture.source != input.source_revision()
        || request.source != capture.source
        || capture.authored_source != input.archive.source().authored_json()
    {
        return Err(refused());
    }
    let document: Value = serde_json::from_str(&capture.authored_source)?;
    let preview = input.preview()?;
    // Current host and model credentials for agent steps are not captured by
    // this narrow recovery profile. Such runs remain interrupted.
    if preview
        .agents
        .values()
        .any(|agent| agent.usage != Usage::DeclaredOnly)
    {
        return Err(refused());
    }
    let harnesses =
        crate::agsdl_runtime_adapter::launch_harnesses(manager, &document, &BTreeMap::new())?;
    let context = manager.engine_context().with_harnesses(harnesses.clone());
    let private: Value = serde_json::from_str(&capture.private_capture_json)?;
    let scope: Value =
        serde_json::from_str(private["callScopeJson"].as_str().ok_or_else(refused)?)?;
    let folder = current_run_folder(pool, &capture, &scope).await?;
    let mut current_scope = start::scope_for(&folder, &capture.source.owner)?;
    let resource_lease = resources::launch_lease(manager.root()).await?;
    let database = resources::database_owner(pool, manager.root()).await?;
    let retained = resources::retain_snapshot(
        manager.root(),
        &database.key,
        input.archive.source(),
        &mut current_scope,
    )?;
    resources::seal_snapshot(retained.resource_root(), &folder)?;
    if current_scope != scope {
        return Err(refused());
    }
    drop(resource_lease);
    let ceiling = manager
        .lock_agsdl_host_permissions()
        .await
        .map_err(|_| refused())?;
    let project = manager
        .lock_execution_tools(PROJECT_ID)
        .await
        .map_err(|_| refused())?;
    let permissions_now = call_permissions(&project)?;
    let captured_permissions: Value = serde_json::from_str(
        private["callPermissionsJson"]
            .as_str()
            .ok_or_else(refused)?,
    )?;
    if permissions_now != captured_permissions {
        return Err(refused());
    }
    let (blockers, launch_mcp) = requirements(
        &input,
        &preview,
        &permissions_now,
        ceiling.permissions(),
        data,
        LOCAL_MCP_SUPPORTED,
        &configuration,
        &harnesses,
    )?;
    if !blockers.is_empty()
        || launch_mcp.direct_tools.is_empty()
        || !launch_mcp.stdio.is_empty()
        || launch_mcp
            .secrets
            .values()
            .any(|secrets| !secrets.is_empty())
    {
        return Err(refused());
    }
    let mut summary = permissions(&preview, &launch_mcp)?;
    record_host_permissions(&mut summary, &project.agsdl_host_permissions)?;
    record_host_permissions(&mut summary, ceiling.permissions())?;
    let machine = machine_id(manager.root())?;
    let mut db = pool.acquire().await?;
    start::require_consent(&mut db, &input, &summary, &machine, None).await?;
    drop(db);
    let registry = start::registry(
        &context,
        &document,
        &request,
        scope,
        &permissions_now,
        None,
        &BTreeMap::new(),
        ceiling.permissions(),
    )
    .await?;
    let compiled = crate::agsdl_host::HostState::new()
        .compile_document_json_with_harnesses(
            capture.source.clone(),
            capture.authored_source.clone(),
            registry.to_string(),
            &harnesses,
        )
        .await?;
    let report = serde_json::to_value(compiled.report)?;
    let compiled_plan = report["compiledPlanJson"].as_str().ok_or_else(refused)?;
    if serde_json::from_str::<Value>(compiled_plan)?
        != serde_json::from_str::<Value>(&capture.compiled_plan_json)?
    {
        return Err(refused());
    }
    let mut retained_registry = registry;
    for key in [
        "startEntry",
        "deliveryInput",
        "callInput",
        "toolPolicyInput",
        "callPermissions",
        "callScope",
    ] {
        retained_registry
            .as_object_mut()
            .ok_or_else(refused)?
            .remove(key);
    }
    if retained_registry != serde_json::from_str::<Value>(&capture.registry_json)? {
        return Err(refused());
    }
    let authorizer = mcp::authorizer(input.source_revision(), launch_mcp.remote);
    let captured_ceiling = serde_json::to_value(ceiling.permissions())?;
    drop(project);
    drop(ceiling);
    Ok(Approved {
        capture,
        context: manager
            .engine_context_for_recovery(captured_ceiling, permissions_now)
            .with_harnesses(harnesses)
            .with_mcp_http(authorizer),
    })
}

#[cfg(test)]
pub(crate) async fn startup_for_test(pool: &SqlitePool, data: &Path) -> Result<()> {
    let manager = ConfigManager::initialize(data.join("config"))
        .await
        .unwrap();
    startup(
        &crate::agsdl_host::HostState::new(),
        pool,
        &manager,
        data,
        &StreamTasks::default(),
    )
    .await
}
