//! Opt-in F4 host for the headless proof. Only the embedded fixture is admitted.
//! The caller supplies already authorized, private, disposable space roots.
use crate::*;
use argentic_runtime::{
    api::{self, RuntimeProjectionQuery030, StreamTasks},
    content_network::{ContentNetwork, UnavailableNetwork},
    dev_fixture::ScriptedAgent,
    harness::ArgenticAdapter030,
    host::{
        ActionPolicyLease, ActionPolicySource, HostPolicyLease, PolicyFuture, PolicySource,
        ProjectPolicyLease, ProjectToolPolicy,
    },
    permissions::{Preset, RequestedPermissions},
    persistence::{
        dto::{EngineSourceOwner, EngineSourceRevision},
        failure,
        start030::StartCapture030,
        Result,
    },
    source::OpenedSource,
    Engine,
};
use serde_json::{json, Value};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    fs,
    sync::{atomic::Ordering, Arc},
    time::Duration,
};

const SCENARIO: &str = include_str!("../../../tests/fixtures/macro-server/scenario.json");
const PROJECT: &[u8] = include_bytes!("../../../tests/fixtures/macro-server/project/agsdl.json");
const PROJECT_ID: &str = "macro:architect-archive";

struct ReadOnly;
fn ceiling() -> RequestedPermissions {
    RequestedPermissions::Preset(Preset::ReadOnly)
}
impl PolicySource for ReadOnly {
    fn lock_project<'a>(&'a self, project: &'a str) -> PolicyFuture<'a, ProjectPolicyLease> {
        Box::pin(async move {
            if project != PROJECT_ID {
                return Err(failure("PERMISSION", "project", "Unknown project"));
            }
            Ok(ProjectPolicyLease::new(
                ProjectToolPolicy { read_only: true },
                ceiling(),
                (),
            ))
        })
    }
    fn lock_ceiling(&self) -> PolicyFuture<'_, HostPolicyLease> {
        Box::pin(async {
            Ok(HostPolicyLease::new(
                ceiling(),
                "reference-read-only".into(),
                (),
            ))
        })
    }
}
impl ActionPolicySource for ReadOnly {
    fn lock_current<'a>(
        &'a self,
        _: &'a StartCapture030,
        _: &'a Value,
    ) -> PolicyFuture<'a, ActionPolicyLease> {
        Box::pin(async { Ok(ActionPolicyLease::new(false, ())) })
    }
}
impl EventSink for ReadOnly {
    fn publish(&self, _: HostEvent) {}
}

/// Single-space engine using a disposable SQLite journal.
pub struct ReferenceHost {
    space: Space,
    pool: SqlitePool,
    engine: Engine,
}
impl EngineHost for ReferenceHost {
    fn space(&self) -> &Space {
        &self.space
    }
    fn policy(&self, _: PolicyCapture) -> Arc<dyn PolicySource> {
        Arc::new(ReadOnly)
    }
    fn argentic_adapter(&self) -> Result<Arc<ArgenticAdapter030>> {
        Err(failure(
            "MODEL_UNAVAILABLE",
            "model",
            "No external providers",
        ))
    }
    fn network(&self) -> Arc<dyn ContentNetwork> {
        Arc::new(UnavailableNetwork)
    }
    fn events(&self) -> Arc<dyn EventSink> {
        Arc::new(ReadOnly)
    }
}

struct ApprovedVersion(EngineSourceRevision);
impl Admission for ApprovedVersion {
    async fn bind(&self, _: &mut SqliteConnection, capture: &StartCapture030) -> Result<()> {
        if self.0 != capture.source {
            return Err(failure(
                "CAPTURE_CHANGED",
                "source",
                "Reference version changed",
            ));
        }
        Ok(())
    }
}

fn storage(_: std::io::Error) -> argentic_runtime::persistence::dto::EngineFailure {
    failure(
        "STORAGE",
        "reference",
        "Cannot prepare fresh reference storage",
    )
}

