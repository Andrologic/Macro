//! [`ScheduleService`] over the [`Launches`] of a space.
//!
//! **Inactive.** No command builds this service. Without it, a producer serves
//! no schedule, even if the host enables the function.
use super::{
    identity::Binding,
    message::Message,
    producer::{Clock, DeliveryAuthority, ScheduleService},
    publications::DeliveryGate,
    rights::Scope,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check, Code,
};
use crate::deployment::{Launches, ModelAccess};
use std::sync::Arc;

/// Schedules and suspensions of one personal space, for the instance recorded in its database.
pub struct SpaceSchedules<M, C> {
    launches: Arc<Launches<M, C>>,
    instance: SpaceInstanceStore,
}

impl<M, C> SpaceSchedules<M, C> {
    /// Both values must come from the same open space. The host keeps its own
    /// reference to `launches`, whose planner starts the departures.
    pub fn new(launches: Arc<Launches<M, C>>, instance: SpaceInstanceStore) -> Self {
        Self { launches, instance }
    }
}

impl<M, C> ScheduleService for SpaceSchedules<M, C>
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
        let gate = DeliveryGate {
            authority,
            instance: &self.instance,
            rights: scope.rights.ok_or(Code("forbidden"))?,
        };
        self.launches.handle_schedule(request, scope, &gate).await
    }
}
