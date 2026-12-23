//! [`InventoryService`] over the database of a space.
//!
//! **Inactive.** No command builds this service. Without it, a producer gives no
//! inventory, even if the host enables the function.
use super::{
    ensure,
    identity::Binding,
    message::{is_label, Message},
    producer::{Clock, InventoryService},
    rights::Scope,
    session::RelayOrigin,
    store::SpaceInstanceStore,
    Check,
};
use crate::{deployment::Inventory, store::SpaceStore};
use std::sync::Arc;

/// Inventory of one personal space, for the instance recorded in its database.
pub struct SpaceInventory<C> {
    inventory: Inventory<C>,
    instance: SpaceInstanceStore,
}

impl<C> SpaceInventory<C> {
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
        self.inventory.read(request, scope, &self.instance).await
    }
}
