//! Start of the version that a deployment has in force, from the copy kept by
//! the library of the space.
//!
//! A run starts from a [`LaunchRequest`], or from a deadline reserved by the
//! planner of [`Launches::planner`]. [`Launches::schedule`] creates the schedules
//! that give these deadlines.
//!
//! **Not connected.** No command builds [`Launches`]. The Connect producer only
//! reaches [`Launches::handle_schedule`], [`Launches::handle_launch`] and
//! [`Launches::handle_control`] through services that no host injects, nothing runs
//! its planner, and no production host supplies its [`ModelAccess`]. It covers
//! personal spaces and the versions that `HostInspector` qualifies.
//!
//! The run, its operation and its links are written in the transaction of the
//! engine, after every check of `docs/macro-server/spaces.md`. The host policy is
//! read once more after the commit, before the engine creates any worker.
mod control;
mod departures;
mod host;
mod lifecycle;
mod manual;
mod receipt;
mod remote;
mod rows;
mod storage;
pub use storage::{available_bytes, RESERVED_BYTES};
pub(crate) use storage::{sweep, Owned};

pub(crate) use control::recorded_control;
pub use departures::{ScheduleRequest, Scheduled};
pub(crate) use receipt::{recorded_launch, RecordedLaunch};

use super::{
    granted::Granted,
    perimeter::{local_model_approved, Perimeter},
    plan::{still_usable, Secrets},
    plan_digests,
    staging::{ensure_directory, read_kept, KeptVersion},
    store, Inspection, ModelUse, Qualified, ReceivedVersion, Requirements, VersionInspector,
};
use crate::{
    connect::{
        canonical::{configuration_digest, plan_digest},
        identity::Usage,
        producer::Clock,
        Code, MANDATE_MS,
    },
    connections::{
        mcp::{McpCatalog, McpError, McpUse, RunMcp},
        providers::{PlannedModel, ProviderCatalog, ProviderDeclaration},
    },
    host::Kind,
    policy::{AdmissionError, Policy, PolicyGate},
    recovery::{reconcile, StartupReport},
    schedule::{Schedules, SqliteTransaction},
    store::SpaceStore,
};
use argentic_runtime::{
    api::{self, StreamTasks},
    harness::{ArgenticAdapter030, HarnessRegistry030},
    persistence::{
        dto::{EngineFailure, EngineSourceOwner, EngineSourceRevision},
        failure,
        start030::StartCapture030,
        Result,
    },
    source::OpenedSource,
    Engine,
};
use host::{ConfirmedAdapter, GrantedActions, Rights, ServerHost};
use macro_engine::{
    host_context,
    inspection::open_version,
    requirements,
    schedule::{
        authorize_departure, MandateRefusal, MandateScope, ObservedClock, Occupancy, Occurrence,
        Refusal, ScheduleTransaction,
    },
    scope_for, seal_snapshot,
    settings::{DeploymentInput, DeploymentSettings},
    Admission, ArchiveStart, PolicyCapture, RegistryInputs, Space, VersionInput,
};
use manual::{Launching, Remote};
use serde_json::{json, Value};
use sqlx::SqliteConnection;
use std::{
    fs::Permissions,
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;

/// Same owner as the archives launched by Desktop.
const PROJECT_ID: &str = "macro:architect-archive";
const BRANCH: &str = "versions";
/// Kind of the operation that creates a run.
const KIND: &str = "run.launch";
/// Also saved by a backup of the space.
pub(crate) const WORKING_FOLDERS: &str = "agsdl-working-folders";

/// Model that the user approved with the plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedModel {
    /// Exact `model.name` of the version, or the approved default when the
    /// version names none, such as `provider/model`.
    pub name: String,
    pub effort: Option<String>,
    /// The version names no model. Argentic then calls its default.
    pub host_default: bool,
    /// The plan also approved this address of the local network.
    pub local_network: bool,
    pub approved: ModelUse,
}

/// Model access of the owner, supplied by the host.
pub trait ModelAccess: Send + Sync {
    /// Current host declarations, without secrets. Called again at admission.
    fn declarations(&self) -> Result<Vec<ProviderDeclaration>>;

    /// Current default of the space, by its full name. Called again at admission.
    fn default_model(&self) -> Result<Option<String>>;

