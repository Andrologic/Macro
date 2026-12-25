//! Real MCP question, shared by the control tests and the local relay rehearsal.
//!
//! `Launches` keeps its engine private and only reaches public addresses over HTTPS.
//! This host therefore starts its own run in the database of the space,
//! with the public interfaces of Argentic only. Argentic opens the question,
//! compiles its schema and validates the answer. Nothing is seeded in its journal.
use argentic_runtime::{
    api::{HumanAnswer030, HumanSubmission, HumanSubmissionReceipt, StreamTasks},
    host::{
        ActionPolicyLease, ActionPolicySource, HostContext, HostPolicyLease, PolicyFuture,
        PolicySource, ProjectPolicyLease, ProjectToolPolicy,
    },
    permissions::{Preset, RequestedPermissions},
    persistence::{
        dto::{EngineSourceOwner, EngineSourceRevision},
        public030::HumanScope030,
        start030::StartCapture030,
        Result,
    },
    source::OpenedSource,
    Engine,
};
use macro_engine::{
    scope_for, seal_snapshot, Admission, ArchiveStart, RegistryInputs, VersionInput,
};
use serde_json::{json, Value};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

pub const QUESTION: &str = "Quel jour ?";
const PROJECT: &str = "macro-server:mcp-question";
const SERVER: &str = "calendar";
const TOOL: &str = "choose_day";
const LIMIT: Duration = Duration::from_secs(15);

/// Loopback MCP server whose only tool asks for a day before it answers.
pub struct QuestionServer {
    url: String,
    received: Arc<Mutex<Vec<(String, Value)>>>,
}

impl QuestionServer {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(Vec::new()));
        let seen = received.clone();
        std::thread::spawn(move || {
            let (answered, answer) = mpsc::channel();
            let answer = Arc::new(Mutex::new(answer));
            for stream in listener.incoming() {
                let (seen, answered, answer) = (seen.clone(), answered.clone(), answer.clone());
                // The call stays open while the answer arrives on another connection.
                std::thread::spawn(move || serve(stream.unwrap(), &seen, &answered, &answer));
            }
        });
        Self { url, received }
    }

    fn received(&self, kind: &str) -> Vec<Value> {
        let received = self.received.lock().unwrap();
        let of_kind = received.iter().filter(|(found, _)| found == kind);
        of_kind.map(|(_, message)| message.clone()).collect()
    }

    /// Answers to the question, as they arrived.
    pub fn answers(&self) -> Vec<Value> {
        self.received("answer")
    }

    pub fn calls(&self) -> usize {
        self.received("tools/call").len()
    }
}

fn serve(
    mut stream: TcpStream,
    seen: &Mutex<Vec<(String, Value)>>,
    answered: &mpsc::Sender<()>,
    answer: &Mutex<mpsc::Receiver<()>>,
) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let is_post = line.starts_with("POST ");
    let mut length = 0;
    loop {
        line.clear();
        if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
        }
    }
    if !is_post {
        // No optional listening stream.
        return reply(&mut stream, "405 Method Not Allowed", None);
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let message: Value = serde_json::from_slice(&body).unwrap();
    let kind = message["method"].as_str().unwrap_or("answer").to_owned();
    seen.lock().unwrap().push((kind.clone(), message.clone()));
    let result = |result: Value| json!({ "jsonrpc": "2.0", "id": message["id"], "result": result });
    match kind.as_str() {
        "initialize" => {
            let answer = result(json!({
                "protocolVersion": "2025-11-25", "capabilities": { "tools": {} },
                "serverInfo": { "name": "synthetic-calendar", "version": "1" },
            }));
            reply(&mut stream, "200 OK", Some(answer));
        }
        "tools/call" => {
            write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n"
            )
            .unwrap();
            let question = json!({
                "jsonrpc": "2.0", "id": "question-day", "method": "elicitation/create",
                "params": { "message": QUESTION, "requestedSchema": {
                    "type": "object", "required": ["day"],
                    "properties": { "day": { "type": "string", "minLength": 3 } },
                }},
            });
            write!(stream, "data: {question}\n\n").unwrap();
            // A stopped run closes the connection and never answers.
            if answer.lock().unwrap().recv_timeout(LIMIT * 2).is_ok() {
                let done = result(json!({
                    "content": [{ "type": "text", "text": "Day recorded" }], "isError": false,
                }));
                let _ = write!(stream, "data: {done}\n\n");
            }
        }
        "answer" => {
            reply(&mut stream, "202 Accepted", None);
            let _ = answered.send(());
        }
        _ => reply(&mut stream, "202 Accepted", None),
    }
}

