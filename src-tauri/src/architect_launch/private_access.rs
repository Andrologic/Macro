use super::{mcp::LaunchMcp, VersionInput};
use crate::{
    config::ConfigManager,
    secrets::archive_mcp::{self, ArchiveMcpKey},
};
use argentic_runtime::{
    host::{
        McpHttpAuthorizer, McpHttpSecret, McpPrivateBearer, McpPrivateDecision, McpPrivateHost,
        McpPrivateLease, McpPrivateRequest, PolicyFuture,
    },
    persistence::dto::EngineSourceRevision,
};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
};
use tauri::{Emitter, Manager, State, Webview};
use tokio::sync::oneshot;

const MAIN_WEBVIEW: &str = "main";
const CHANGED: &str = "operate-private-access-changed";

#[derive(Clone, Default)]
pub(crate) struct OperatePrivateAccess(Arc<Mutex<HashMap<String, Pending>>>);

struct Pending {
    request: PrivateAccessPrompt,
    decision: oneshot::Sender<McpPrivateDecision>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PrivateAccessPrompt {
    id: String,
    system_start_id: String,
    source: EngineSourceRevision,
    step: Vec<String>,
    activation_id: String,
    server_id: String,
    tool_name: String,
    destination: String,
}

type Notify = Arc<dyn Fn() + Send + Sync>;

struct OpenPrompt {
    prompts: OperatePrivateAccess,
    id: String,
    changed: Notify,
}

impl Drop for OpenPrompt {
    fn drop(&mut self) {
        self.prompts
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
        (self.changed)();
    }
}

impl OperatePrivateAccess {
    fn open(
        &self,
        request: &McpPrivateRequest,
        changed: Notify,
    ) -> (OpenPrompt, oneshot::Receiver<McpPrivateDecision>) {
        let id = request.request_id.clone();
        let (decision, reply) = oneshot::channel();
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(
            id.clone(),
            Pending {
                request: PrivateAccessPrompt {
                    id: id.clone(),
                    system_start_id: request.system_start_id.clone(),
                    source: request.source.clone(),
                    step: request.step.clone(),
                    activation_id: request.activation_id.clone(),
                    server_id: request.server.clone(),
                    tool_name: request.tool.clone(),
                    destination: request.url.clone(),
                },
                decision,
            },
        );
        (changed)();
        (
            OpenPrompt {
                prompts: self.clone(),
                id,
                changed,
            },
            reply,
        )
    }

    fn list(&self) -> Vec<PrivateAccessPrompt> {
        let mut prompts: Vec<_> = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|pending| pending.request.clone())
            .collect();
        prompts.sort_by(|a, b| a.id.cmp(&b.id));
        prompts
    }

    fn reply(&self, id: &str, value: Option<&str>) -> Result<(), &'static str> {
        let decision = match value {
            None => McpPrivateDecision::Declined,
            Some(value) => McpPrivateDecision::Supplied(
                McpPrivateBearer::from_token(value).ok_or("Invalid private token")?,
            ),
        };
        let pending = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id)
            .ok_or("Private request is closed")?;
        pending
            .decision
            .send(decision)
            .map_err(|_| "Private request is closed")
    }
}

#[tauri::command]
pub(crate) fn operate_private_access_list<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, OperatePrivateAccess>,
) -> Vec<PrivateAccessPrompt> {
    if webview.label() == MAIN_WEBVIEW {
        state.list()
    } else {
        Vec::new()
    }
}

#[tauri::command]
pub(crate) fn operate_private_access_reply<R: tauri::Runtime>(
    webview: Webview<R>,
    state: State<'_, OperatePrivateAccess>,
    id: String,
    value: Option<String>,
) -> Result<(), &'static str> {
    if webview.label() != MAIN_WEBVIEW {
        return Err("Private request is unavailable");
    }
    state.reply(&id, value.as_deref())
}

#[derive(Clone)]
pub(crate) struct ArchivePrivateAccess {
    prompts: OperatePrivateAccess,
    has_owner: Arc<dyn Fn() -> bool + Send + Sync>,
    changed: Notify,
}

impl macro_engine::EventSink for ArchivePrivateAccess {
    fn publish(&self, event: macro_engine::HostEvent) {
        if matches!(event, macro_engine::HostEvent::PrivateAccessChanged) {
            (self.changed)();
        }
    }
    fn can_request_private_access(&self) -> bool {
        (self.has_owner)()
    }
}

pub(super) struct NoInterface;
impl macro_engine::EventSink for NoInterface {
    fn publish(&self, _: macro_engine::HostEvent) {}
}

impl ArchivePrivateAccess {
    pub(crate) fn for_app<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Self {
        let owner = app.clone();
        let notifier = app.clone();
        Self {
            prompts: app.state::<OperatePrivateAccess>().inner().clone(),
            has_owner: Arc::new(move || owner.get_webview(MAIN_WEBVIEW).is_some()),
            changed: Arc::new(move || {
                let _ = notifier.emit_to(MAIN_WEBVIEW, CHANGED, ());
            }),
        }
    }
}

pub(super) struct ArchivePrivateHost {
    manager: ConfigManager,
    revision: u64,
    access: ArchivePrivateAccess,
    events: Arc<dyn macro_engine::EventSink>,
    authorize: Arc<McpHttpAuthorizer>,
    keys: BTreeMap<(String, String), ArchiveMcpKey>,
    system_start_id: String,
}