    /// Build an adapter that only calls these models, each at its destination.
    /// Its default must be the model marked `host_default`, or none.
    /// An adapter does not reveal its addresses, so nothing checks them later.
    fn adapter(&self, approved: &[ApprovedModel]) -> Result<Arc<ArgenticAdapter030>>;
}

/// Command of a local caller, which checked the right of the author to launch.
#[derive(Debug, Clone)]
pub struct LaunchRequest {
    /// A repetition with the same content gives the same run.
    pub operation_id: String,
    pub actor_id: String,
    pub deployment_id: String,
    /// Revision that the author expects to start.
    pub revision: i64,
}

/// Run created for an operation. Its state belongs to the journal of the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launched {
    pub system_id: String,
    pub replayed: bool,
}

/// Why a run starts.
enum Cause {
    /// The author gets a receipt.
    Request(LaunchRequest),
    /// As above, with the receipt of the contract and the last checks of Connect.
    Remote(Arc<Remote>),
    /// The planner settles the reservation, which is the only record.
    Deadline {
        occurrence: Occurrence,
        clock: ObservedClock,
    },
}

impl Cause {
    /// Request of an author, who gets a receipt.
    fn request(&self) -> Option<&LaunchRequest> {
        match self {
            Self::Request(request) => Some(request),
            Self::Remote(remote) => Some(&remote.request),
            Self::Deadline { .. } => None,
        }
    }

    fn deployment_id(&self) -> &str {
        match self {
            Self::Request(request) => &request.deployment_id,
            Self::Remote(remote) => &remote.request.deployment_id,
            Self::Deadline { occurrence, .. } => &occurrence.scope.deployment_id,
        }
    }

    /// Revision to start, and no other.
    fn revision(&self) -> Result<i64> {
        match self {
            Self::Request(request) => Ok(request.revision),
            Self::Remote(remote) => Ok(remote.request.revision),
            Self::Deadline { occurrence, .. } => {
                i64::try_from(occurrence.scope.deployment_revision)
                    .map_err(|_| refusal("validation_failed", "revision"))
            }
        }
    }
}

/// Launches of one personal space.
pub struct Launches<M, C> {
    store: Arc<SpaceStore>,
    space: Space,
    engine: Engine,
    tasks: StreamTasks,
    gate: Arc<PolicyGate>,
    models: M,
    clock: C,
    qualified: Qualified,
    entry_reviews: bool,
    /// One launch at a time, so that a repetition waits for the first answer.
    starting: tokio::sync::Mutex<()>,
    launching: Launching,
    /// Stops and answers that the engine has not finished handling.
    controlling: Launching,
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    /// Take over the engine of the space. Runs of a previous process are
    /// interrupted, never resumed. Call it once per process, before the scheduler.
    ///
    /// The `main` of the process must first call Argentic's
    /// `content_io::file_helper::initialize`, as Desktop does. Without it, a run
    /// whose agent uses a file of the archive fails with `CONTENT_UNAVAILABLE`.
    pub async fn open(
        store: Arc<SpaceStore>,
        models: M,
        clock: C,
        qualified: Qualified,
    ) -> Result<(Arc<Self>, StartupReport)> {
        Self::open_with_entry_reviews(store, models, clock, qualified, false).await
    }

    /// Like `open`, for a host that also offers inventory, decisions and receipts.
    pub async fn open_with_entry_reviews(
        store: Arc<SpaceStore>,
        models: M,
        clock: C,
        qualified: Qualified,
        entry_reviews: bool,
    ) -> Result<(Arc<Self>, StartupReport)> {
        let gate = PolicyGate::new(store.space()).map_err(admission)?;
        Self::open_under(gate, store, models, clock, qualified, entry_reviews).await
    }

