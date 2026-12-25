//! Macro keeps configuration ownership; the runtime receives locked projections.
use crate::config::ConfigManager;
use argentic_runtime::{
    capture::ModelOverride,
    harness::{
        AgentExecutor030, AgentExecutorContext030, ArgenticAdapter030, HarnessAdapter030,
        HarnessObservation030, HarnessRegistry030,
    },
    host::{PolicyFuture, PolicySource},
    persistence::{failure, Result},
};
use futures::future::BoxFuture;
use macro_engine::PolicyCapture;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
};

pub(crate) const ARGENTIC: &str = "argentic";

pub(crate) use macro_engine::uses_argentic;

const MAX_CONFIG_BYTES: usize = 256 * 1024;
type AdapterCache = BTreeMap<Option<PathBuf>, (Vec<u8>, Arc<ArgenticAdapter030>)>;
static ARGENTIC_ADAPTERS: LazyLock<Mutex<AdapterCache>> = LazyLock::new(Mutex::default);

pub(crate) fn harnesses_for(
    manager: &ConfigManager,
    document: &Value,
) -> Result<HarnessRegistry030> {
    launch_harnesses(manager, document, &BTreeMap::new())
}

pub(crate) fn launch_harnesses(
    manager: &ConfigManager,
    document: &Value,
    overrides: &BTreeMap<String, ModelOverride>,
) -> Result<HarnessRegistry030> {
    archive_harnesses(document, overrides, || load_argentic_adapter(manager))
}

pub(crate) fn archive_harnesses(
    document: &Value,
    overrides: &BTreeMap<String, ModelOverride>,
    load: impl FnOnce() -> Result<Arc<ArgenticAdapter030>>,
) -> Result<HarnessRegistry030> {
    let mut registry = HarnessRegistry030::with_codex();
    let (reachable, _) = crate::architect_library::preview::reachable(document);
    let mut unused = BTreeSet::new();
    let mut replacements = BTreeMap::new();
    let mut needed = false;
    for (name, agent) in document["agents"].as_object().into_iter().flatten() {
        if agent["harness"] != ARGENTIC {
            continue;
        }
        let pointer = format!("/agents/{}", name.replace('~', "~0").replace('/', "~1"));
        if document.get("flow").is_some() && !reachable.contains(name.as_str()) {
            unused.insert(pointer);
        } else {
            needed = true;
            if let Some(model) = overrides.get(name) {
                replacements.insert(pointer, serde_json::to_value(model)?);
            }
        }
    }
    if needed || !unused.is_empty() {
        registry.register(Arc::new(LaunchArgentic {
            adapter: needed.then(load).transpose()?,
            unused,
            replacements,
        }))?;
    }
    Ok(registry)
}

fn load_argentic_adapter(manager: &ConfigManager) -> Result<Arc<ArgenticAdapter030>> {
    let profile = manager.root().join("argentic.json");
    let path = match std::fs::metadata(&profile) {
        Ok(_) => profile,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::env::var_os("ARGENTIC_HARNESS_CONFIG")
                .map(PathBuf::from)
                .ok_or_else(argentic_config_error)?
        }
        Err(_) => return Err(argentic_config_error()),
    };
    if !path.is_file() {
        return Err(argentic_config_error());
    }
    let file = std::fs::File::open(path).map_err(|_| argentic_config_error())?;
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| argentic_config_error())?;
    argentic_adapter(&bytes)
}

fn argentic_config_error() -> argentic_runtime::persistence::dto::EngineFailure {
    failure(
        "ARGENTIC_PROVIDER_CONFIG",
        "/agents",
        "Import a valid Argentic provider configuration in Operate",
    )
}

fn argentic_adapter(bytes: &[u8]) -> Result<Arc<ArgenticAdapter030>> {
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err(argentic_config_error());
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|_| argentic_config_error())?;
    let cgroup = value
        .pointer("/settings/shellCgroupRoot")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .map(|path| path.canonicalize().unwrap_or(path));
    let mut cache = ARGENTIC_ADAPTERS
        .lock()
        .map_err(|_| argentic_config_error())?;
    if let Some((cached, adapter)) = cache.get(&cgroup) {
        if cached == bytes {
            return Ok(adapter.clone());
        }
        // Constructing an adapter reaps the configured cgroup. Active
        // executors keep their registry alive and therefore lease the adapter.
        if cgroup.is_some() && Arc::strong_count(adapter) > 1 {
            return Err(failure(
                "WORK_RESOURCE_UNAVAILABLE",
                "/settings/shellCgroupRoot",
                "Wait for active Argentic runs using this cgroup before reconfiguring it",
            ));
        }
    }
    let config = serde_json::from_value(value).map_err(|_| argentic_config_error())?;
    let adapter = Arc::new(ArgenticAdapter030::new(config)?);
    cache.insert(cgroup, (bytes.to_vec(), adapter.clone()));
    Ok(adapter)
}