impl ArchivePrivateHost {
    pub(super) fn new(
        manager: &ConfigManager,
        access: ArchivePrivateAccess,
        events: Arc<dyn macro_engine::EventSink>,
        authorize: Arc<McpHttpAuthorizer>,
        input: &VersionInput,
        launch: &LaunchMcp,
        system_start_id: String,
        revision: u64,
    ) -> super::Result<Self> {
        let mut keys = BTreeMap::new();
        for (server, names) in &launch.secrets {
            for name in names {
                if launch.can_request_secret(server, name) {
                    keys.insert(
                        (server.clone(), name.clone()),
                        input.secret_id(server, name, launch)?,
                    );
                }
            }
        }
        Ok(Self {
            manager: manager.clone(),
            revision,
            access,
            events,
            authorize,
            keys,
            system_start_id,
        })
    }

    fn current(&self, request: &McpPrivateRequest) -> bool {
        self.system_start_id == request.system_start_id
            && self.revision == *self.manager.subscribe_private_mcp_changes().borrow()
            && url::Url::parse(&request.url)
                .ok()
                .and_then(|url| {
                    (self.authorize)(
                        &request.source,
                        &request.server,
                        &url,
                        &request.addresses,
                        std::slice::from_ref(&request.secret_name),
                    )
                })
                .is_some_and(|headers| {
                    matches!(
                        headers.get(&request.secret_name),
                        Some(McpHttpSecret::Bearer)
                    )
                })
    }
}

impl McpPrivateHost for ArchivePrivateHost {
    fn request<'a>(
        &'a self,
        request: &'a McpPrivateRequest,
    ) -> PolicyFuture<'a, McpPrivateDecision> {
        Box::pin(async move {
            let guard = self.manager.lock_private_mcp_authority().await;
            let key = self
                .keys
                .get(&(request.server.clone(), request.secret_name.clone()));
            if !self.current(request)
                || !self.events.can_request_private_access()
                || !key.is_some_and(|key| matches!(archive_mcp::get(key), Ok(None)))
            {
                return Ok(McpPrivateDecision::Unavailable);
            }
            let events = self.events.clone();
            let (_prompt, answer) = self.access.prompts.open(
                request,
                Arc::new(move || events.publish(macro_engine::HostEvent::PrivateAccessChanged)),
            );
            let mut changes = self.manager.subscribe_private_mcp_changes();
            drop(guard);
            // A changed policy closes the visible request even if the person
            // has not yet responded.
            tokio::select! {
                biased;
                _ = changes.changed() => Ok(McpPrivateDecision::Unavailable),
                decision = answer => Ok(decision.unwrap_or(McpPrivateDecision::Unavailable)),
            }
        })
    }

    fn lock_current<'a>(
        &'a self,
        request: &'a McpPrivateRequest,
    ) -> PolicyFuture<'a, Option<McpPrivateLease>> {
        Box::pin(async move {
            let guard = self.manager.lock_private_mcp_authority().await;
            Ok(self.current(request).then(|| McpPrivateLease::new(guard)))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> McpPrivateRequest {
        McpPrivateRequest {
            request_id: "request".into(),
            system_start_id: "system".into(),
            flow_invocation_id: "flow".into(),
            owner_epoch: "epoch".into(),
            generation: "generation".into(),
            source: serde_json::from_value(serde_json::json!({
                "owner": {"projectId":"archive", "planId":"catalogue", "branch":"versions"},
                "revision":"1", "sourceSha256":"a".repeat(64),
            }))
            .unwrap(),
            step: vec!["scan".into()],
            activation_id: "activation".into(),
            effect_id: "effect".into(),
            call_id: "call".into(),
            server: "catalogue".into(),
            tool: "read_status".into(),
            url: "https://example.test/mcp".into(),
            addresses: vec!["127.0.0.1:443".parse().unwrap()],
            secret_name: "TOKEN".into(),
            timeout_ms: 1000,
        }
    }

    #[tokio::test]
    async fn only_main_can_answer_private_requests_with_an_operate_tab_open() {
        let app = tauri::test::mock_app();
        app.manage(OperatePrivateAccess::default());
        let main = tauri::WebviewWindowBuilder::new(&app, MAIN_WEBVIEW, Default::default())
            .build()
            .unwrap();
        let tab = crate::operate_browser::tests::add_tab(main.as_ref());
        let access = ArchivePrivateAccess::for_app(app.handle());
        assert!((access.has_owner)());
        let (_prompt, answer) = access.prompts.open(&fixture(), access.changed.clone());
        assert!(operate_private_access_list(tab.clone(), app.state()).is_empty());
        assert!(operate_private_access_reply(tab, app.state(), "request".into(), None).is_err());
        let owner = app.get_webview(MAIN_WEBVIEW).unwrap();
        let prompts = operate_private_access_list(owner.clone(), app.state());
        assert_eq!(prompts.len(), 1);
        operate_private_access_reply(owner, app.state(), prompts[0].id.clone(), None).unwrap();
        assert!(matches!(answer.await, Ok(McpPrivateDecision::Declined)));
    }

    #[tokio::test]
    async fn private_prompt_is_single_use_and_closes_when_dropped() {
        let queue = OperatePrivateAccess::default();
        let request = fixture();
        let (prompt, answer) = queue.open(&request, Arc::new(|| {}));
        assert_eq!(queue.list().len(), 1);
        assert!(queue.reply("other-request", None).is_err());
        assert!(queue.reply("request", Some("bad\nvalue")).is_err());
        assert_eq!(queue.list().len(), 1);
        queue.reply("request", Some("synthetic-token")).unwrap();
        assert!(matches!(answer.await, Ok(McpPrivateDecision::Supplied(_))));
        assert!(queue.reply("request", None).is_err());
        drop(prompt);

        let (prompt, answer) = queue.open(&request, Arc::new(|| {}));
        drop(prompt);
        assert!(answer.await.is_err());
        assert!(queue.list().is_empty());
        assert!(queue.reply("request", Some("late-token")).is_err());
    }
}