    /// As [`Self::open`], with the gate that the caller already checked. It must
    /// come from the same open space.
    pub(crate) async fn open_under(
        gate: PolicyGate,
        store: Arc<SpaceStore>,
        models: M,
        clock: C,
        qualified: Qualified,
        entry_reviews: bool,
    ) -> Result<(Arc<Self>, StartupReport)> {
        let space = store
            .space()
            .engine_space()
            .map_err(|_| refusal("unavailable", "space"))?;
        api::interrupt_previous_runs(store.pool()).await?;
        // A stop recorded before the end of the process may be proven now.
        let engine = Engine::new();
        engine.recover_pending_stops(store.pool()).await?;
        let mut report = reconcile(&store)
            .await
            .map_err(|error| refusal(error.code(), "space"))?;
        let mut db = store.pool().acquire().await?;
        for started in &report.started_operations {
            rows::settle(&mut db, &started.operation_id, &started.system_id, None).await?;
        }
        drop(db);
        let launches = Self {
            store,
            space,
            engine,
            tasks: StreamTasks::default(),
            gate: Arc::new(gate),
            models,
            clock,
            qualified,
            entry_reviews,
            starting: tokio::sync::Mutex::new(()),
            launching: Launching::default(),
            controlling: Launching::default(),
        };
        let settled = launches.settle_controls().await.map_err(refused)?;
        report
            .uncertain_operations
            .retain(|operation| !settled.contains(operation));
        let launches = Arc::new(launches);
        // Left by a stop during a start. The space can work without this cleanup,
        // and the next pass tries again.
        let _ = launches.purge().await;
        Ok((launches, report))
    }

    #[cfg(test)]
    pub(crate) fn set_test_policy(&mut self, policy: PolicyGate) {
        self.gate = Arc::new(policy);
    }

    pub(crate) fn space_id(&self) -> &str {
        self.store.space().context().space_id().as_str()
    }

    /// Start one run, or return the one that this operation already created. A
    /// refusal before the run exists leaves no receipt: the same operation may be
    /// sent again. A caller that stops waiting does not stop the launch.
    pub async fn launch(self: &Arc<Self>, request: LaunchRequest) -> Result<Launched> {
        self.admit(Cause::Request(request)).await
    }

    async fn admit(self: &Arc<Self>, cause: Cause) -> Result<Launched> {
        let this = self.clone();
        tokio::spawn(async move { this.launch_once(&cause).await })
            .await
            .map_err(|_| refusal("unavailable", "launch"))?
    }

    /// Stop this incarnation after the producer and planner have stopped.
    /// Wait for admitted starts, then let Argentic join workers and record
    /// their outcomes before releasing ownership. Leave uncertain work for
    /// startup reconciliation if shutdown cannot complete.
    pub async fn shutdown(&self) -> Result<()> {
        let _starting = self.starting.lock().await;
        let pool = self.store.pool();
        let owned = self.engine.shutdown_active_runs(pool).await?;
        self.engine
            .prepare_shutdown(pool, &self.tasks, &owned)
            .await?;
        self.settle_runs().await?;
        self.settle_controls().await.map_err(refused)?;
        Ok(())
    }

    /// Record the end of finished runs. To call at regular intervals. A launch
    /// also does it, so a finished run never prevents the next one.
    pub async fn settle_runs(&self) -> Result<u64> {
        let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
        let ended = rows::end_finished(&mut tx, self.clock.now()).await?;
        tx.commit().await?;
        Ok(ended)
    }

    async fn launch_once(&self, cause: &Cause) -> Result<Launched> {
        let _starting = self.starting.lock().await;
        // A deadline has no receipt: its reservation admits a single run.
        if let Cause::Request(request) = cause {
            let mut db = self.store.pool().acquire().await?;
            if let Some(answer) = rows::replay_launch(&mut db, request).await? {
                return answer;
            }
        }
        let result = self.start(cause).await;
        if result.is_err() {
            // The refusal rolled back the time it was based on. Setting the
            // clock back must not make the same departure valid.
            let mut db = self.store.pool().acquire().await?;
            store::advance_clock(&mut db, self.clock.now())
                .await
                .map_err(refused)?;
        }
        result
    }