pub(crate) fn validate_argentic_config_shape(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_CONFIG_BYTES {
        return Err(argentic_config_error());
    }
    serde_json::from_slice::<argentic_runtime::harness::ArgenticConfig030>(bytes)
        .map(|_| ())
        .map_err(|_| argentic_config_error())
}

pub(crate) fn install_argentic_config(manager: &ConfigManager, contents: &str) -> Result<()> {
    if contents.len() > MAX_CONFIG_BYTES {
        return Err(argentic_config_error());
    }
    let config = serde_json::from_str(contents).map_err(|_| argentic_config_error())?;
    // Match the canonical bytes atomic_write_json stores so launch reuses
    // the validated adapter and does not repeat native resource recovery.
    let mut bytes = serde_json::to_vec_pretty(&config)?;
    bytes.push(b'\n');
    argentic_adapter(&bytes)?;
    crate::config::atomic_write_json(&manager.root().join("argentic.json"), &config).map_err(|_| {
        failure(
            "STORAGE",
            "providers",
            "Argentic configuration could not be saved",
        )
    })
}

// The runtime qualifies every declaration and attaches every declared harness.
// A declaration the validated flow never reaches needs its language module,
// but it must neither require a provider nor gain an executor that can run.
struct LaunchArgentic {
    adapter: Option<Arc<ArgenticAdapter030>>,
    unused: BTreeSet<String>,
    replacements: BTreeMap<String, Value>,
}

impl HarnessAdapter030 for LaunchArgentic {
    fn id(&self) -> &str {
        ARGENTIC
    }

    fn adapter_id(&self) -> &str {
        "argentic-chat-completions"
    }

    fn module_json(&self) -> &str {
        argentic_core::harness_module(ARGENTIC).expect("Argentic language module")
    }

    fn qualify_agent(&self, agent: &Value, pointer: &str) -> Result<()> {
        if self.unused.contains(pointer) {
            return Ok(());
        }
        let adapter = self.adapter.as_ref().ok_or_else(argentic_config_error)?;
        if let Some(model) = self.replacements.get(pointer) {
            let mut agent = agent.clone();
            agent["model"] = model.clone();
            return adapter.qualify_agent(&agent, pointer);
        }
        adapter.qualify_agent(agent, pointer)
    }

    fn validate_document(&self, document: &Value, location: Option<&url::Url>) -> Result<()> {
        self.adapter.as_ref().map_or(Ok(()), |adapter| {
            adapter.validate_document(document, location)
        })
    }

    fn observe<'a>(
        &'a self,
        context: &'a HostContext,
        scope: &'a Value,
        read_only: bool,
    ) -> BoxFuture<'a, Result<HarnessObservation030>> {
        Box::pin(async move {
            self.adapter
                .as_ref()
                .ok_or_else(argentic_config_error)?
                .observe(context, scope, read_only)
                .await
        })
    }

    fn validate_observation(
        &self,
        document: &Value,
        scope: &Value,
        observed: &HarnessObservation030,
    ) -> Result<()> {
        self.adapter
            .as_ref()
            .ok_or_else(argentic_config_error)?
            .validate_observation(document, scope, observed)
    }

    fn qualify_workspace(
        &self,
        document: &Value,
        workspace: &std::path::Path,
        private: &std::path::Path,
        ceiling: &argentic_runtime::permissions::RequestedPermissions,
        read_only: bool,
        observation: &mut HarnessObservation030,
    ) -> Result<()> {
        self.adapter
            .as_ref()
            .ok_or_else(argentic_config_error)?
            .qualify_workspace(
                document,
                workspace,
                private,
                ceiling,
                read_only,
                observation,
            )
    }

    fn executor(&self, context: AgentExecutorContext030<'_>) -> Result<Arc<dyn AgentExecutor030>> {
        self.adapter
            .as_ref()
            .ok_or_else(argentic_config_error)?
            .executor(context)
    }

    fn supports_host_approval(&self) -> bool {
        self.adapter
            .as_ref()
            .is_some_and(|adapter| adapter.supports_host_approval())
    }

    fn supports_mcp_equipment(&self) -> bool {
        self.adapter
            .as_ref()
            .is_some_and(|adapter| adapter.supports_mcp_equipment())
    }
}

