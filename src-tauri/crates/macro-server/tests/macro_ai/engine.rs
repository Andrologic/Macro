//! Test-only host that runs Argentic in a guest space. The planner, the host
//! policy, the engine, its journal and [`MacroAi`] are real.
//!
//! [`Launches`] refuses guests, and this host does not change that. It only
//! records the end of the runs here. This host reads its archive from memory and
//! checks neither the plan, nor the rights, nor the policy after the commit.
//!
//! Argentic only speaks HTTP to a model. A [`Bridge`] on the loopback therefore
//! turns each of its requests into one [`MacroAi::call`]. It has no other way out.
use super::https::Local;
use super::*;
use argentic_runtime::{
    api::StreamTasks,
    content_io::file_helper,
    content_network::{ContentNetwork, UnavailableNetwork},
    harness::{ArgenticAdapter030, HarnessRegistry030, ProviderCredentials030},
    host::{
        ActionPolicyLease, ActionPolicySource, HostPolicyLease, PolicyFuture, PolicySource,
        ProjectPolicyLease, ProjectToolPolicy,
    },
    permissions::{
        evaluate_requested, normalize_requested, Action, ActionRequest, Effect, PathContext,
        Preset, RequestedPermissions,
    },
    persistence::{
        dto::{EngineFailure, EngineSourceOwner, EngineSourceRevision},
        failure,
        start030::StartCapture030,
    },
    Engine,
};
use macro_engine::{
    encode_run_input, host_context,
    inspection::open_version,
    schedule::{authorize_departure, DepartureLauncher, ObservedClock, Occurrence},
    scope_for, seal_snapshot, Admission, ArchiveStart, EngineHost, EventSink, HostEvent,
    PolicyCapture, RegistryInputs, Space, VersionInput,
};
use macro_server::{
    deployment::{ApprovedModel, LaunchRequest, Launches, ModelAccess},
    policy::PolicyGate,
    recovery::StartupReport,
    schedule::Schedules,
};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::Value;
use sqlx::SqliteConnection;
use std::{future::Future, path::PathBuf, pin::Pin, sync::OnceLock};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use zeroize::Zeroizing;

type EngineResult<T> = argentic_runtime::persistence::Result<T>;

const PROJECT_ID: &str = "macro:architect-archive";
/// Synthetic bound of one model request, in the unit of the limit.
const MAXIMUM: u64 = 3;
const MAX_BODY: usize = 256 * 1024;

/// The engine reads an archive by running its own executable again. The test
/// harness owns `main`, so this hands over to the actual server binary.
#[used]
#[link_section = ".init_array"]
static READ_CONTENT: extern "C" fn() = {
    extern "C" fn read_content() {
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        if args
            .first()
            .is_some_and(|first| first == file_helper::HELPER_ARGUMENT)
        {
            use std::os::unix::process::CommandExt;
            let _ = Process::new(env!("CARGO_BIN_EXE_macro-server"))
                .args(args)
                .exec();
            std::process::exit(1);
        }
    }
    read_content
};

/// Units of one model request, or the code of its refusal.
pub(super) type Exchange = Result<Option<u64>, &'static str>;

/// Model endpoint of one run, on the loopback and behind a random token.
struct Bridge {
    base_url: String,
    token: String,
    /// Run admitted by the transaction. Nothing is sent before it is known.
    run: Arc<OnceLock<String>>,
    task: JoinHandle<()>,
}

