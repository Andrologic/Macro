//! [`PublicationService`] over the [`Publications`] of a space.
//!
//! **Inactive.** No command builds this service. Without it, a producer serves
//! no publication, even if the host enables the function.
use super::{
    ensure,
    identity::Binding,
    message::Message,
    producer::{Clock, DeliveryAuthority, PublicationService},
    rights::{Device, Rights, Scope},
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check, Code,
};
use crate::deployment::{Gate, Publications, VersionInspector};
use sqlx::SqliteConnection;
use std::sync::Arc;

/// Publications of one space, for the instance recorded in its database.
pub struct SpacePublications<I, C> {
    publications: Arc<Publications<I, C>>,
    instance: SpaceInstanceStore,
}

impl<I, C> SpacePublications<I, C> {
    /// Both values must come from the same open space. The host keeps its own
    /// reference to `publications`, to purge the receptions at regular intervals.
    pub fn new(publications: Arc<Publications<I, C>>, instance: SpaceInstanceStore) -> Self {
        Self {
            publications,
            instance,
        }
    }
}

impl<I, C> PublicationService for SpacePublications<I, C>
where
    I: VersionInspector + Send + Sync,
    C: Clock + Send + Sync,
{
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.instance.serves(origin, binding)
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
        self.publications.handle(request, scope, &gate).await
    }
}

/// Last checks of one delivery.
pub(super) struct DeliveryGate<'a, A> {
    pub authority: &'a A,
    pub instance: &'a SpaceInstanceStore,
    /// Rights under which the request was authorized.
    pub rights: &'a Rights,
}

impl<A: DeliveryAuthority> Gate for DeliveryGate<'_, A> {
    async fn authorize(&self) -> Check<i64> {
        self.authority.authorize().await
    }

    async fn recheck(
        &self,
        db: &mut SqliteConnection,
        device: &Device,
        rights_generation: i64,
    ) -> Check<i64> {
        let (record, sequence) = self.instance.reread(db, device).await?;
        // The generation, the state and the permissions: nothing may differ.
        let unchanged = self.rights.generation == rights_generation
            && record.is_some_and(|record| {
                record.encryption_key.is_some() && record.rights == *self.rights
            });
        ensure(unchanged, "stale_rights")?;
        Ok(sequence)
    }
}