impl ReferenceHost {
    /// Initialize once per disposable space. Refuse reuse, including existing links.
    #[cfg(test)]
    async fn create(space: Space) -> Result<Self> {
        let dir = space.root().as_path().join("reference");
        fs::create_dir(&dir).map_err(storage)?;
        let pool = argentic_runtime::sqlite::create_file(&dir.join("journal.db")).await?;
        Self::attach(space, pool).await
    }

    /// Use the already migrated database of a fresh, disposable server space.
    pub async fn with_database(space: Space, pool: SqlitePool) -> Result<Self> {
        fs::create_dir(space.root().as_path().join("reference")).map_err(storage)?;
        Self::attach(space, pool).await
    }

    async fn attach(space: Space, pool: SqlitePool) -> Result<Self> {
        api::interrupt_previous_runs(&pool).await?;
        Ok(Self {
            space,
            pool,
            engine: Engine::new(),
        })
    }

    /// Read a query returned by run, using only this host's journal.
    pub async fn verdict(&self, query: RuntimeProjectionQuery030) -> Result<Option<String>> {
        Ok(self
            .engine
            .runtime_projection(&self.pool, query, None)
            .await?
            .verdict)
    }

    /// Launch the embedded project and return observations and the real projection query.
    pub async fn run(&self) -> Result<(Value, RuntimeProjectionQuery030)> {
        let scenario: Value = serde_json::from_str(SCENARIO)?;
        let dir = self
            .space
            .root()
            .resolve_existing("reference")
            .map_err(|_| failure("NOT_FOUND", "reference", "Unavailable"))?;
        let project = dir.join("project");
        fs::create_dir(&project).map_err(storage)?;
        fs::write(project.join("agsdl.json"), PROJECT).map_err(storage)?;
        let mut bytes = Vec::new();
        OpenedSource::open_path(&project)?.write_archive(&mut bytes)?;
        let archive = OpenedSource::open_archive_bytes(&bytes)?;
        let document = argentic_core::durable_json::value(archive.authored_json())?;
        let version = VersionInput {
            archive: &archive,
            source: EngineSourceRevision {
                owner: EngineSourceOwner {
                    project_id: PROJECT_ID.into(),
                    plan_id: self.space.id().to_string(),
                    branch: "versions".into(),
                },
                revision: "1".into(),
                source_sha256: archive.source_sha256(),
            },
        };
        let request = version.request(encode_run_input(
            &document["flow"]["input"],
            None,
            Some(&scenario["input"]),
        )?);
        let context = host_context(self, PolicyCapture::default());
        let host = context.lock_agsdl_host_permissions().await?;
        let policy = context.lock_execution_tools(PROJECT_ID).await?;
        let calls = json!({"mode":"Implement","readOnly":policy.tools.read_only,"allowedToolIds":[],"riskLevel":"strict","agsdlHostPermissions":policy.agsdl_host_permissions});
        let agent = Arc::new(ScriptedAgent {
            submission: Some(scenario["submission"].to_string()),
            ..Default::default()
        });
        agent.install(&self.engine);
        let session = self.engine.begin_start().await?;
        let folder = dir.join("work");
        fs::create_dir(&folder).map_err(storage)?;
        let root_scope = scope_for(&folder, &request.source.owner)?;
        let mut scope = root_scope.clone();
        let retained = archive.retain(context.root())?;
        retained.bind_scope(&mut scope)?;
        seal_snapshot(retained.resource_root(), &folder)?;
        let observed = api::synthetic_codex_observation();
        let inputs = RegistryInputs {
            scope: &scope,
            call_permissions: &calls,
            observed: Some(&observed),
            model_overrides: &Default::default(),
            linux_commands: false,
            local_mcp_supported: false,
        };
        let catalogue = json!({"catalogue":{"revision":"native-codex","models":[],"unavailableProviders":[]},"providers":[],"codexAccountDigest":observed.account_digest});
        let material = version
            .compile(
                &self.engine,
                &context,
                &request,
                inputs,
                catalogue,
                host.permissions().clone(),
            )
            .await?;
        let capture = version.capture(&material, &request, session.generation(), None)?;
        let start = ArchiveStart {
            session: &session,
            capture,
            root_scope: &root_scope,
            folder: &folder,
            admission: ApprovedVersion(version.source),
        };
        let run = start
            .launch(
                &self.pool,
                &request,
                context,
                StreamTasks::default(),
                Arc::new(ReadOnly),
                (host, policy),
            )
            .await?;
        drop(session);
        let identity = run.capture.identity;
        let id = &identity.system_start_id;
        tokio::time::timeout(Duration::from_secs(10), agent.wait(&self.engine, id))
            .await
            .map_err(|_| failure("TIMEOUT", "supervisor", "Reference run timed out"))??;
        let query = RuntimeProjectionQuery030 {
            system_start_id: id.clone(),
            source: run.capture.source,
            snapshot_id: Some(identity.snapshot_id),
        };
        let verdict = self.verdict(query.clone()).await?;
        let events: Vec<(String, String)> = sqlx::query_as(
            "SELECT kind.key, kind.value FROM engine_flow030_events AS e,
                json_each(e.event_json, '$.kind') AS kind
             WHERE e.system_id=? AND e.invocation_id=? AND e.receipt_json IS NOT NULL
             ORDER BY CAST(json_extract(e.receipt_json,'$.revision') AS INTEGER)",
        )
        .bind(id)
        .bind(identity.flow_invocation_id)
        .fetch_all(&self.pool)
        .await?;
        let decode = |kind: &str, pointer: &str| -> Result<Value> {
            let missing = || {
                failure(
                    "CORRELATION",
                    "events",
                    "Expected durable event field missing",
                )
            };
            let (_, raw) = events.iter().find(|(k, _)| k == kind).ok_or_else(missing)?;
            let event: Value = serde_json::from_str(raw)?;
            Ok(serde_json::from_str(
                event
                    .pointer(pointer)
                    .and_then(Value::as_str)
                    .ok_or_else(missing)?,
            )?)
        };
        let entry = decode("Enter", "/message_json")?;
        let output = decode("WorkResult", "/result/Completed/output_json")?;
        let kinds: Vec<_> = events.iter().map(|(kind, _)| kind).collect();
        Ok((
            json!({"events":kinds,"input":entry["resources"]["input"]["value"],"report":output["results"]["report"],"verdict":verdict,"starts":agent.starts.load(Ordering::SeqCst)}),
            query,
        ))
    }
}