impl Bridge {
    async fn start(
        ai: Arc<MacroAi<Local, TestClock>>,
        exchanges: Arc<Mutex<Vec<Exchange>>>,
    ) -> Self {
        let mut token = [0; 32];
        SystemRandom::new().fill(&mut token).unwrap();
        let token = sha256_hex(&token);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let run = Arc::new(OnceLock::new());
        let (expected, admitted) = (format!("Bearer {token}"), run.clone());
        let task = tokio::spawn(async move {
            for number in 1.. {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let Some(body) = read_request(&mut stream, &expected).await else {
                    respond(&mut stream, "403 Forbidden", b"{}").await;
                    continue;
                };
                let run: &String = admitted.get().expect("a request of an admitted run");
                let request = CallRequest {
                    call_id: format!("{run}/{number}"),
                    system_id: run.clone(),
                    maximum_units: MAXIMUM,
                    body,
                };
                let (exchange, status, body) = match ai.call(request).await {
                    Ok(CallOutcome::Answered { body, units }) => (Ok(units), "200 OK", body),
                    Ok(CallOutcome::Replayed(_)) => panic!("each request has its own call"),
                    // Final for Argentic, which would repeat a server error.
                    Err(error) => {
                        let body = json!({ "error": { "message": error.code() } });
                        let body = body.to_string().into_bytes();
                        (Err(error.code()), "403 Forbidden", body)
                    }
                };
                exchanges.lock().unwrap().push(exchange);
                respond(&mut stream, status, &body).await;
            }
        });
        Self {
            base_url,
            token,
            run,
            task,
        }
    }
}

/// Body of an authorized Chat Completions request.
async fn read_request(stream: &mut BufReader<TcpStream>, expected: &str) -> Option<Vec<u8>> {
    let mut line = String::new();
    stream.read_line(&mut line).await.ok()?;
    let mut valid = line.starts_with("POST /v1/chat/completions ");
    let (mut authorized, mut length) = (false, 0);
    loop {
        line.clear();
        stream.read_line(&mut line).await.ok()?;
        let Some((name, value)) = line.trim_end().split_once(':') else {
            break;
        };
        match name.to_ascii_lowercase().as_str() {
            "authorization" => authorized = value.trim() == expected,
            "content-length" => length = value.trim().parse().ok()?,
            _ => {}
        }
    }
    valid &= authorized && length <= MAX_BODY;
    if !valid {
        return None;
    }
    let mut body = vec![0; length];
    stream.read_exact(&mut body).await.ok()?;
    Some(body)
}

/// The reader may have left, for instance after a stop.
async fn respond(stream: &mut BufReader<TcpStream>, status: &str, body: &[u8]) {
    let kind = if status.starts_with("200") {
        "text/event-stream"
    } else {
        "application/json"
    };
    let head = format!(
        "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\
         connection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

/// Key of the bridge, never read from the environment.
struct BridgeKey(String);

impl ProviderCredentials030 for BridgeKey {
    fn credential<'a>(
        &'a self,
        _: &'a str,
        _: &'a reqwest::Url,
    ) -> Pin<Box<dyn Future<Output = Option<Zeroizing<String>>> + Send + 'a>> {
        Box::pin(async { Some(Zeroizing::new(self.0.clone())) })
    }
}

fn ceiling() -> RequestedPermissions {
    RequestedPermissions::Preset(Preset::ReadOnly)
}

fn refused(error: macro_server::policy::AdmissionError) -> EngineFailure {
    failure(error.code(), "policy", "The departure is refused")
}

/// Read-only runs under the policy of the host, read again for each work.
#[derive(Clone)]
struct ReadOnly(Arc<PolicyGate>);

impl PolicySource for ReadOnly {
    fn lock_project<'a>(&'a self, _: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async {
            self.0.storage().map_err(refused)?;
            let tools = ProjectToolPolicy { read_only: true };
            Ok(ProjectPolicyLease::new(tools, ceiling(), ()))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async {
            self.0.storage().map_err(refused)?;
            Ok(HostPolicyLease::new(ceiling(), "test-read-only".into(), ()))
        })
    }
}

/// Same rule as the personal spaces: reads inside the folder of the run only.
struct ReadActions {
    gate: Arc<PolicyGate>,
    folder: PathBuf,
}

