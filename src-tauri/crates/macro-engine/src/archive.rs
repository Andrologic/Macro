use crate::CompilationCapture;
use argentic_runtime::{
    api::CodexObservation,
    capture::ModelOverride,
    host::HostContext,
    permissions::{Preset, RequestedPermissions},
    persistence::{dto::*, failure, flow030::FlowIdentity030, start030::StartCapture030, Result},
    source::OpenedSource,
    Engine,
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
use uuid::Uuid;

const ARGENTIC: &str = "argentic";
/// Keep the declared input as typed JSON in an inline host resource.
pub fn encode_run_input(
    schema: &Value,
    json_text: Option<&str>,
    launch_values: Option<&Value>,
) -> Result<Option<String>> {
    let owned;
    let raw = match (json_text, launch_values) {
        (Some(text), None) => text,
        (None, Some(value)) => {
            owned = value.to_string();
            &owned
        }
        _ => return Err(failure("INPUT_INVALID", "", "Supply one JSON launch value")),
    };
    let value = argentic_core::validate_run_input(
        &schema.to_string(),
        raw,
        &argentic_core::SourceBudget::default(),
    )
    .map_err(|error| failure(&error.code, &error.pointer, &error.message))?;
    Ok(Some(format!(
        r#"{{"resources":{{"input":{{"value":{value},"mediaType":"application/json"}}}}}}"#
    )))
}

/// Capture the workspace identity using the same capabilities as Argentic.
pub fn scope_for(folder: &Path, owner: &EngineSourceOwner) -> Result<Value> {
    let identity = argentic_runtime::content_io::admitted::workspace_root_identity(folder)
        .ok()
        .and_then(|identity| identity.observation_key())
        .ok_or_else(|| {
            failure(
                "WORKING_FOLDER_UNAVAILABLE",
                "workingFolder",
                "The archive launch could not be admitted",
            )
        })?;
    Ok(json!({
        "projectId": owner.project_id, "sourceOwner": owner,
        "root": folder, "rootIdentity": identity,
    }))
}

/// An opened archive under the host's version lease.
pub struct VersionInput<'a> {
    /// Source opened and verified by Argentic.
    pub archive: &'a OpenedSource,
    /// Host catalogue identity and revision.
    pub source: EngineSourceRevision,
}
impl VersionInput<'_> {
    /// Create a fresh request with the validated entry message.
    pub fn request(&self, message: Option<String>) -> EngineStartRequest {
        let source = self.source.clone();
        let entry = message.map(|message_json| EngineEntry {
            delivery_id: Uuid::new_v4().to_string(),
            message_json,
        });
        EngineStartRequest {
            source,
            profile: "macro-agsdl-030-v1".into(),
            associations: Default::default(),
            request_id: Uuid::new_v4().to_string(),
            entry,
        }
    }
    /// Compile the exact archive against the captured scope and registry.
    pub async fn compile<C>(
        &self,
        engine: &Engine,
        context: &HostContext,
        engine_request: &EngineStartRequest,
        inputs: RegistryInputs<'_>,
        native_catalogue: C,
        host_permissions: RequestedPermissions,
    ) -> Result<CompilationCapture<C>> {
        let authored = self.archive.authored_json();
        let harnesses = context.harnesses();
        let call_permissions = inputs.call_permissions;
        let scope = inputs.scope;
        if self.source != engine_request.source
            || self.source.source_sha256 != self.archive.source_sha256()
        {
            return Err(failure("CORRELATION", "version", "Archive source changed"));
        }
        let document = argentic_core::durable_json::value(authored)?;
        let registry = inputs
            .build(context, &document, engine_request, &host_permissions)
            .await
            .map_err(|error| self.archive.locate_error(error))?;
        let compiled = engine
            .compile_document_json_with_harnesses(
                engine_request.source.clone(),
                authored.to_owned(),
                registry.to_string(),
                harnesses,
            )
            .await
            .map_err(|error| self.archive.locate_error(error))?;
        Ok(CompilationCapture {
            source: engine_request.source.clone(),
            authored_source: authored.to_owned(),
            native_registry_json: registry.to_string(),
            display_cards_json: "[]".into(),
            native_catalogue,
            result: serde_json::to_value(compiled.report)?,
            generation: compiled.generation,
            call_permissions_json: call_permissions.to_string(),
            call_scope_json: scope.to_string(),
            permission_notice030: false,
            harnesses: harnesses.clone(),
            archive_host_permissions: Some(host_permissions),
        })
    }
    /// Check compiler correlation and qualify the product before reserving a run.
    pub fn capture<C: Serialize>(
        &self,
        material: &CompilationCapture<C>,
        engine_request: &EngineStartRequest,
        generation: &str,
        argentic_host_ceiling: Option<Value>,
    ) -> Result<StartCapture030> {
        let authored = self.archive.authored_json();
        let material = material
            .start_material030_checked(&self.source, authored, "[]", engine_request, generation)
            .map_err(|error| self.archive.locate_error(error))?;
        Ok(StartCapture030 {
            identity: FlowIdentity030 {
                system_start_id: Uuid::new_v4().to_string(),
                flow_invocation_id: Uuid::new_v4().to_string(),
                snapshot_id: Uuid::new_v4().to_string(),
                epoch: Uuid::new_v4().to_string(),
            },
            source: material.source,
            versions: material.versions,
            authored_source: material.authored_source,
            compiled_plan_json: material.compiled_plan_json,
            registry_json: material.registry_json,
            private_capture_json: json!({
                "format":"macro-native-flow-capture/030", "generation":material.generation,
                "nativeCatalogueJson":material.native_catalogue_json,
                "callPermissionsJson":material.call_permissions_json,
                "callScopeJson":material.call_scope_json, "displayCardsJson":material.display_cards_json,
                "associations":engine_request.associations, "entryUnassessed":material.entry_unassessed,
                "argenticHostCeiling": argentic_host_ceiling,
            }).to_string(),
        })
    }
}
/// Approved inputs retained independently of the compiler's registry receipt.
pub struct RegistryInputs<'a> {
    /// Scope including the retained project snapshot.
    pub scope: &'a Value,
    /// Approved project tool policy.
    pub call_permissions: &'a Value,
    /// Observed native Codex profile, when required.
    pub observed: Option<&'a CodexObservation>,
    /// Model choices approved for this launch.
    pub model_overrides: &'a BTreeMap<String, ModelOverride>,
    /// Request a Linux command probe before advertising native commands.
    pub linux_commands: bool,
    /// Whether this host supports confined local MCP.
    pub local_mcp_supported: bool,
}
impl RegistryInputs<'_> {
    /// Assemble the same registry during launch and recovery. A completion check must
    /// be allowed by `host_permissions` and by the project ceiling of the capture.
    pub async fn build(
        self,
        context: &HostContext,
        document: &Value,
        request: &EngineStartRequest,
        host_permissions: &RequestedPermissions,
    ) -> Result<Value> {
        let Self {
            scope,
            call_permissions,
            observed,
            model_overrides,
            linux_commands,
            local_mcp_supported,
        } = self;
        let (harnesses, agents) = if let Some(observed) = observed {
            let (harness, agents) = argentic_runtime::capture::codex_registry(
                document,
                &request.source.source_sha256,
                scope,
                observed,
            )?;
            (vec![harness], agents)
        } else {
            (Vec::new(), Vec::new())
        };
        let mut capabilities = Vec::new();
        if local_mcp_supported
            || context
                .harnesses()
                .get(ARGENTIC)
                .is_some_and(|adapter| adapter.supports_host_approval())
        {
            capabilities.push(json!({"name":"approval","support":"native","evidenceJson":"{\"runtime\":\"flow-human-clock\"}"}));
        }
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "aarch64", target_arch = "x86_64")
        ))]
        let commands =
            linux_commands && argentic_runtime::api::qualify_linux_command().await.is_ok();
        #[cfg(not(all(
            target_os = "linux",
            any(target_arch = "aarch64", target_arch = "x86_64")
        )))]
        let commands = !linux_commands && local_mcp_supported;
        if commands {
            capabilities.push(json!({"name":"call.command","support":"native","evidenceJson":"{\"transport\":\"confined-local\"}"}));
        }
        let has_remote = document["mcpServers"]
            .as_object()
            .is_some_and(|servers| servers.values().any(|server| server["url"].is_string()));
        if local_mcp_supported || has_remote {
            capabilities.push(
                json!({"name":"call.mcp","support":"native","evidenceJson":json!({
                    "streamableHttp":has_remote, "confinedStdio":local_mcp_supported,
                }).to_string()}),
            );
        }
        let mut registry = json!({
            "format":"macro-agsdl-registry/030",
            "modules":[{"harness":"codex", "moduleJson":argentic_runtime::api::codex_module()}],
            "harnesses":harnesses, "agents":agents,
            "hostCapabilities":capabilities,
        });
        // A capture without its project ceiling gives nothing to a check.
        let project = serde_json::from_value(call_permissions["agsdlHostPermissions"].clone())
            .unwrap_or(RequestedPermissions::Preset(Preset::ReadOnly));
        observe_argentic(
            context,
            document,
            &request.source.source_sha256,
            scope,
            argentic_runtime::tool_policy::agsdl_native_read_only(call_permissions),
            &[host_permissions, &project],
            &mut registry,
        )
        .await?;
        argentic_runtime::capture::apply_model_overrides(&mut registry, model_overrides)?;
        let digest = Sha256::digest(serde_json::to_vec(&(&registry, scope, call_permissions))?);
        registry["version"] = json!(format!("sha256:{digest:x}"));
        registry["callPermissions"] = call_permissions.clone();
        registry["callScope"] = scope.clone();
        registry["startEntry"] = serde_json::to_value(&request.entry)?;
        Ok(registry)
    }
}

