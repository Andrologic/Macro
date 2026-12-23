//! [`LaunchService`] over the [`Launches`] of a space.
//!
//! **Inactive.** No command builds this service. Without it, a producer starts
//! nothing, even if the host enables the function.
use super::{
    identity::Binding,
    message::Message,
    producer::{Clock, DeliveryAuthority, LaunchService},
    rights::Scope,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check,
};
use crate::deployment::{Launches, ModelAccess};
use std::sync::Arc;

/// Manual launches of one personal space, for the instance recorded in its database.
pub struct SpaceLaunches<M, C> {
    launches: Arc<Launches<M, C>>,
    instance: SpaceInstanceStore,
}

impl<M, C> SpaceLaunches<M, C> {
    /// Both values must come from the same open space. `launches` must be the one
    /// that the schedules and the planner of this space use.
    pub fn new(launches: Arc<Launches<M, C>>, instance: SpaceInstanceStore) -> Self {
        Self { launches, instance }
    }
}

impl<M, C> LaunchService for SpaceLaunches<M, C>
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
            .handle_launch(request, scope, &self.instance, authority)
            .await
    }
}