pub(crate) async fn observe_argentic(
    context: &HostContext,
    document: &Value,
    digest: &str,
    scope: &Value,
    read_only: bool,
    ceilings: &[&argentic_runtime::permissions::RequestedPermissions],
    registry: &mut Value,
) -> Result<()> {
    macro_engine::observe_argentic(
        context, document, digest, scope, read_only, ceilings, registry,
    )
    .await
}

pub(crate) struct DesktopHost<'a> {
    pub manager: &'a ConfigManager,
    pub space: macro_engine::Space,
    pub events: Arc<dyn macro_engine::EventSink>,
}

impl macro_engine::EngineHost for DesktopHost<'_> {
    fn space(&self) -> &macro_engine::Space {
        &self.space
    }
    fn policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource> {
        self.manager.engine_policy(capture)
    }
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>> {
        load_argentic_adapter(self.manager)
    }
    fn network(&self) -> Arc<dyn argentic_runtime::content_network::ContentNetwork> {
        self.manager.engine_network()
    }
    fn events(&self) -> Arc<dyn macro_engine::EventSink> {
        self.events.clone()
    }
    fn codex_auth_file(&self) -> Option<PathBuf> {
        self.manager.codex_auth_file()
    }
}

struct MacroPolicy {
    manager: ConfigManager,
    captured_ceiling: Option<serde_json::Value>,
    captured_call_permissions: Option<serde_json::Value>,
}
impl PolicySource for MacroPolicy {
    fn lock_project<'a>(&'a self, project: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async move {
            let lease = self
                .manager
                .lock_execution_tools(project)
                .await
                .map_err(|_| {
                    failure(
                        "PERMISSION",
                        "project",
                        "Approved project configuration is unavailable",
                    )
                })?;
            if let Some(expected) = &self.captured_call_permissions {
                let current = crate::architect_launch::call_permissions(&lease)?;
                if &current != expected {
                    return Err(failure(
                        "CAPTURE_CHANGED",
                        "policy",
                        "The approved project permissions changed",
                    ));
                }
            }
            Ok(ProjectPolicyLease::new(
                (&lease.tools).into(),
                lease.agsdl_host_permissions.clone(),
                lease,
            ))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async move {
            let lease = self
                .manager
                .lock_agsdl_host_permissions()
                .await
                .map_err(|_| {
                    failure(
                        "PERMISSION",
                        "policy",
                        "Approved host permissions are unavailable",
                    )
                })?;
            // The engine calculates tool grants from the live host ceiling.
            // Keep later agent work within the ceiling captured for the run.
            if let Some(expected) = &self.captured_ceiling {
                if &serde_json::to_value(lease.permissions())? != expected {
                    return Err(failure(
                        "CAPTURE_CHANGED",
                        "policy",
                        "The approved host ceiling changed since launch",
                    ));
                }
            }
            Ok(HostPolicyLease::new(
                lease.permissions().clone(),
                lease.fingerprint().to_owned(),
                lease,
            ))
        })
    }
}
impl ConfigManager {
    pub(crate) fn engine_context(&self) -> HostContext {
        self.engine_context_with_captured_ceiling(None)
    }

    pub(crate) fn engine_context_for_recovery(
        &self,
        captured_ceiling: serde_json::Value,
        captured_call_permissions: serde_json::Value,
    ) -> HostContext {
        self.engine_context_with_policy(Some(captured_ceiling), Some(captured_call_permissions))
    }

    pub(crate) fn engine_context_with_captured_ceiling(
        &self,
        captured_ceiling: Option<serde_json::Value>,
    ) -> HostContext {
        self.engine_context_with_policy(captured_ceiling, None)
    }