    async fn start(&self, cause: &Cause) -> Result<Launched> {
        if self.engine.shutdown_started() {
            return Err(refusal("unavailable", "launch"));
        }
        self.check_room()?;
        let catalog = self.catalog().await?;
        let deployment = {
            let mut db = self.store.pool().acquire().await?;
            in_force(&mut db, cause.deployment_id(), cause.revision()?).await?
        };
        let version = self.read_version(deployment, &catalog).await?;
        let mcp = RunMcp::open(
            self.store.clone(),
            version.source.clone(),
            version.mcp.clone(),
        )
        .await
        .map_err(mcp_refused)?;
        let rights = Rights {
            plan: Arc::new(host::CommandPlan {
                store: self.store.clone(),
                deployment: cause.deployment_id().to_owned(),
                digest: version.plan_sha256.clone(),
            }),
            granted: version.granted.clone(),
            mcp: mcp.clone(),
        };
        // An empty plan has no model authority. Do not construct an
        // Argentic provider configuration or register a fallback harness.
        let adapter = if version.models.is_empty() {
            None
        } else {
            Some(self.models.adapter(&version.models)?)
        };
        let host = ServerHost {
            space: self.space.clone(),
            gate: self.gate.clone(),
            adapter: adapter.clone(),
            rights: rights.clone(),
        };
        let mut harnesses = HarnessRegistry030::default();
        if let Some(adapter) = &adapter {
            harnesses.register(adapter.clone())?;
        }
        let context = host_context(&host, PolicyCapture::default()).with_harnesses(harnesses);
        let context = mcp.connect(context);

        let input = VersionInput {
            archive: &version.archive,
            source: version.source.clone(),
        };
        let engine_request = input.request(version.message.clone());
        let host_lease = context.lock_agsdl_host_permissions().await?;
        let project_lease = context.lock_execution_tools(PROJECT_ID).await?;
        let call_permissions = json!({
            "mode": "Implement",
            "readOnly": project_lease.tools.read_only,
            "allowedToolIds": [],
            "riskLevel": "strict",
            "agsdlHostPermissions": project_lease.agsdl_host_permissions,
        });

        let session = self.engine.begin_start().await?;
        // Removed with this value until the run may own it.
        let folder = self.working_folder()?;
        let root_scope = scope_for(folder.path(), &engine_request.source.owner)?;
        let mut scope = root_scope.clone();
        let retained = version.archive.retain(context.root())?;
        retained.bind_scope(&mut scope)?;
        seal_snapshot(retained.resource_root(), folder.path())?;
        let snapshot_id = scope["projectSnapshot"]
            .as_str()
            .ok_or_else(|| refusal("CORRELATION", "projectSnapshot"))?;
        let inputs = RegistryInputs {
            scope: &scope,
            call_permissions: &call_permissions,
            observed: None,
            model_overrides: &Default::default(),
            linux_commands: !rights.granted.commands.is_empty(),
            local_mcp_supported: false,
        };
        let catalogue = json!({
            "catalogue": { "revision": "macro-server", "models": [], "unavailableProviders": [] },
            "providers": [],
        });
        let host_permissions = host_lease.permissions().clone();
        let material = input
            .compile(
                &self.engine,
                &context,
                &engine_request,
                inputs,
                catalogue,
                host_permissions,
            )
            .await?;
        let captured_ceiling = json!(rights.approved());
        let mut capture = input.capture(
            &material,
            &engine_request,
            session.generation(),
            Some(captured_ceiling.clone()),
        )?;

        let commands = &rights.granted.commands;
        if !commands.is_empty() {
            #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
            return Err(refusal("HOST_CAPABILITY", "call.command"));
            #[cfg(any(target_arch = "aarch64", target_arch = "x86_64"))]
            {
                let mut private: Value = serde_json::from_str(&capture.private_capture_json)?;
                private["linuxReadOnlyCommands"] = json!(commands.as_ref());
                capture.private_capture_json = private.to_string();
                argentic_runtime::api::qualify_linux_command_start(
                    &capture,
                    &host_lease,
                    &project_lease,
                )?;
            }
        }

        if let Cause::Remote(remote) = cause {
            remote.ask().await?;
        }
        let admitted = Arc::new(Mutex::new(None));
        let mut confirmed = HarnessRegistry030::default();
        if let Some(adapter) = adapter {
            confirmed.register(Arc::new(ConfirmedAdapter {
                adapter,
                gate: self.gate.clone(),
                admitted: admitted.clone(),
            }))?;
        }
        let run_context = host_context(
            &host,
            PolicyCapture {
                ceiling: Some(captured_ceiling),
                call_permissions: None,
            },
        )
        .with_harnesses(confirmed);
        let run_context = if commands.is_empty() {
            run_context
        } else {
            let root = ensure_directory(
                self.space.root().as_path(),
                &["command-state"],
                self.store.space().context().uid(),
            )
            .map_err(refused)?;
            run_context.with_private_data_root(root)
        };
        let run_context = mcp.connect(run_context);
        let authority = ArchiveStart {
            session: &session,
            capture,
            root_scope: &root_scope,
            folder: folder.path(),
            admission: Departure {
                launches: self,
                catalog: &catalog,
                cause,
                version: &version,
                snapshot_id,
                folder: folder.path(),
                admitted: &admitted,
            },
        };
        let result = authority
            .launch(
                self.store.pool(),
                &engine_request,
                run_context,
                self.tasks.clone(),
                Arc::new(GrantedActions {
                    gate: self.gate.clone(),
                    rights,
                }),
                (host_lease, project_lease),
            )
            .await;
        let system_id = authority.capture.identity.system_start_id.clone();
        self.conclude(cause, system_id, folder, result.map(|_| ()))
            .await
    }