fn reply(stream: &mut TcpStream, status: &str, body: Option<Value>) {
    let body = body.map(|body| body.to_string()).unwrap_or_default();
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\
         connection: close\r\n\r\n{body}",
        body.len()
    );
}

/// Same ceiling for the host and the project. Only the whole preset opens the folder.
#[derive(Clone)]
struct CallPolicy(RequestedPermissions);

impl CallPolicy {
    fn read_only(&self) -> bool {
        !matches!(self.0, RequestedPermissions::Preset(Preset::Workspace))
    }
}

impl PolicySource for CallPolicy {
    fn lock_project<'a>(&'a self, _: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async {
            let tools = ProjectToolPolicy {
                read_only: self.read_only(),
            };
            Ok(ProjectPolicyLease::new(tools, self.0.clone(), ()))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async { Ok(HostPolicyLease::new(self.0.clone(), "synthetic".into(), ())) })
    }
}

impl ActionPolicySource for CallPolicy {
    fn lock_current<'a>(
        &'a self,
        _: &'a StartCapture030,
        _: &'a Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async { Ok(ActionPolicyLease::new(false, ())) })
    }
}

fn workspace() -> RequestedPermissions {
    RequestedPermissions::Preset(Preset::Workspace)
}

/// Read-only ceiling with these rules, as `Launches` gives it.
fn read_only(rules: &Value) -> RequestedPermissions {
    let ceiling = json!({ "preset": "read-only", "reviewer": "person", "rules": rules });
    serde_json::from_value(ceiling).unwrap()
}

#[allow(dead_code, reason = "not every test target checks this dependency")]
pub fn rule(pattern: &str, effect: &str) -> Value {
    json!({ "action": "mcp", "match": pattern, "effect": effect })
}

/// Attach the run to an existing deployment, so that the space lists it. The
/// version of this deployment is not the one that runs.
struct Attached<'a> {
    deployment: &'a str,
    folder: &'a Path,
    snapshot: &'a str,
}

impl Admission for Attached<'_> {
    async fn bind(&self, db: &mut SqliteConnection, capture: &StartCapture030) -> Result<()> {
        let run = &capture.identity.system_start_id;
        sqlx::query(
            "INSERT INTO architect_launch_runs
             (system_id, blueprint_id, number, retained_snapshot_id, working_folder,
              owns_working_folder, configuration_json)
             SELECT ?, r.blueprint_id, r.number, ?, ?, 0, '{}'
             FROM server_deployments d JOIN server_deployment_revisions r
               ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
             WHERE d.deployment_id = ?",
        )
        .bind(run)
        .bind(self.snapshot)
        .bind(self.folder.to_str())
        .bind(self.deployment)
        .execute(&mut *db)
        .await?;
        sqlx::query(
            "INSERT INTO server_runs (system_id, deployment_id, revision, started_at_ms)
             SELECT ?, d.deployment_id, d.active_revision,
                    (SELECT coalesce(max(started_at_ms), 0) + 1 FROM server_runs)
             FROM server_deployments d WHERE d.deployment_id = ?",
        )
        .bind(run)
        .bind(self.deployment)
        .execute(db)
        .await?;
        Ok(())
    }
}

/// Run that waits for the answer to its question, with the engine that owns it.
pub struct QuestionRun {
    pub system_id: String,
    engine: Engine,
    tasks: StreamTasks,
    pool: SqlitePool,
    source: EngineSourceRevision,
    root: tempfile::TempDir,
}

impl QuestionRun {
    /// Start the run and wait until Argentic has opened the question.
    pub async fn open(pool: &SqlitePool, deployment: &str, server: &QuestionServer) -> Self {
        let run = Self::start(pool, deployment, server, workspace()).await;
        run.asked().await;
        run
    }