    fn engine_policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(MacroPolicy {
            manager: self.clone(),
            captured_ceiling: capture.ceiling,
            captured_call_permissions: capture.call_permissions,
        })
    }

    fn engine_network(&self) -> Arc<dyn argentic_runtime::content_network::ContentNetwork> {
        Arc::new(MacroContentNetwork)
    }

    fn codex_auth_file(&self) -> Option<PathBuf> {
        std::env::var_os("ARGENTIC_CODEX_AUTH_FILE").map(PathBuf::from)
    }

    fn engine_context_with_policy(
        &self,
        ceiling: Option<Value>,
        call_permissions: Option<Value>,
    ) -> HostContext {
        PolicyCapture {
            ceiling,
            call_permissions,
        }
        .into_context(
            self.root().to_owned(),
            |capture| self.engine_policy(capture),
            self.engine_network(),
            self.codex_auth_file(),
        )
    }
}
impl From<ConfigManager> for HostContext {
    fn from(config: ConfigManager) -> Self {
        config.engine_context()
    }
}

pub(crate) use argentic_runtime::host::{HostContext, HostPolicyLease, ProjectPolicyLease};

struct MacroContentNetwork;
impl argentic_runtime::content_network::ContentNetwork for MacroContentNetwork {
    fn fetch<'a>(
        &'a self,
        url: url::Url,
        cancel: &'a tokio_util::sync::CancellationToken,
        admit: &'a mut argentic_runtime::content_network::AdmitNetwork<'a>,
    ) -> argentic_runtime::content_network::FetchFuture<
        'a,
        argentic_runtime::content_network::NetworkResource,
    > {
        Box::pin(async move {
            let result = crate::commands::web_fetch::fetch_content_with_admission(
                url,
                cancel,
                &mut |target, ip| {
                    let pending = admit(target, ip);
                    async move { pending.await.map_err(crate::commands::command_error) }
                },
            )
            .await
            .map_err(|e| e.message)?;
            Ok(argentic_runtime::content_network::NetworkResource {
                url: result.url,
                content_type: result.content_type,
                body_base64: result.body_base64,
            })
        })
    }
}