    /// Give an operation its receipt. SQLite decides whether the run exists,
    /// because a failed answer may hide a commit.
    async fn conclude(
        &self,
        cause: &Cause,
        system_id: String,
        folder: TempDir,
        result: Result<()>,
    ) -> Result<Launched> {
        // A run without a receipt is found again by a repetition or a restart.
        let recorded = async {
            let mut tx = self.store.pool().begin_with("BEGIN IMMEDIATE").await?;
            let recorded = rows::is_recorded(&mut tx, &system_id).await?;
            if recorded {
                let now = self.clock.now();
                rows::end_finished(&mut tx, now).await?;
                if let Some(request) = cause.request() {
                    let failed = result.as_ref().err().map(|error| (error, now));
                    // A final refusal promises that the run is closed. Without
                    // it, the operation only tells that the run exists.
                    if failed.is_none() || rows::has_ended(&mut tx, &system_id).await? {
                        rows::settle(&mut tx, &request.operation_id, &system_id, failed).await?;
                    }
                }
            }
            tx.commit().await?;
            Ok::<_, EngineFailure>(recorded)
        }
        .await;
        if !matches!(recorded, Ok(false)) {
            // Also when in doubt: the run may need its folder.
            let _ = folder.keep();
        }
        result.map(|()| Launched {
            system_id,
            replayed: false,
        })
    }

    fn working_folder(&self) -> Result<TempDir> {
        let uid = self.store.space().context().uid();
        let parent = ensure_directory(self.space.root().as_path(), &[WORKING_FOLDERS], uid)
            .map_err(refused)?;
        tempfile::Builder::new()
            .prefix("run-")
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(parent)
            .map_err(|_| refusal("STORAGE", "workingFolder"))
    }

    /// Open the version in force and check that this host still gives exactly
    /// what the user approved. Nothing here admits the run.
    async fn read_version(
        &self,
        deployment: store::Deployment,
        catalog: &ProviderCatalog,
    ) -> Result<InstalledVersion> {
        let servers = McpCatalog::open(&self.store, Kind::Owner)
            .await
            .map_err(mcp_refused)?;
        let mut db = self.store.pool().acquire().await?;
        let installed = &deployment.installed;
        check_installed(installed)?;
        let (plan, configuration) = (&installed.plan, &installed.configuration);
        let artifact = store::kept_version(&mut db, &deployment.blueprint_id, plan)
            .await
            .map_err(refused)?
            .ok_or_else(|| refusal("integrity_failed", "version"))?;
        drop(db);
        let KeptVersion { paths, contents } = read_kept(&self.store, &artifact, plan_digests(plan))
            .await
            .map_err(refused)?;
        let found = catalog
            .inspector()
            .with_entry_reviews(self.entry_reviews)
            .with_mcp_servers(servers)
            .with_perimeter(Perimeter::of(&self.qualified))
            .inspect(ReceivedVersion {
                archive: &paths[0],
                settings: &paths[1],
                configuration,
                source: &plan["source"],
                usage: Usage::Personal,
            })
            .await
            .map_err(refused)?;
        let (approved, default_model, mcp) = match found {
            // The plan cannot tell two names of the same model apart.
            Inspection::Ready(needs)
                if matches_plan(&needs, plan) && needs.default_model == installed.default_model =>
            {
                (needs.models, needs.default_model, needs.mcp)
            }
            Inspection::Ready(_) => return Err(refusal("plan_changed", "plan")),
            Inspection::Blocked(blockers) => {
                let code = blockers.first().map_or("plan_changed", |found| found.code);
                return Err(refusal(code, "plan"));
            }
        };
        let owner = EngineSourceOwner {
            project_id: PROJECT_ID.into(),
            plan_id: deployment.blueprint_id.clone(),
            branch: BRANCH.into(),
        };
        let (deployment_plan, configuration) = (plan.clone(), configuration.clone());
        let blueprint_id = deployment.blueprint_id;
        let opened = tokio::task::spawn_blocking(move || {
            open_installed(
                contents,
                owner,
                blueprint_id,
                deployment_plan,
                approved,
                default_model,
                &configuration,
            )
        })
        .await
        .map_err(|_| refusal("unavailable", "version"))??;
        Ok(InstalledVersion { mcp, ..opened })
    }
}

