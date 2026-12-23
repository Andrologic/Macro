use crate::scope_for;
use argentic_runtime::{
    api::{StartSession, StreamTasks},
    host::{ActionPolicySource, HostContext},
    persistence::{
        dto::EngineStartRequest,
        failure,
        flow030::{FlowEffect030, FlowIdentity030},
        flow_store030::{Authority030, CheckFuture, StoreError030},
        start030::{self, RetainedStart030, StartAuthority030, StartCapture030},
        Result,
    },
};
use serde_json::Value;
use sqlx::{SqliteConnection, SqlitePool};
use std::{future::Future, path::Path, sync::Arc};

/// Host checks and records that must be atomic with the Argentic Start.
pub trait Admission: Sync {
    /// Code reported when the captured working directory disappears or changes
    /// identity. Hosts may specialize the diagnostic, never the identity check.
    fn folder_changed_code(&self) -> &'static str {
        "CAPTURE_CHANGED"
    }

    /// Recheck authority and persist any host-side links in the same transaction.
    fn bind(
        &self,
        db: &mut SqliteConnection,
        capture: &StartCapture030,
    ) -> impl Future<Output = Result<()>> + Send;
}

/// A single Start reservation, including the identity of the working directory.
pub struct ArchiveStart<'a, A> {
    /// Live admission session of the resident engine.
    pub session: &'a StartSession<'a>,
    /// Checked compiler capture.
    pub capture: StartCapture030,
    /// Workspace scope before retention.
    pub root_scope: &'a Value,
    /// Canonical working directory.
    pub folder: &'a Path,
    /// Host transaction participant.
    pub admission: A,
}
impl<A: Admission> ArchiveStart<'_, A> {
    /// Commit, release the host's read leases, then start supervision. On failure
    /// fence even an uncertain commit before returning control to the host.
    pub async fn launch(
        &self,
        pool: &SqlitePool,
        request: &EngineStartRequest,
        context: HostContext,
        tasks: StreamTasks,
        actions: Arc<dyn ActionPolicySource>,
        leases: impl Send,
    ) -> Result<RetainedStart030> {
        let started = start030::start(pool, request, self).await;
        drop(leases);
        let identity = &self.capture.identity;
        let result = match started {
            Ok(started) => self
                .session
                .attach_committed_start(pool, context, tasks, identity, &self.capture, actions)
                .await
                .map(|()| started),
            Err(error) => Err(error),
        };
        if let Err(error) = &result {
            let interrupted = self
                .session
                .interrupt_run(pool, &identity.system_start_id)
                .await;
            self.session
                .fail_reservation(&identity.system_start_id, error.clone());
            interrupted?;
        }
        result
    }
}
impl<A: Admission> Authority030 for ArchiveStart<'_, A> {
    fn owner<'a>(
        &'a self,
        db: &'a mut SqliteConnection,
        id: &'a FlowIdentity030,
    ) -> CheckFuture<'a> {
        Box::pin(async move {
            self.session
                .check_owner_tx(db, id, Some(&self.capture))
                .await?;
            Ok(())
        })
    }
    fn effect<'a>(
        &'a self,
        _db: &'a mut SqliteConnection,
        _effect: &'a FlowEffect030,
    ) -> CheckFuture<'a> {
        Box::pin(async { Err(StoreError030::Authority) })
    }
    fn settlement<'a>(
        &'a self,
        _db: &'a mut SqliteConnection,
        _effect: &'a FlowEffect030,
        _receipt: &'a Value,
    ) -> CheckFuture<'a> {
        Box::pin(async { Err(StoreError030::Authority) })
    }
    fn owner_epoch(&self) -> &str {
        "0"
    }
}

impl<A: Admission> StartAuthority030 for ArchiveStart<'_, A> {
    type SourceGuard = tokio::sync::OwnedMutexGuard<()>;
    fn require_clear(&self, request: &EngineStartRequest) -> Result<()> {
        self.session.ensure_live()?;
        self.session.require_clear(request)
    }
    fn begin_commit(&self, request: &EngineStartRequest, identity: &FlowIdentity030) -> Result<()> {
        self.session.begin_commit(request, identity, true)
    }
    fn commit_acknowledged(&self, request: &EngineStartRequest, identity: &FlowIdentity030) {
        self.session.commit_acknowledged(request, identity);
    }
    async fn capture(&self, request: &EngineStartRequest) -> Result<StartCapture030> {
        self.require_clear(request)?;
        Ok(self.capture.clone())
    }
    async fn lock_source(&self, request: &EngineStartRequest) -> Result<Self::SourceGuard> {
        let admission = self.session.lock_admission().await;
        self.require_clear(request)?;
        let changed = || {
            failure(
                self.admission.folder_changed_code(),
                "workingFolder",
                "The archive launch could not be admitted",
            )
        };
        let current = scope_for(self.folder, &request.source.owner).map_err(|_| changed())?;
        if current != *self.root_scope {
            return Err(changed());
        }
        Ok(admission)
    }
    async fn bind_capture_tx(
        &self,
        db: &mut SqliteConnection,
        request: &EngineStartRequest,
        capture: &StartCapture030,
    ) -> Result<()> {
        self.require_clear(request)?;
        if capture.identity != self.capture.identity {
            return Err(failure(
                "CORRELATION",
                "capture",
                "The archive launch could not be admitted",
            ));
        }
        self.admission.bind(db, capture).await?;
        self.session.bind_capture_tx(db, capture).await
    }
}
