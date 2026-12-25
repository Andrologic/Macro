//! [`InventoryService`], with the detail of a run, over the database of a space.
use super::{
    ensure,
    identity::Binding,
    message::{is_label, Message},
    operation::Operation,
    producer::{Clock, InventoryService},
    rights::Scope,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check,
};
use crate::{
    deployment::{Details, Inventory},
    store::SpaceStore,
};
use std::sync::Arc;

/// Inventory of one personal space, for the instance recorded in its database.
pub struct SpaceInventory<C> {
    inventory: Inventory<C>,
    details: Details<C>,
    instance: SpaceInstanceStore,
}

impl<C: Clock + Clone + Send + Sync> SpaceInventory<C> {
    /// `store` and `instance` must come from the same open space. The space does
    /// not keep the name of its server, so the host gives the `server_label` of
    /// its association offer. Refuse one that the contract cannot carry.
    pub fn new(
        store: Arc<SpaceStore>,
        instance: SpaceInstanceStore,
        clock: C,
        server_label: impl Into<String>,
    ) -> Check<Self> {
        let server_label = server_label.into();
        ensure(is_label(&server_label), "validation_failed")?;
        Ok(Self {
            details: Details::new(store.clone(), clock.clone()),
            inventory: Inventory::new(store, clock, server_label),
            instance,
        })
    }
}

impl<C: Clock + Send + Sync> InventoryService for SpaceInventory<C> {
    fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.instance.serves(origin, binding) && self.inventory.space_id() == binding.space_id
    }

    async fn handle(&self, request: &Message, scope: Scope<'_>) -> Check<Message> {
        match request.operation() {
            Operation::RunRead => self.details.read(request, scope, &self.instance).await,
            _ => self.inventory.read(request, scope, &self.instance).await,
        }
    }
}