/// Everything read from the library for one launch.
struct InstalledVersion {
    archive: OpenedSource,
    source: EngineSourceRevision,
    message: Option<String>,
    models: Vec<ApprovedModel>,
    mcp: Vec<McpUse>,
    granted: Granted,
    blueprint_id: String,
    number: i64,
    plan: Value,
    plan_sha256: String,
}

fn open_installed(
    [archive, settings]: [Vec<u8>; 2],
    owner: EngineSourceOwner,
    blueprint_id: String,
    plan: Value,
    approved: Vec<ModelUse>,
    default_model: Option<String>,
    configuration: &Value,
) -> Result<InstalledVersion> {
    let invalid = || refusal("integrity_failed", "version");
    let archive = open_version(&archive).map_err(|_| invalid())?;
    let source_sha256 = archive.source_sha256();
    if plan["version"]["compilation_source_sha256"] != source_sha256 {
        return Err(invalid());
    }
    let settings = DeploymentSettings::parse(&settings).map_err(|_| invalid())?;
    let needs = requirements::inspect(&archive).map_err(|_| invalid())?;
    let schema =
        requirements::run_input_schema(&archive, &needs.contract).map_err(|_| invalid())?;
    let inputs: Vec<DeploymentInput> = serde_json::from_value(configuration["inputs"].clone())?;
    let message = settings.validate_entry(
        needs.entry_point.is_some(),
        schema.as_ref(),
        configuration["start_message"].as_str(),
        &inputs,
    )?;
    let document: Value = serde_json::from_str(archive.authored_json())?;
    let granted = Granted::read(&plan, &document, &needs).ok_or_else(invalid)?;
    let mut models = Vec::with_capacity(approved.len());
    for model in approved {
        let agent = model
            .component
            .strip_prefix("agents/")
            .ok_or_else(invalid)?;
        let requested = &document["agents"][agent]["model"];
        let named = requested["name"].as_str();
        models.push(ApprovedModel {
            name: named
                .or(default_model.as_deref())
                .ok_or_else(invalid)?
                .to_owned(),
            host_default: named.is_none(),
            local_network: local_model_approved(&plan, &model),
            effort: requested["effort"].as_str().map(str::to_owned),
            approved: model,
        });
    }
    let number = plan["source"]["version"].as_i64().ok_or_else(invalid)?;
    Ok(InstalledVersion {
        source: EngineSourceRevision {
            owner,
            revision: number.to_string(),
            source_sha256,
        },
        archive,
        message,
        models,
        mcp: Vec::new(),
        granted,
        blueprint_id,
        number,
        plan_sha256: plan_digest(&plan).map_err(refused)?,
        plan,
    })
}

