use super::*;
use crate::agsdl_host::HostState;
use crate::agsdl_host_action_approval030::ArchiveActionPolicy030;
use crate::agsdl_host_capture::DesktopCapture;
use argentic_runtime::{
    api::{CodexObservation, StreamTasks},
    persistence::{
        dto::EngineStartRequest,
        start030::{RetainedStart030, StartCapture030},
    },
};
use macro_engine::{host_context, EngineHost, PolicyCapture, PrivateRoot, Space};
use std::{fs, sync::Arc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LaunchRequest {
    pub version: VersionKey,
    pub configuration: LaunchConfiguration,
    pub start_message: Option<String>,
    pub launch_values: Option<Value>,
    pub name: Option<String>,
    pub consent_token: Option<String>,
    pub folder_reuse_token: Option<String>,
    #[serde(default)]
    pub model_overrides: BTreeMap<String, ModelOverride>,
}

pub(crate) struct Runtime<'a> {
    pub host: &'a HostState,
    pub manager: &'a ConfigManager,
    pub pool: &'a SqlitePool,
    pub app_data: &'a Path,
    pub tasks: StreamTasks,
    pub private_access: Option<private_access::ArchivePrivateAccess>,
}

fn launch_failure(code: &str, pointer: &str) -> crate::db::agsdl_execution::dto::EngineFailure {
    failure(code, pointer, "The archive launch could not be admitted")
}

pub(crate) use macro_engine::scope_for;

#[cfg(test)]
pub(crate) async fn launch(
    runtime: Runtime<'_>,
    request: LaunchRequest,
) -> Result<RetainedStart030> {
    launch_occurrence(runtime, request, None, None).await
}