impl ActionPolicySource for ReadActions {
    fn lock_current<'a>(
        &'a self,
        _: &'a StartCapture030,
        payload: &'a Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async {
            self.gate.storage().map_err(refused)?;
            let paths = PathContext {
                workspace: self.folder.clone(),
                home: self.folder.clone(),
            };
            let policy = normalize_requested(ceiling(), paths).unwrap();
            let native = &payload["nativeRequest"];
            if native["method"] != "argentic/tool/requestApproval" {
                return Ok(ActionPolicyLease::new(false, ()));
            }
            let requests: Vec<ActionRequest> =
                serde_json::from_value(native["params"]["actions"].clone())?;
            let allowed = !requests.is_empty()
                && requests.iter().all(|request| {
                    request.action() == Action::Read
                        && evaluate_requested(&policy, request) == Ok(Effect::Allow)
                });
            Ok(ActionPolicyLease::new(allowed, ()).with_argentic_policy(policy, true))
        })
    }
}

struct GuestHost {
    space: Space,
    policy: ReadOnly,
    adapter: Arc<ArgenticAdapter030>,
}

impl EngineHost for GuestHost {
    fn space(&self) -> &Space {
        &self.space
    }
    fn policy(&self, _: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(self.policy.clone())
    }
    fn argentic_adapter(&self) -> EngineResult<Arc<ArgenticAdapter030>> {
        Ok(self.adapter.clone())
    }
    fn network(&self) -> Arc<dyn ContentNetwork> {
        Arc::new(UnavailableNetwork)
    }
    fn events(&self) -> Arc<dyn EventSink> {
        Arc::new(NoInterface)
    }
}

struct NoInterface;

impl EventSink for NoInterface {
    fn publish(&self, _: HostEvent) {}
}

/// A guest has no personal model.
struct NoModels;

impl ModelAccess for NoModels {
    fn declarations(&self) -> EngineResult<Vec<ProviderDeclaration>> {
        Ok(Vec::new())
    }
    fn default_model(&self) -> EngineResult<Option<String>> {
        Ok(None)
    }
    fn adapter(&self, _: &[ApprovedModel]) -> EngineResult<Arc<ArgenticAdapter030>> {
        panic!("no personal model may be used")
    }
}

/// Engine of one guest space, for the life of one simulated process.
pub(super) struct GuestEngine {
    store: Arc<SpaceStore>,
    ai: Arc<MacroAi<Local, TestClock>>,
    engine: Engine,
    tasks: StreamTasks,
    gate: Arc<PolicyGate>,
    /// Production launcher, which records the end of the runs.
    launches: Arc<Launches<NoModels, TestClock>>,
    /// Value of the run input.
    orders: u32,
    bridges: Mutex<Vec<JoinHandle<()>>>,
    exchanges: Arc<Mutex<Vec<Exchange>>>,
}

impl GuestEngine {
    /// `orders` is the input of every run. No run may remain from before.
    pub async fn open(
        store: &Arc<SpaceStore>,
        ai: &Arc<MacroAi<Local, TestClock>>,
        clock: &TestClock,
        orders: u32,
    ) -> Arc<Self> {
        let (launches, report) =
            Launches::open(store.clone(), NoModels, clock.clone(), Default::default())
                .await
                .unwrap();
        assert_eq!(report, StartupReport::default());
        Arc::new(Self {
            store: store.clone(),
            ai: ai.clone(),
            engine: Engine::new(),
            tasks: StreamTasks::default(),
            gate: Arc::new(PolicyGate::new(store.space()).unwrap()),
            launches,
            orders,
            bridges: Mutex::default(),
            exchanges: Arc::default(),
        })
    }

    /// The launcher of the product still refuses this space.
    pub async fn product_refusal(&self) -> String {
        let request = LaunchRequest {
            operation_id: "operation-product".into(),
            actor_id: "synthetic-operator".into(),
            deployment_id: "deployment".into(),
            revision: 1,
        };
        self.launches.launch(request).await.unwrap_err().code
    }