/// The needs found now are those of the plan. Only the plan holds the approvals
/// and the generations of the connections, which the admission checks.
pub(super) fn matches_plan(needs: &Requirements, plan: &Value) -> bool {
    let same = |found: Value, name: &str, only_in_plan: &str| {
        let (Some(found), Some(approved)) = (found.as_array(), plan[name].as_array()) else {
            return false;
        };
        found.len() == approved.len()
            && found.iter().zip(approved).all(|(found, approved)| {
                let mut approved = approved.clone();
                if let Some(approved) = approved.as_object_mut() {
                    approved.remove(only_in_plan);
                }
                *found == approved
            })
    };
    plan["version"]["compilation_source_sha256"] == needs.compilation_source_sha256
        && same(json!(needs.models), "models", "")
        && same(json!(needs.connections), "connections", "generation")
        && same(json!(needs.permissions), "permissions", "approval_id")
}

/// The stored revision is intact and belongs to a personal deployment.
fn check_installed(installed: &store::Installed) -> Result<()> {
    let digest = configuration_digest(&installed.configuration).map_err(refused)?;
    if installed.format != store::INSTALLED || installed.plan["configuration_sha256"] != digest {
        return Err(refusal("integrity_failed", "deployment"));
    }
    if installed.plan["usage"] != json!(Usage::Personal) {
        return Err(refusal("capability_unavailable", "usage"));
    }
    Ok(())
}

/// Deployment that may start, at the revision expected by the author or reserved.
async fn in_force(
    db: &mut SqliteConnection,
    deployment_id: &str,
    revision: i64,
) -> Result<store::Deployment> {
    let deployment = store::deployment(db, deployment_id)
        .await
        .map_err(refused)?
        .ok_or_else(|| refusal("not_found", "deployment"))?;
    if deployment.suspended {
        return Err(refusal(Refusal::Suspended.code(), "deployment"));
    }
    if deployment.revision != revision {
        return Err(refusal("stale_revision", "deployment"));
    }
    Ok(deployment)
}

impl<M, C> Launches<M, C>
where
    M: ModelAccess,
    C: Clock + Send + Sync,
{
    /// Providers declared by the owner, with the current default model.
    async fn catalog(&self) -> Result<ProviderCatalog> {
        let policy = self.gate.storage().map_err(admission)?;
        if policy.kind() != Kind::Owner {
            return Err(refusal("provider_forbidden", "usage"));
        }
        Ok(
            ProviderCatalog::open(&self.store, policy.kind(), &self.models.declarations()?)
                .await
                .map_err(|error| refusal(error.code(), "providers"))?
                .with_default_model(self.models.default_model()?.as_deref()),
        )
    }

    /// The connections and the models approved for this version still have the
    /// same access. Called in the transaction that relies on it.
    async fn check_access(
        &self,
        db: &mut SqliteConnection,
        catalog: &ProviderCatalog,
        version: &InstalledVersion,
    ) -> Result<()> {
        for used in &version.mcp {
            used.recheck(db).await.map_err(mcp_refused)?;
        }
        still_usable(
            db,
            &version.plan,
            Usage::Personal,
            &self.qualified,
            Secrets::Renewed,
        )
        .await
        .map_err(refused)?;

        let declared = self.models.declarations()?;
        let default_model = self.models.default_model()?;
        for model in &version.models {
            if model.host_default && default_model.as_ref() != Some(&model.name) {
                return Err(refusal("plan_changed", "providers"));
            }
            let planned = PlannedModel {
                name: &model.name,
                effort: model.effort.as_deref(),
                local_network: model.local_network,
                approved: &model.approved,
            };
            catalog
                .recheck(db, &declared, planned)
                .await
                .map_err(|error| refusal(error.code(), "providers"))?;
        }
        Ok(())
    }
}

/// Checks and rows of one departure, in the transaction of the engine.
struct Departure<'a, M, C> {
    launches: &'a Launches<M, C>,
    catalog: &'a ProviderCatalog,
    cause: &'a Cause,
    version: &'a InstalledVersion,
    snapshot_id: &'a str,
    folder: &'a Path,
    admitted: &'a Mutex<Option<Policy>>,
}