pub(crate) async fn launch_occurrence(
    runtime: Runtime<'_>,
    request: LaunchRequest,
    occurrence: Option<schedule::Occurrence>,
    automatic_root: Option<AutomaticFolder<'_>>,
) -> Result<RetainedStart030> {
    let input = VersionInput::read(
        runtime.pool,
        &Storage::new(runtime.app_data),
        request.version,
    )
    .await?;
    let preview = input.preview()?;
    let name = request
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let default_name = || {
        let date = chrono::Local::now().format("%Y-%m-%d %H:%M %:z");
        match preview.title.as_deref() {
            Some(title) => format!("{title} · {date}"),
            None => date.to_string(),
        }
    };
    let run_name = name.map(str::to_owned).unwrap_or_else(default_name);
    let mut configuration = request.configuration;
    let authored = input.archive.source().authored_json();
    let document = argentic_core::durable_json::value(authored)?;
    let desktop = crate::agsdl_runtime_adapter::DesktopHost {
        manager: runtime.manager,
        space: Space::new(
            "desktop-local".parse().expect("valid local space id"),
            PrivateRoot::open(runtime.app_data).map_err(|_| storage_error())?,
        )
        .with_engine_root(PrivateRoot::open(runtime.manager.root()).map_err(|_| storage_error())?),
        events: match runtime.private_access.clone() {
            Some(access) => Arc::new(access),
            None => Arc::new(private_access::NoInterface),
        },
    };
    let harnesses = crate::agsdl_runtime_adapter::archive_harnesses(
        &document,
        &request.model_overrides,
        || desktop.argentic_adapter(),
    )?;
    let context =
        host_context(&desktop, PolicyCapture::default()).with_harnesses(harnesses.clone());
    if let Some(blocker) = argentic_models(&context, &preview, &request.model_overrides)
        .await?
        .1
        .first()
    {
        return Err(launch_failure("MODEL_UNAVAILABLE", &blocker.subject));
    }
    let folder = resolve_launch_folder(
        input.settings.working_folder_mode,
        configuration.working_folder.as_deref(),
        automatic_root,
        runtime.app_data,
        context.root(),
    )
    .ok_or_else(|| launch_failure("workingFolderRequired", "workingFolder"))?;
    let owns_folder = matches!(folder, LaunchFolder::Managed(_));
    let (managed_root, chosen) = match folder {
        LaunchFolder::Managed(root) => (root, None),
        LaunchFolder::Selected(folder) => (None, Some(folder)),
    };
    configuration.working_folder.clone_from(&chosen);

    let source = input.source_revision();
    let message = if let Some(schema) = input.run_input_schema(&preview)? {
        entry::encode_run_input(
            &schema,
            request.start_message.as_deref(),
            request.launch_values.as_ref(),
        )
    } else {
        let fields = input
            .settings
            .launch_fields()
            .map_err(|error| library_error(error.into()))?;
        entry::encode_message(
            preview.entry_point.is_some(),
            input.requires_start_message(&preview),
            fields.as_ref(),
            request.start_message.as_deref(),
            request.launch_values.as_ref(),
        )
    }?;
    let version = macro_engine::VersionInput {
        archive: input.archive.source(),
        source,
    };
    let engine_request = version.request(message);

    let ceiling = runtime
        .manager
        .lock_agsdl_host_permissions()
        .await
        .map_err(|_| launch_failure("PERMISSION", "policy"))?;
    let policy = runtime
        .manager
        .lock_execution_tools(PROJECT_ID)
        .await
        .map_err(|_| launch_failure("PERMISSION", "policy"))?;
    let call_permissions = call_permissions(&policy)?;
    let (blockers, launch_mcp) = requirements(
        &input,
        &preview,
        &call_permissions,
        ceiling.permissions(),
        runtime.app_data,
        LOCAL_MCP_SUPPORTED,
        &configuration,
        &harnesses,
    )?;
    if let Some(blocker) = blockers.first() {
        return Err(launch_failure(blocker.code, &blocker.subject));
    }
    let mut summary = permissions(&preview, &launch_mcp)?;
    record_host_permissions(&mut summary, &policy.agsdl_host_permissions)?;
    let host_permissions = ceiling.permissions().clone();
    record_host_permissions(&mut summary, &host_permissions)?;
    let argentic_ceiling = crate::agsdl_runtime_adapter::uses_argentic(&document);
    let launch_ceiling = (argentic_ceiling || !launch_mcp.agents.is_empty())
        .then(|| serde_json::to_value(&host_permissions))
        .transpose()?;
    drop(ceiling);
    let machine = machine_id(runtime.manager.root())?;
    {
        let mut db = runtime.pool.acquire().await?;
        require_consent(
            &mut db,
            &input,
            &summary,
            &machine,
            request.consent_token.as_deref(),
        )
        .await?;
    }
    let secrets = secret_requirements(
        runtime.pool,
        &Storage::new(runtime.app_data),
        &input,
        &launch_mcp,
    )
    .await?;
    // Argentic needs the private host even for stored tokens. Only a manual
    // launch can defer a missing credential to an interactive prompt.
    let can_prompt = occurrence.is_none() && runtime.private_access.is_some();
    if let Some(secret) = secrets
        .iter()
        .find(|secret| !secret.stored && !(secret.request_at_run && can_prompt))
    {
        return Err(launch_failure("MCP_SECRETS_UNAVAILABLE", &secret.server));
    }

    let provide_secrets = secret_provider(&input, &launch_mcp)?;
    configuration.remote_mcp = launch_mcp.remote_configuration();
    let chosen_scope = chosen
        .as_deref()
        .map(|folder| scope_for(folder, &engine_request.source.owner))
        .transpose()?;
    let observed = if needs_codex(&preview) {
        let probe;
        let scope = match &chosen_scope {
            Some(scope) => scope,
            None => {
                // The catalogue probe starts no work. Keep its empty folder
                // outside managed launch storage until admission.
                probe = tempfile::tempdir_in(runtime.app_data).map_err(|_| storage_error())?;
                &scope_for(probe.path(), &engine_request.source.owner)?
            }
        };
        let observed = observe_codex(runtime.manager, scope).await?;
        if codex_write_unqualified(&preview, &call_permissions, &observed) {
            return Err(launch_failure("CODEX_WRITE_PROFILE_UNQUALIFIED", "codex"));
        }
        if let Some(blocker) = model_blockers(&preview, &observed, &request.model_overrides).first()
        {
            return Err(launch_failure("MODEL_UNAVAILABLE", &blocker.subject));
        }
        Some(observed)
    } else {
        None
    };

    let session = runtime.host.begin_start().await?;
    let resources = resources::launch_lease(context.root()).await?;
    let database = resources::database_owner(runtime.pool, context.root()).await?;
    let generated_folder = owns_folder
        .then(|| match managed_root {
            Some((root, create_default)) => {
                let unavailable = || launch_failure("WORKING_FOLDER_UNAVAILABLE", "workingFolder");
                if create_default {
                    fs::create_dir_all(&root).map_err(|_| unavailable())?;
                }
                let root = chosen_folder(&root, runtime.app_data, context.root())
                    .ok_or_else(unavailable)?;
                tempfile::Builder::new()
                    .prefix("run-")
                    .tempdir_in(root)
                    .map_err(|_| unavailable())
            }
            None => resources::new_working_folder(runtime.app_data, &database.key),
        })
        .transpose()?;
    let (folder, root_scope) = match (chosen, chosen_scope) {
        (Some(folder), Some(scope)) => (folder, scope),
        _ => {
            let folder = generated_folder
                .as_ref()
                .expect("generated folder created")
                .path()
                .to_owned();
            let scope = scope_for(&folder, &engine_request.source.owner)?;
            (folder, scope)
        }
    };
    let mut scope = root_scope.clone();
    let retained = resources::retain_snapshot(
        context.root(),
        &database.key,
        input.archive.source(),
        &mut scope,
    )?;
    let snapshot = scope["projectSnapshot"]
        .as_str()
        .ok_or_else(|| launch_failure("CORRELATION", "projectSnapshot"))?;
    resources::seal_snapshot(retained.resource_root(), &folder)?;
    let native_catalogue = crate::agsdl_host_catalogue::ModelCapture {
        catalogue: crate::agsdl_host_catalogue::NativeModelCatalogue {
            revision: "native-codex".into(),
            models: Vec::new(),
            unavailable_providers: Vec::new(),
        },
        providers: Vec::new(),
        codex_account_digest: observed
            .as_ref()
            .map(|profile| profile.account_digest.clone()),
        claude_account_digest: None,
    };
    let inputs = macro_engine::RegistryInputs {
        scope: &scope,
        call_permissions: &call_permissions,
        observed: observed.as_ref(),
        model_overrides: &request.model_overrides,
        linux_commands: false,
        local_mcp_supported: LOCAL_MCP_SUPPORTED,
    };
    let material = version
        .compile(
            runtime.host,
            &context,
            &engine_request,
            inputs,
            native_catalogue,
            host_permissions,
        )
        .await?;
    let preflight = material.public();
    if !preflight.runtime_supported || !preflight.static_valid {
        if let Some(diagnostic) = preflight.diagnostics.first() {
            return Err(input.archive.source().locate_error(failure(
                &diagnostic.code,
                &diagnostic.pointer,
                &diagnostic.message,
            )));
        }
    }
    let capture = version.capture(
        &material,
        &engine_request,
        session.generation(),
        if argentic_ceiling {
            launch_ceiling.clone()
        } else {
            None
        },
    )?;
    let mcp_http = mcp::authorizer(input.source_revision(), launch_mcp.remote.clone());
    let private_host = runtime
        .private_access
        .map(|access| {
            private_access::ArchivePrivateHost::new(
                runtime.manager,
                access,
                desktop.events(),
                mcp_http.clone(),
                &input,
                &launch_mcp,
                capture.identity.system_start_id.clone(),
                *runtime.manager.subscribe_private_mcp_changes().borrow(),
            )
            .map(Arc::new)
        })
        .transpose()?;
    let mut engine_context = host_context(
        &desktop,
        PolicyCapture {
            ceiling: launch_ceiling,
            call_permissions: None,
        },
    )
    .with_harnesses(harnesses)
    .with_mcp_secrets(provide_secrets)
    .with_mcp_http(mcp_http);
    if let Some(host) = private_host {
        engine_context = engine_context.with_mcp_private(host);
    }
    let admission = DesktopAdmission {
        input: &input,
        root_scope: &root_scope,
        folder: &folder,
        owns_folder,
        remember_working_folder: automatic_root.is_none(),
        folder_reuse_token: request.folder_reuse_token,
        snapshot,
        configuration,
        summary,
        machine,
        token: request.consent_token,
        occurrence,
        name: &run_name,
    };
    // Keep the directory before commit so a committed run can always use it.
    // Startup reclamation only covers the internal working-folders root.
    if let Some(generated_folder) = generated_folder {
        let _ = generated_folder.keep();
    }
    let authority = macro_engine::ArchiveStart {
        session: &session,
        capture,
        root_scope: &root_scope,
        folder: &folder,
        admission,
    };
    #[cfg(test)]
    let _ = tests::BEFORE_ADMISSION.try_with(|change| change(&folder));
    let result = authority
        .launch(
            runtime.pool,
            &engine_request,
            engine_context,
            runtime.tasks,
            Arc::new(ArchiveActionPolicy030 {
                pool: runtime.pool.clone(),
                config: runtime.manager.clone(),
            }),
            (resources, policy),
        )
        .await;
    if result.is_err() {
        let identity = &authority.capture.identity;
        if owns_folder {
            // A failed acknowledgement can still have committed.
            let referenced = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM architect_launch_runs WHERE system_id=?)",
            )
            .bind(&identity.system_start_id)
            .fetch_one(runtime.pool)
            .await;
            if matches!(referenced, Ok(false)) {
                let _ = fs::remove_dir(&folder);
            }
        }
    }
    result
}