    /// Wait until the journal of the engine closes every run.
    pub async fn finished(&self) {
        for _ in 0..3000 {
            self.launches.settle_runs().await.unwrap();
            let open: i64 =
                sqlx::query_scalar("SELECT count(*) FROM server_runs WHERE ended_at_ms IS NULL")
                    .fetch_one(self.store.pool())
                    .await
                    .unwrap();
            if open == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the run did not end");
    }

    /// Model requests of Argentic since the last reading.
    pub fn exchanges(&self) -> Vec<Exchange> {
        std::mem::take(&mut self.exchanges.lock().unwrap())
    }

    pub async fn close(self: Arc<Self>) {
        let this = Arc::into_inner(self).expect("no departure in progress");
        let pool = this.store.pool();
        let owned = this.engine.shutdown_active_runs(pool).await.unwrap();
        this.engine
            .prepare_shutdown(pool, &this.tasks, &owned)
            .await
            .unwrap();
        for bridge in this.bridges.into_inner().unwrap() {
            // A bridge only ends by itself if it failed.
            assert!(!bridge.is_finished());
            bridge.abort();
            let _ = bridge.await;
        }
    }

    async fn start(&self, occurrence: &Occurrence, clock: &ObservedClock) -> EngineResult<()> {
        let bytes = report::archive();
        let archive = open_version(&bytes).unwrap();
        let source = EngineSourceRevision {
            owner: EngineSourceOwner {
                project_id: PROJECT_ID.into(),
                plan_id: "blueprint".into(),
                branch: "versions".into(),
            },
            revision: "1".into(),
            source_sha256: archive.source_sha256(),
        };
        let bridge = Bridge::start(self.ai.clone(), self.exchanges.clone()).await;
        self.bridges.lock().unwrap().push(bridge.task);
        let config = json!({ "providers": { "demo": {
            "protocol": "chat-completions", "baseUrl": bridge.base_url, "models": ["model"],
        }}});
        let adapter = Arc::new(ArgenticAdapter030::with_credentials(
            serde_json::from_value(config).unwrap(),
            Arc::new(BridgeKey(bridge.token)),
        )?);
        let host = GuestHost {
            space: self.store.space().engine_space().unwrap(),
            policy: ReadOnly(self.gate.clone()),
            adapter: adapter.clone(),
        };
        let mut harnesses = HarnessRegistry030::default();
        harnesses.register(adapter)?;
        let context = host_context(&host, PolicyCapture::default()).with_harnesses(harnesses);

        let document: Value = serde_json::from_str(archive.authored_json())?;
        let input = VersionInput {
            archive: &archive,
            source: source.clone(),
        };
        let request = input.request(encode_run_input(
            &document["flow"]["input"],
            None,
            Some(&json!({ "orders": self.orders })),
        )?);
        let host_lease = context.lock_agsdl_host_permissions().await?;
        let project_lease = context.lock_execution_tools(PROJECT_ID).await?;
        let call_permissions = json!({
            "mode": "Implement", "readOnly": true, "allowedToolIds": [], "riskLevel": "strict",
            "agsdlHostPermissions": project_lease.agsdl_host_permissions,
        });
        let session = self.engine.begin_start().await?;
        let folder = tempfile::Builder::new()
            .prefix("run-")
            .tempdir_in(host.space.root().as_path())
            .unwrap()
            .keep();
        let root_scope = scope_for(&folder, &source.owner)?;
        let mut scope = root_scope.clone();
        let retained = archive.retain(context.root())?;
        retained.bind_scope(&mut scope)?;
        seal_snapshot(retained.resource_root(), &folder)?;
        let inputs = RegistryInputs {
            scope: &scope,
            call_permissions: &call_permissions,
            observed: None,
            model_overrides: &Default::default(),
            linux_commands: false,
            local_mcp_supported: false,
        };
        let catalogue = json!({
            "catalogue": { "revision": "macro-server", "models": [], "unavailableProviders": [] },
            "providers": [],
        });
        let permissions = host_lease.permissions().clone();
        let material = input
            .compile(
                &self.engine,
                &context,
                &request,
                inputs,
                catalogue,
                permissions,
            )
            .await?;
        let capture = input.capture(
            &material,
            &request,
            session.generation(),
            Some(json!(ceiling())),
        )?;
        let authority = ArchiveStart {
            session: &session,
            capture,
            root_scope: &root_scope,
            folder: &folder,
            admission: GuestDeparture {
                guest: self,
                occurrence,
                clock,
                source: &source,
                archive_sha256: sha256_hex(&bytes),
                snapshot_id: scope["projectSnapshot"].as_str().unwrap(),
                folder: &folder,
                run: &bridge.run,
            },
        };
        authority
            .launch(
                self.store.pool(),
                &request,
                context,
                self.tasks.clone(),
                Arc::new(ReadActions {
                    gate: self.gate.clone(),
                    folder: folder.clone(),
                }),
                (host_lease, project_lease),
            )
            .await
            .map(|_| ())
    }
}

pub(super) struct EngineLauncher(pub Arc<GuestEngine>);

impl DepartureLauncher for EngineLauncher {
    async fn launch(&self, occurrence: &Occurrence, clock: &ObservedClock) -> EngineResult<()> {
        self.0.start(occurrence, clock).await
    }
}

/// Checks and rows of one departure, in the transaction of the engine.
struct GuestDeparture<'a> {
    guest: &'a GuestEngine,
    occurrence: &'a Occurrence,
    clock: &'a ObservedClock,
    source: &'a EngineSourceRevision,
    archive_sha256: String,
    snapshot_id: &'a str,
    folder: &'a Path,
    run: &'a OnceLock<String>,
}