    async fn asked(&self) {
        tokio::time::timeout(LIMIT, async {
            while self.pending().await.is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Argentic did not open the MCP question");
    }

    /// Start the run under these permissions of the host.
    async fn start(
        pool: &SqlitePool,
        deployment: &str,
        server: &QuestionServer,
        permissions: RequestedPermissions,
    ) -> Self {
        let root = tempfile::tempdir().unwrap();
        let [project, data, folder] = ["project", "data", "work"].map(|name| {
            let path = root.path().join(name);
            fs::create_dir(&path).unwrap();
            path.canonicalize().unwrap()
        });
        let document = json!({
            "projectFormat": "agsdl-project-2", "contract": "agsdl-0.5.0", "id": "mcp-question",
            "agents": {},
            "mcpServers": { (SERVER): { "url": server.url } },
            "flow": { "entry": "ask", "steps": { "ask": {
                "type": "call", "mcp": { "server": SERVER, "tool": TOOL },
            }}},
        });
        fs::write(project.join("agsdl.json"), document.to_string()).unwrap();
        let archive = OpenedSource::open_path(&project).unwrap();
        let source = EngineSourceRevision {
            owner: EngineSourceOwner {
                project_id: PROJECT.into(),
                plan_id: "mcp-question".into(),
                branch: "versions".into(),
            },
            revision: "1".into(),
            source_sha256: archive.source_sha256(),
        };
        // Consent for this server only, without any secret.
        let (approved, url) = (source.clone(), server.url.clone());
        let context = HostContext::new(data, Arc::new(CallPolicy(permissions.clone())))
            .with_mcp_http(Arc::new(move |source, name, asked, addresses, secrets| {
                (*source == approved
                    && name == SERVER
                    && asked.as_str() == url
                    && addresses.iter().all(|address| address.ip().is_loopback())
                    && secrets.is_empty())
                .then(BTreeMap::new)
            }));
        let (engine, tasks) = (Engine::new(), StreamTasks::default());
        let version = VersionInput {
            archive: &archive,
            source: source.clone(),
        };
        let request = version.request(Some("{}".into()));
        let ceiling = context.lock_agsdl_host_permissions().await.unwrap();
        let policy = context.lock_execution_tools(PROJECT).await.unwrap();
        let session = engine.begin_start().await.unwrap();
        let root_scope = scope_for(&folder, &source.owner).unwrap();
        let mut scope = root_scope.clone();
        let retained = archive.retain(context.root()).unwrap();
        retained.bind_scope(&mut scope).unwrap();
        seal_snapshot(retained.resource_root(), &folder).unwrap();
        let inputs = RegistryInputs {
            scope: &scope,
            call_permissions: &json!({
                "mode": "Implement", "readOnly": CallPolicy(permissions.clone()).read_only(), "allowedToolIds": [],
                "riskLevel": "strict", "agsdlHostPermissions": permissions,
            }),
            observed: None,
            model_overrides: &Default::default(),
            linux_commands: false,
            local_mcp_supported: false,
        };
        let catalogue = json!({
            "catalogue": { "revision": "synthetic", "models": [], "unavailableProviders": [] },
            "providers": [],
        });
        let material = version
            .compile(
                &engine,
                &context,
                &request,
                inputs,
                catalogue,
                permissions.clone(),
            )
            .await
            .unwrap();
        let start = ArchiveStart {
            capture: version
                .capture(&material, &request, session.generation(), None)
                .unwrap(),
            session: &session,
            root_scope: &root_scope,
            folder: &folder,
            admission: Attached {
                deployment,
                folder: &folder,
                snapshot: scope["projectSnapshot"].as_str().unwrap(),
            },
        };
        let started = start
            .launch(
                pool,
                &request,
                context.clone(),
                tasks.clone(),
                Arc::new(CallPolicy(permissions.clone())),
                (ceiling, policy),
            )
            .await
            .unwrap();
        drop(session);
        Self {
            system_id: started.capture.identity.system_start_id,
            engine,
            tasks,
            pool: pool.clone(),
            source,
            root,
        }
    }

    /// Argentic makes no direct call without a rule for this very tool: it sends
    /// nothing at all, not even to open a session.
    #[allow(dead_code, reason = "not every test target checks this dependency")]
    pub async fn refused(
        pool: &SqlitePool,
        deployment: &str,
        server: &QuestionServer,
        rules: Value,
    ) {
        let run = Self::start(pool, deployment, server, read_only(&rules)).await;
        assert_ne!(run.verdict().await, "succeeded", "{rules}");
        assert!(run.pending().await.is_none());
        assert!(server.received.lock().unwrap().is_empty(), "{rules}");
        run.close().await;
    }

    /// With the policy of `Launches`, read-only with this very tool allowed, the call
    /// leaves and its question gets one answer.
    #[allow(dead_code, reason = "not every test target checks this dependency")]
    pub async fn accepted(pool: &SqlitePool, deployment: &str, server: &QuestionServer) {
        let rules = json!([rule(&format!("{SERVER}/{TOOL}"), "allow")]);
        let run = Self::start(pool, deployment, server, read_only(&rules)).await;
        run.asked().await;
        run.refuse_invalid().await;
        run.answer("operation-exact", "Lundi").await.unwrap();
        run.check_accepted(server, "Lundi").await;
        run.close().await;
    }

    /// Identifier and revision of the question while nobody answered.
    async fn pending(&self) -> Option<(String, String)> {
        sqlx::query_as(
            "SELECT request_id, revision FROM engine_flow030_human_requests
             WHERE system_id = ? AND kind = 'question' AND resolution_json IS NULL",
        )
        .bind(&self.system_id)
        .fetch_optional(&self.pool)
        .await
        .unwrap()
    }

    /// Submit a text for the only field, as `SpaceControls` translates it. The
    /// validator that Argentic attached to the question decides.
    pub async fn answer(&self, operation: &str, day: &str) -> Result<HumanSubmissionReceipt> {
        let (request_id, expected_revision) = self.pending().await.expect("no open question");
        let answer = json!({ "action": "accept", "content": { "day": day } });
        let submission = HumanSubmission {
            scope: HumanScope030 {
                system_start_id: self.system_id.clone(),
                source: self.source.clone(),
            },
            request_id,
            expected_revision,
            answer_id: Some(operation.into()),
            answer: HumanAnswer030::Question {
                answer_json: answer.to_string(),
            },
        };
        self.engine.submit_person(&self.pool, submission).await
    }

    /// An answer that breaks the schema is refused, and the question stays open.
    pub async fn refuse_invalid(&self) {
        let before = self.pending().await;
        let refused = self.answer("operation-too-short", "Lu").await;
        let error = refused.err().expect("the validator accepted a short text");
        assert_eq!(error.code, "INPUT_CONSTRAINT", "{error:?}");
        assert_eq!(error.pointer, "answer/content/day");
        assert!(error.message.ends_with("minLength"), "{error:?}");
        assert_eq!(self.pending().await, before);
        assert_eq!(self.submissions().await, 0);
    }

    pub async fn submissions(&self) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM engine_flow030_human_submissions WHERE system_id = ?",
        )
        .bind(&self.system_id)
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    async fn verdict(&self) -> String {
        tokio::time::timeout(LIMIT, async {
            loop {
                let verdict: Option<String> = sqlx::query_scalar(
                    "SELECT state_json ->> '$.verdict' FROM engine_flow030_runs
                     WHERE system_id = ?",
                )
                .bind(&self.system_id)
                .fetch_one(&self.pool)
                .await
                .unwrap();
                if let Some(verdict) = verdict {
                    break verdict;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the run did not end")
    }

    /// The server got this answer once, and its result ended the run.
    pub async fn check_accepted(&self, server: &QuestionServer, day: &str) {
        let verdict = self.verdict().await;
        assert_eq!(verdict, "succeeded");
        let expected = json!({ "action": "accept", "content": { "day": day } });
        let answers = server.answers();
        assert_eq!(answers.len(), 1, "{answers:?}");
        assert_eq!(answers[0]["id"], "question-day");
        assert_eq!(answers[0]["result"], expected);
        assert_eq!(server.calls(), 1);
        assert_eq!(self.submissions().await, 1);
    }

    /// Release the engine before the space closes its database.
    pub async fn close(&self) {
        self.engine
            .prepare_shutdown(&self.pool, &self.tasks, &[])
            .await
            .unwrap();
    }
}

impl Drop for QuestionRun {
    /// The retained copy is read-only, which prevents its removal.
    fn drop(&mut self) {
        fn unseal(path: &Path) {
            if path.symlink_metadata().is_ok_and(|found| found.is_dir()) {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
                for child in fs::read_dir(path).into_iter().flatten().flatten() {
                    unseal(&child.path());
                }
            }
        }
        unseal(self.root.path());
    }
}