pub(super) async fn require_consent(
    db: &mut SqliteConnection,
    input: &VersionInput,
    summary: &Permissions,
    machine: &str,
    proposed: Option<&str>,
) -> Result<()> {
    if let Some(expected) = consent_token(db, input, summary, machine).await? {
        if proposed != Some(expected.as_str()) {
            return Err(launch_failure("CONSENT_REQUIRED", "permissions"));
        }
    }
    Ok(())
}

pub(super) async fn observe_codex(
    manager: &ConfigManager,
    scope: &Value,
) -> Result<CodexObservation> {
    #[cfg(test)]
    if let Some(observed) = crate::agsdl_host_capture::test_codex_observations030()
        .lock()
        .unwrap()
        .get(manager.root())
        .cloned()
    {
        return Ok(observed);
    }
    let context = manager.engine_context();
    // Catalogue discovery on qualified ARM64 platforms uses a read-only
    // profile. Physical work still qualifies its own effective permissions.
    let read_only = cfg!(all(
        target_arch = "aarch64",
        any(target_os = "linux", target_os = "macos")
    ));
    if let Some(observed) = argentic_runtime::api::observe_codex(&context, scope, read_only).await?
    {
        return Ok(observed);
    }
    let status = argentic_runtime::api::codex_status(&context).await;
    Err(launch_failure(&status.code, "codex"))
}

