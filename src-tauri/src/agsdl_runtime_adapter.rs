//! Macro keeps configuration ownership; the runtime receives locked projections.
use crate::config::ConfigManager;
use argentic_runtime::{
    harness::{ArgenticAdapter030, HarnessRegistry030},
    host::{PolicyFuture, PolicySource},
    persistence::{failure, Result},
};
use serde_json::{json, Value};
use std::io::Read;
use std::sync::Arc;

pub(crate) const ARGENTIC: &str = "argentic";

pub(crate) fn uses_argentic(document: &Value) -> bool {
    document["agents"]
        .as_object()
        .is_some_and(|agents| agents.values().any(|agent| agent["harness"] == ARGENTIC))
}

pub(crate) fn harnesses_for(document: &Value) -> Result<HarnessRegistry030> {
    if !uses_argentic(document) {
        return Ok(HarnessRegistry030::with_codex());
    }
    static ARGENTIC_REGISTRY: std::sync::OnceLock<Result<HarnessRegistry030>> =
        std::sync::OnceLock::new();
    ARGENTIC_REGISTRY
        .get_or_init(load_argentic_registry)
        .clone()
}

fn argentic_config_error() -> argentic_runtime::persistence::dto::EngineFailure {
    failure(
        "ARGENTIC_PROVIDER_CONFIG",
        "/agents",
        "Set ARGENTIC_HARNESS_CONFIG to a valid Argentic host configuration file",
    )
}

fn load_argentic_registry() -> Result<HarnessRegistry030> {
    let path = std::env::var_os("ARGENTIC_HARNESS_CONFIG").ok_or_else(argentic_config_error)?;
    let path = std::path::Path::new(&path);
    if !path.is_file() {
        return Err(argentic_config_error());
    }
    let file = std::fs::File::open(path).map_err(|_| argentic_config_error())?;
    const MAX_CONFIG_BYTES: u64 = 256 * 1024;
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| argentic_config_error())?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(argentic_config_error());
    }
    argentic_registry(&bytes)
}

fn argentic_registry(bytes: &[u8]) -> Result<HarnessRegistry030> {
    let config = serde_json::from_slice(bytes).map_err(|_| argentic_config_error())?;
    let mut harnesses = HarnessRegistry030::with_codex();
    harnesses.register(Arc::new(ArgenticAdapter030::new(config)?))?;
    Ok(harnesses)
}

pub(crate) async fn observe_argentic(
    context: &HostContext,
    document: &Value,
    digest: &str,
    scope: &Value,
    read_only: bool,
    registry: &mut Value,
) -> Result<()> {
    if let Some(adapter) = context.harnesses().get(ARGENTIC) {
        let location = scope["documentLocation"]
            .as_str()
            .map(url::Url::parse)
            .transpose()
            .map_err(|_| failure("CORRELATION", "scope", "Invalid document location"))?;
        adapter.validate_document(document, location.as_ref())?;
        let observed = adapter.observe(context, scope, read_only).await?;
        adapter.validate_observation(document, scope, &observed)?;
        let (harness, agents) = argentic_runtime::capture::observed_registry(
            document,
            digest,
            scope,
            adapter.id(),
            adapter.adapter_id(),
            &observed,
        )?;
        registry["modules"]
            .as_array_mut()
            .expect("registry modules")
            .push(json!({"harness": adapter.id(), "moduleJson": adapter.module_json()}));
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

struct MacroPolicy {
    manager: ConfigManager,
    mcp_ceiling: Option<serde_json::Value>,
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
            // Keep later agent work within the ceiling shown at archive consent.
            if let Some(expected) = &self.mcp_ceiling {
                if &serde_json::to_value(lease.permissions())? != expected {
                    return Err(failure(
                        "CAPTURE_CHANGED",
                        "policy",
                        "The approved MCP ceiling changed since launch",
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
        self.engine_context_with_mcp_ceiling(None)
    }

    pub(crate) fn engine_context_with_mcp_ceiling(
        &self,
        mcp_ceiling: Option<serde_json::Value>,
    ) -> HostContext {
        let context = HostContext::new(
            self.root().to_owned(),
            Arc::new(MacroPolicy {
                manager: self.clone(),
                mcp_ceiling,
            }),
        )
        .with_network(Arc::new(MacroContentNetwork));
        match std::env::var_os("ARGENTIC_CODEX_AUTH_FILE") {
            Some(path) => context.with_codex_auth_file(path.into()),
            None => context,
        }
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
            let result = crate::commands::web_search::fetch_content_with_admission(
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
              "baseUrl":"http://127.0.0.1:1234/v1","models":["test-model"]}},
            "defaultModel":"local/test-model"
        }"#;
        let temp = tempfile::tempdir().unwrap();
        let manager = ConfigManager::initialize(temp.path().join("config"))
            .await
            .unwrap();
        let harnesses = argentic_registry(config).unwrap();
        let context = manager.engine_context().with_harnesses(harnesses.clone());
        let document = json!({
            "contract":"agsdl-0.4.0","id":"read",
            "agents":{"worker":{"harness":"argentic","permissions":"read-only"}},
            "flow":{"entry":"run","steps":{"run":{"type":"agent","agent":"worker","prompt":"Read."}}}
        });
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
            &mut registry,
        )
        .await
        .unwrap();
        assert_eq!(registry["harnesses"][0]["harness"], "argentic");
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
        assert_eq!(plan.agents[0].model_name, "local/test-model");
    }
}