impl Admission for GuestDeparture<'_> {
    async fn bind(&self, db: &mut SqliteConnection, capture: &StartCapture030) -> EngineResult<()> {
        assert_eq!(&capture.source, self.source);
        let admitted = self.guest.gate.admit(db).await.map_err(refused)?;
        assert_eq!(admitted.policy().kind(), Kind::Guest);
        let schedules = Schedules::new(self.guest.store.clone(), Kind::Guest);
        authorize_departure(&mut schedules.join(db).await?, self.clock, self.occurrence).await?;
        let recorded: String = sqlx::query_scalar("SELECT archive_sha256 FROM architect_versions")
            .fetch_one(&mut *db)
            .await?;
        assert_eq!(recorded, self.archive_sha256);

        let run = &capture.identity.system_start_id;
        sqlx::query(
            "INSERT INTO architect_launch_runs
             (system_id, blueprint_id, number, retained_snapshot_id, working_folder,
              owns_working_folder, configuration_json)
             VALUES (?, 'blueprint', 1, ?, ?, 1, '{}')",
        )
        .bind(run)
        .bind(self.snapshot_id)
        .bind(self.folder.to_str().unwrap())
        .execute(&mut *db)
        .await?;
        sqlx::query("INSERT INTO server_runs VALUES (?, 'deployment', 1, NULL, ?, NULL)")
            .bind(run)
            .bind(self.occurrence.due_at_ms)
            .execute(&mut *db)
            .await?;
        schedules
            .join(db)
            .await?
            .link_run(self.occurrence, run)
            .await?;
        self.run.set(run.clone()).unwrap();
        Ok(())
    }
}

/// The retained copies are read-only, which would prevent their removal.
pub(super) struct Unseal(pub PathBuf);

impl Drop for Unseal {
    fn drop(&mut self) {
        fn unseal(path: &Path) {
            if path.symlink_metadata().is_ok_and(|found| found.is_dir()) {
                set_mode(path, 0o700);
                for child in fs::read_dir(path).unwrap() {
                    unseal(&child.unwrap().path());
                }
            }
        }
        unseal(&self.0);
    }
}
