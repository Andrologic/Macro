//! [`ControlService`] over the [`Launches`] of a space.
//!
//! **Inactive.** No command builds this service. Without it, a producer stops no
//! run and answers no request, even if the host enables the functions.
use super::{
    identity::Binding,
    message::Message,
    producer::{Clock, ControlService, DeliveryAuthority},
    rights::Scope,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check,
};
use crate::deployment::{Launches, ModelAccess};
use std::sync::Arc;

/// Stops and answers of one personal space, for the instance recorded in its
/// database.
pub struct SpaceControls<M, C> {
    launches: Arc<Launches<M, C>>,
    instance: SpaceInstanceStore,
}

impl<M, C> SpaceControls<M, C> {
    /// Both values must come from the same open space. `launches` must be the one
    /// that started the runs: only its engine can stop them or take an answer.
    pub fn new(launches: Arc<Launches<M, C>>, instance: SpaceInstanceStore) -> Self {
        Self { launches, instance }
    }
}

impl<M, C> ControlService for SpaceControls<M, C>
where
    M: ModelAccess + 'static,
    C: Clock + Send + Sync + 'static,
{
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.instance.serves(origin, binding) && self.launches.space_id() == binding.space_id
    }

    async fn handle(
        &self,
        request: &Message,
        scope: Scope<'_>,
        authority: &impl DeliveryAuthority,
    ) -> Check<Message> {
        self.launches
            .handle_control(request, scope, &self.instance, authority)
            .await
    }
}