#[cfg(test)]
#[tokio::test]
async fn macro_server_reference() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let space = |name: &str, root: &tempfile::TempDir| {
        Space::new(
            name.parse().unwrap(),
            PrivateRoot::open(root.path()).unwrap(),
        )
    };
    let first = ReferenceHost::create(space("space-aaa", &a)).await.unwrap();
    let other = ReferenceHost::create(space("space-bbb", &b)).await.unwrap();
    let (observed, query) = first.run().await.unwrap();
    let scenario: Value = serde_json::from_str(SCENARIO).unwrap();
    for field in ["events", "report", "verdict"] {
        assert_eq!(observed[field], scenario["expected"][field]);
    }
    assert_eq!(observed["input"], scenario["input"]);
    assert_eq!(observed["starts"], 1);
    assert_eq!(
        other.verdict(query).await.unwrap_err().code,
        scenario["expected"]["foreignRead"]
    );
    let resource = first
        .space
        .root()
        .resolve_existing("reference/project/agsdl.json")
        .unwrap();
    assert_eq!(
        other.space.root().resolve_existing(&resource),
        Err(SpaceError::Unavailable)
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        symlink(resource, b.path().join("foreign")).unwrap();
        assert_eq!(
            other.space.root().resolve_existing("foreign"),
            Err(SpaceError::Unavailable)
        );
        // Restore directory permissions only inside this test's sealed temporary tree.
        for item in walkdir::WalkDir::new(a.path().join("agsdl-snapshots")) {
            let item = item.unwrap();
            if item.file_type().is_dir() {
                fs::set_permissions(item.path(), fs::Permissions::from_mode(0o700)).unwrap();
            }
        }
    }
}