pub(super) async fn registry(
    context: &argentic_runtime::host::HostContext,
    document: &Value,
    request: &EngineStartRequest,
    scope: Value,
    call_permissions: &Value,
    observed: Option<&CodexObservation>,
    model_overrides: &BTreeMap<String, ModelOverride>,
    host_permissions: &argentic_runtime::permissions::RequestedPermissions,
) -> Result<Value> {
    macro_engine::RegistryInputs {
        scope: &scope,
        call_permissions,
        observed,
        model_overrides,
        linux_commands: false,
        local_mcp_supported: LOCAL_MCP_SUPPORTED,
    }
    .build(context, document, request, host_permissions)
    .await
}

struct DesktopAdmission<'a> {
    input: &'a VersionInput,
    root_scope: &'a Value,
    folder: &'a Path,
    owns_folder: bool,
    remember_working_folder: bool,
    folder_reuse_token: Option<String>,
    snapshot: &'a str,
    configuration: LaunchConfiguration,
    summary: Permissions,
    machine: String,
    token: Option<String>,
    occurrence: Option<schedule::Occurrence>,
    name: &'a str,
}

impl macro_engine::Admission for DesktopAdmission<'_> {
    fn folder_changed_code(&self) -> &'static str {
        if self.owns_folder {
            "CAPTURE_CHANGED"
        } else {
            "WORKING_FOLDER_CHANGED"
        }
    }

    async fn bind(&self, db: &mut SqliteConnection, capture: &StartCapture030) -> Result<()> {
        require_consent(
            db,
            self.input,
            &self.summary,
            &self.machine,
            self.token.as_deref(),
        )
        .await?;
        if !self.owns_folder {
            let changed = || launch_failure(self.folder_changed_code(), "workingFolder");
            let scope = scope_for(self.folder, &capture.source.owner).map_err(|_| changed())?;
            if scope != *self.root_scope
                || self.folder.canonicalize().ok().as_deref() != Some(self.folder)
            {
                return Err(changed());
            }
            if let Some(occurrence) = &self.occurrence {
                occurrence.check_folder(&scope)?;
            }
            if let Some(confirmed) = &self.folder_reuse_token {
                if *confirmed != folder_reuse_token(&scope)? {
                    return Err(changed());
                }
            } else if folder_in_use(
                db,
                &scope,
                self.occurrence
                    .as_ref()
                    .and_then(schedule::Occurrence::overlapping_schedule),
            )
            .await?
            {
                return Err(launch_failure("WORKING_FOLDER_IN_USE", "workingFolder"));
            }
        }
        let key = &self.input.key;
        let id = &capture.identity.system_start_id;
        let configuration = serde_json::to_string(&self.configuration)?;
        let folder = self
            .folder
            .to_str()
            .ok_or_else(|| launch_failure("WORKING_FOLDER_UNAVAILABLE", "workingFolder"))?;
        sqlx::query("INSERT INTO architect_launch_runs
              (system_id,blueprint_id,number,retained_snapshot_id,run_name,working_folder,owns_working_folder,configuration_json)
              VALUES (?,?,?,?,?,?,?,?)")
            .bind(id).bind(&key.blueprint_id).bind(key.number).bind(self.snapshot).bind(self.name)
            .bind(folder).bind(self.owns_folder).bind(&configuration).execute(&mut *db).await?;
        sqlx::query("INSERT INTO architect_version_uses(kind,owner_id,blueprint_id,number) VALUES ('execution',?,?,?)")
            .bind(id).bind(&key.blueprint_id).bind(key.number).execute(&mut *db).await?;
        if let Some(occurrence) = &self.occurrence {
            occurrence.link(db, id, key).await?;
        } else {
            let mut saved = saved_configuration(db, &key.blueprint_id).await?;
            if self.remember_working_folder {
                saved
                    .working_folder
                    .clone_from(&self.configuration.working_folder);
            }
            for (server, endpoints) in &self.configuration.remote_mcp {
                let saved = saved.remote_mcp.entry(server.clone()).or_default();
                for (url, settings) in endpoints {
                    let saved = saved.entry(url.clone()).or_default();
                    saved.delivery.extend(settings.delivery.clone());
                    saved.address_scope = settings.address_scope;
                }
            }
            sqlx::query("INSERT INTO architect_launch_configurations(blueprint_id,configuration_json) VALUES (?,?)
              ON CONFLICT(blueprint_id) DO UPDATE SET configuration_json=excluded.configuration_json")
            .bind(&key.blueprint_id).bind(serde_json::to_string(&saved)?).execute(&mut *db).await?;
        }
        record_consent(db, key, &self.machine, &self.summary, true).await?;
        Ok(())
    }
}
