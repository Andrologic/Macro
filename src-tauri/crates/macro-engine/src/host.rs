use crate::Space;
use argentic_runtime::{
    content_network::ContentNetwork,
    harness::ArgenticAdapter030,
    host::{HostContext, PolicySource},
    persistence::Result,
};
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

/// Permissions captured at launch that later work must still match.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PolicyCapture {
    /// Host permission ceiling captured for the run.
    pub ceiling: Option<Value>,
    /// Call permissions captured for a recovered run.
    pub call_permissions: Option<Value>,
}

/// Transient notice for the host. Run state stays in the engine's journal.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum HostEvent {
    /// The list of pending private access requests changed.
    PrivateAccessChanged,
}

/// Destination of the events of one space.
pub trait EventSink: Send + Sync {
    /// Deliver a notice without blocking. It may be lost and must carry no secret.
    fn publish(&self, event: HostEvent);

    /// Whether someone can currently answer a private access request.
    /// Hosts without an interface keep the default and never wait for an answer.
    fn can_request_private_access(&self) -> bool {
        false
    }
}

/// Services supplied by Macro Desktop or Macro Server to the shared launch.
///
/// One host serves one space. Every service is explicit so that a missing one
/// is an error rather than a fallback to the machine's own accounts.
pub trait EngineHost: Send + Sync {
    /// Borrow the only space served by this host.
    fn space(&self) -> &Space;

    /// Supply approved permissions and refuse any that differ from `capture`.
    fn policy(&self, capture: PolicyCapture) -> Arc<dyn PolicySource>;

    /// Load model access for the Argentic harness. The launch calls this only
    /// when a reachable agent needs it.
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>>;

    /// Supply the transport that applies the host's network rules.
    fn network(&self) -> Arc<dyn ContentNetwork>;

    /// Supply the destination of events for this space.
    fn events(&self) -> Arc<dyn EventSink>;

    /// Existing Codex sign-in explicitly made available to this space.
    fn codex_auth_file(&self) -> Option<PathBuf> {
        None
    }
}

/// Build the Argentic context shared by every host. The launch then adds the
/// harnesses and MCP access that depend on the selected version.
pub fn host_context(host: &dyn EngineHost, capture: PolicyCapture) -> HostContext {
    capture.into_context(
        host.space().engine_root().as_path().to_owned(),
        |capture| host.policy(capture),
        host.network(),
        host.codex_auth_file(),
    )
}

impl PolicyCapture {
    /// Bind the captured permissions to the host's live policy and explicit
    /// services. Desktop also uses this for linked runs without an archive space.
    pub fn into_context(
        self,
        root: PathBuf,
        policy: impl FnOnce(Self) -> Arc<dyn PolicySource>,
        network: Arc<dyn ContentNetwork>,
        codex_auth_file: Option<PathBuf>,
    ) -> HostContext {
        let context = HostContext::new(root, policy(self)).with_network(network);
        match codex_auth_file {
            Some(path) => context.with_codex_auth_file(path),
            None => context,
        }
    }
}