/// Add observations for the enabled Argentic agents. A completion check is only
/// offered once Argentic qualified it in the folder of `scope`, under each of the
/// `ceilings` that will apply to the run.
pub async fn observe_argentic(
    context: &HostContext,
    document: &Value,
    digest: &str,
    scope: &Value,
    read_only: bool,
    ceilings: &[&RequestedPermissions],
    registry: &mut Value,
) -> Result<()> {
    if let Some(adapter) = context.harnesses().get(ARGENTIC) {
        registry["modules"]
            .as_array_mut()
            .expect("registry modules")
            .push(json!({"harness": adapter.id(), "moduleJson": adapter.module_json()}));
        if !uses_argentic(document) {
            return Ok(());
        }
        let mut active_document = document.clone();
        if document.get("flow").is_some() {
            let (reached, _) = reachable(document);
            if let Some(agents) = active_document["agents"].as_object_mut() {
                agents.retain(|name, agent| {
                    agent["harness"] != ARGENTIC || reached.contains(name.as_str())
                });
            }
        }
        let document = &active_document;
        let location = scope["documentLocation"]
            .as_str()
            .map(url::Url::parse)
            .transpose()
            .map_err(|_| failure("CORRELATION", "scope", "Invalid document location"))?;
        adapter.validate_document(document, location.as_ref())?;
        let mut observed = adapter.observe(context, scope, read_only).await?;
        adapter.validate_observation(document, scope, &observed)?;
        let workspace = scope["root"]
            .as_str()
            .ok_or_else(|| failure("CORRELATION", "scope", "Missing working folder"))?;
        let known = observed.capabilities.len();
        for ceiling in ceilings {
            // Each pass adds the same capabilities. Keep those of the last one.
            observed.capabilities.truncate(known);
            adapter.qualify_workspace(
                document,
                Path::new(workspace),
                context.root(),
                ceiling,
                read_only,
                &mut observed,
            )?;
        }
        let (harness, agents) = argentic_runtime::capture::observed_registry(
            document,
            digest,
            scope,
            adapter.id(),
            adapter.adapter_id(),
            &observed,
        )?;
        registry["harnesses"]
            .as_array_mut()
            .expect("registry harnesses")
            .push(harness);
        registry["agents"]
            .as_array_mut()
            .expect("registry agents")
            .extend(agents);
    }
    Ok(())
}