impl From<argentic_runtime::content_io::admitted::ReadError> for crate::core::error::BackendError {
    fn from(value: argentic_runtime::content_io::admitted::ReadError) -> Self {
        use argentic_runtime::content_io::admitted::ReadError as R;
        match value {
            R::Io { message, source } => Self::Io { message, source },
            R::Filesystem { message } => Self::Filesystem { message },
            R::FilesystemNotFound { message } => Self::FilesystemNotFound { message },
            R::FilesystemPermissionDenied { message } => {
                Self::FilesystemPermissionDenied { message }
            }
            R::FilesystemAlreadyExists { message } => Self::FilesystemAlreadyExists { message },
            R::FilesystemInvalidPath { message } => Self::FilesystemInvalidPath { message },
            R::FilesystemDiskFull { message } => Self::FilesystemDiskFull { message },
            R::FilesystemIsDirectory { message } => Self::FilesystemIsDirectory { message },
            R::ResourcePressure { message } => Self::ResourcePressure { message },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use argentic_runtime::api::{EngineEntry, EngineSourceOwner, EngineSourceRevision};
    use sha2::{Digest, Sha256};

    #[tokio::test]
    async fn argentic_registry_qualifies_and_compiles_a_read_only_agent() {
        let config = br#"{
            "providers":{"local":{"protocol":"chat-completions",
              "baseUrl":"http://127.0.0.1:1234/v1","models":["test-model", "replacement"]}},
            "defaultModel":"local/test-model"
        }"#;
        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .unwrap();
        install_argentic_config(&manager, std::str::from_utf8(config).unwrap()).unwrap();
        let document = json!({
            "contract":"agsdl-0.4.0","id":"read",
            "agents":{"worker":{"harness":"argentic","model":{"name":"local/author-model"},"permissions":"read-only"}},
            "flow":{"entry":"run","steps":{"run":{"type":"agent","agent":"worker","prompt":"Read."}}}
        });
        let overrides = BTreeMap::from([(
            "worker".into(),
            ModelOverride {
                name: "local/replacement".into(),
                effort: None,
            },
        )]);
        let harnesses = launch_harnesses(&manager, &document, &overrides).unwrap();
        assert!(install_argentic_config(&manager, "{}").is_err());
        let context = manager.engine_context().with_harnesses(harnesses.clone());
        let authored = document.to_string();
        let source = EngineSourceRevision {
            owner: EngineSourceOwner {
                project_id: "project".into(),
                branch: "develop".into(),
                plan_id: "read".into(),
            },
            revision: "1".into(),
            source_sha256: format!("{:x}", Sha256::digest(authored.as_bytes())),
        };
        let scope = json!({
            "root":temp.path(), "rootIdentity":"synthetic:root",
            "projectId":"project", "sourceOwner":source.owner,
        });
        let mut registry = json!({
            "format":"macro-agsdl-registry/030","version":"fixture",
            "modules":[],"harnesses":[],"agents":[],"hostCapabilities":[],
            "startEntry":EngineEntry { delivery_id:"entry".into(), message_json:"{}".into() },
        });
        observe_argentic(
            &context,
            &document,
            &source.source_sha256,
            &scope,
            true,
            &[],
            &mut registry,
        )
        .await
        .unwrap();
        assert_eq!(registry["harnesses"][0]["harness"], "argentic");
        argentic_runtime::capture::apply_model_overrides(&mut registry, &overrides).unwrap();
        let compilation = argentic_runtime::Engine::new()
            .compile_document_json_with_harnesses(
                source,
                authored,
                registry.to_string(),
                &harnesses,
            )
            .await
            .unwrap();
        assert!(
            compilation.report.runtime.supported,
            "{:?}",
            compilation.report.runtime.diagnostics
        );
        assert!(compilation.report.product_runtime_available);
        let plan = compilation.report.plan.unwrap();
        assert_eq!(plan.agents[0].model_name, "local/replacement");
    }

    /// Every ceiling of the run must allow the exact check, in the captured folder.
    #[cfg(any(
        all(
            target_os = "linux",
            any(target_arch = "aarch64", target_arch = "x86_64")
        ),
        all(target_os = "macos", target_arch = "aarch64")
    ))]
    #[tokio::test]
    async fn a_completion_check_is_qualified_in_the_folder_and_under_each_ceiling() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let folder = root.join("work");
        std::fs::create_dir(&folder).unwrap();
        let manager = ConfigManager::initialize(root.join("config"))
            .await
            .unwrap();
        let config = json!({
            "providers":{"local":{"protocol":"chat-completions",
                "baseUrl":"http://127.0.0.1:1234/v1","models":["test-model"]}},
            "defaultModel":"local/test-model"
        });
        install_argentic_config(&manager, &config.to_string()).unwrap();
        let shell = |command: &str| {
            json!({"preset":"read-only","rules":[
                {"action":"shell","match":command,"effect":"allow"}]})
        };
        let document = json!({
            "contract":"agsdl-0.4.0","id":"check",
            "agents":{"worker":{"harness":"argentic","permissions":shell("true"),
                "completionCheck":{"command":"true"}}},
            "flow":{"entry":"run","steps":{"run":{"type":"agent","agent":"worker","prompt":"Read."}}}
        });
        let harnesses = launch_harnesses(&manager, &document, &BTreeMap::new()).unwrap();
        let context = manager.engine_context().with_harnesses(harnesses);
        let observe = async |folder: &std::path::Path, ceilings: &[Value]| {
            let ceilings: Vec<argentic_runtime::permissions::RequestedPermissions> = ceilings
                .iter()
                .map(|ceiling| serde_json::from_value(ceiling.clone()).unwrap())
                .collect();
            let scope =
                json!({"root":folder,"rootIdentity":"synthetic:root","projectId":"project"});
            let mut registry = json!({"modules":[],"harnesses":[],"agents":[]});
            observe_argentic(
                &context,
                &document,
                "synthetic",
                &scope,
                false,
                &ceilings.iter().collect::<Vec<_>>(),
                &mut registry,
            )
            .await
            .map(|()| registry)
        };
        let registry = observe(&folder, &[json!("workspace"), shell("true")])
            .await
            .unwrap();
        let capabilities = registry["harnesses"][0]["capabilities"].as_array().unwrap();
        let checks = capabilities
            .iter()
            .filter(|capability| capability["name"] == "completion-check");
        assert_eq!(checks.count(), 1, "{registry}");
        for ceilings in [
            [json!("workspace"), json!("read-only")],
            [json!("read-only"), json!("workspace")],
            [json!("workspace"), shell("false")],
        ] {
            let error = observe(&folder, &ceilings).await.unwrap_err();
            assert_eq!(error.pointer, "/agents/worker/completionCheck/command");
        }
        // A folder that is gone gives no capability either.
        let missing = observe(&root.join("missing"), &[json!("workspace")]).await;
        assert!(missing.is_err());
    }
}