impl<M, C> Admission for Departure<'_, M, C>
where
    M: ModelAccess,
    C: Clock + Send + Sync,
{
    async fn bind(&self, db: &mut SqliteConnection, capture: &StartCapture030) -> Result<()> {
        let (launches, cause, version) = (self.launches, self.cause, self.version);
        if capture.source != version.source {
            return Err(refusal("CAPTURE_CHANGED", "source"));
        }
        // Takes the write lock, then reads the policy, the hold and the account.
        let policy = launches
            .gate
            .admit(db)
            .await
            .map_err(admission)?
            .policy()
            .clone();
        if policy.kind() != Kind::Owner {
            return Err(refusal("capability_unavailable", "usage"));
        }
        let now = launches.clock.now();
        if let Cause::Remote(remote) = cause {
            remote.recheck(db, now).await?;
        }
        let (deployment_id, revision) = (cause.deployment_id(), cause.revision()?);
        in_force(db, deployment_id, revision).await?;
        rows::end_finished(db, now).await?;
        let (scope, rights_validated) =
            rows::scope(db, deployment_id, revision, &version.plan_sha256).await?;

        let schedules = Schedules::new(launches.store.clone(), policy.kind());
        let mut tx = schedules.join(db).await?;
        match cause {
            Cause::Request(_) => check_request(&mut tx, &scope, now, None).await?,
            Cause::Remote(remote) => check_request(&mut tx, &scope, now, Some(remote)).await?,
            Cause::Deadline { occurrence, clock } => {
                if scope != occurrence.scope {
                    return Err(refusal("SCHEDULE_CHANGED", "schedule"));
                }
                authorize_departure(&mut tx, clock, occurrence).await?;
            }
        }
        drop(tx);
        check_rights(rights_validated, now)?;
        launches.check_access(db, self.catalog, version).await?;

        let system_id = &capture.identity.system_start_id;
        rows::NewRun {
            cause,
            system_id,
            blueprint_id: &version.blueprint_id,
            number: version.number,
            snapshot_id: self.snapshot_id,
            folder: self
                .folder
                .to_str()
                .ok_or_else(|| refusal("STORAGE", "workingFolder"))?,
            now,
        }
        .insert(db)
        .await?;
        if let Cause::Deadline { occurrence, .. } = cause {
            let mut tx = schedules.join(db).await?;
            tx.link_run(occurrence, system_id).await?;
        }
        *self
            .admitted
            .lock()
            .map_err(|_| refusal("unavailable", "policy"))? = Some(policy);
        if let Cause::Remote(remote) = cause {
            remote.check_permit(launches.clock.now())?;
        }
        Ok(())
    }
}

/// The rights last as long as a mandate after their own validation.
fn check_rights(validated: i64, now: i64) -> Result<()> {
    if now >= validated.saturating_add(MANDATE_MS) {
        return Err(refusal("rights_expired", "space"));
    }
    Ok(())
}

/// Mandate for an author who acts now. Also refuses a clock that moved back.
async fn check_mandate(
    tx: &mut SqliteTransaction<'_>,
    scope: &MandateScope,
    now: i64,
) -> Result<()> {
    let last_observed = tx.observe_clock(now).await?;
    tx.mandate(&scope.deployment_id)
        .await?
        .ok_or(MandateRefusal::Missing)
        .and_then(|mandate| mandate.check_departure(scope, now, last_observed))
        .map_err(|refused| refusal(refused.code(), "mandate"))
}

/// Mandate and occupancy for a run that no reservation covers.
async fn check_request(
    tx: &mut SqliteTransaction<'_>,
    scope: &MandateScope,
    now: i64,
    remote: Option<&Arc<Remote>>,
) -> Result<()> {
    check_mandate(tx, scope, now).await?;
    let busy = match tx.occupancy(&scope.deployment_id, None).await? {
        Occupancy::Free => return Ok(()),
        Occupancy::Deployment { system_id } => {
            if let Some(remote) = remote {
                remote.occupied_by(system_id.clone());
            }
            Refusal::DeploymentBusy { system_id }
        }
        Occupancy::Space { system_id } => Refusal::SpaceBusy { system_id },
    };
    Err(refusal(busy.code(), "deployment"))
}

/// Refusal without any private detail.
fn refusal(code: &str, pointer: &str) -> EngineFailure {
    failure(code, pointer, "The deployment could not be started")
}

fn refused(code: Code) -> EngineFailure {
    refusal(code.as_str(), "deployment")
}

fn mcp_refused(error: McpError) -> EngineFailure {
    refusal(error.code(), "connections")
}

fn admission(error: AdmissionError) -> EngineFailure {
    refusal(error.code(), "policy")
}