type Bindings<'a> = BTreeMap<&'a str, &'a str>;

/// Resolve reachable agents and compositions using validated parameter bindings.
pub fn reachable(doc: &Value) -> (BTreeSet<&str>, BTreeSet<&str>) {
    let mut agents = BTreeSet::new();
    let mut compositions = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut pending = vec![(&doc["flow"], Bindings::new())];
    // Argentic has validated reachability of every step in a scope and rejected
    // recursive compositions. Inspect each distinct parameter binding once.
    while let Some((body, bindings)) = pending.pop() {
        let resolve = |agent: &Value| {
            bindings
                .get(agent["parameter"].as_str().unwrap_or(""))
                .copied()
        };
        for (_, step) in body["steps"].as_object().into_iter().flatten() {
            match step["type"].as_str() {
                Some("agent") => {
                    if let Some(agent) = step["agent"].as_str().or_else(|| resolve(&step["agent"]))
                    {
                        agents.insert(agent);
                    }
                }
                Some("compose") => {
                    if let Some(name) = step["composition"].as_str() {
                        compositions.insert(name);
                        let bindings: Bindings<'_> = step["agents"]
                            .as_object()
                            .into_iter()
                            .flatten()
                            .filter_map(|(id, agent)| {
                                agent
                                    .as_str()
                                    .or_else(|| resolve(agent))
                                    .map(|agent| (id.as_str(), agent))
                            })
                            .collect();
                        if seen.insert((name, bindings.clone())) {
                            pending.push((&doc["compositions"][name], bindings));
                        }
                    }
                }
                _ => {}
            }
        }
    }
    (agents, compositions)
}

/// Whether a reachable agent uses the Argentic adapter.
pub fn uses_argentic(document: &Value) -> bool {
    let (reachable, _) = reachable(document);
    document["agents"].as_object().is_some_and(|agents| {
        agents.iter().any(|(name, agent)| {
            agent["harness"] == ARGENTIC
                && (document.get("flow").is_none() || reachable.contains(name.as_str()))
        })
    })
}
