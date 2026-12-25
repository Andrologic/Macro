//! Life of one space, from its creation to its purge.
use super::{
    database, invitations, is_opaque_id, on_duplicate, Account, Authority, Host, HostError,
    HostedSpace, Kind, Peer, RelayVerifier, ReplacementClaim, State, System,
};
use crate::{connect::session::RelayOrigin, identity::ServerSpaceId};
use sqlx::Connection;

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// Finish the recorded transitions, start the units and purge what is due.
    /// Return the spaces that need attention. One failure never stops the others.
    ///
    /// Nothing is created again for a space that was already prepared: a missing
    /// key or policy may come from an older `host.db`, after a withdrawal.
    pub async fn resume(&mut self, now: i64) -> Result<Vec<(ServerSpaceId, HostError)>, HostError> {
        let mut failures = Vec::new();
        for space in database::spaces(&mut self.db).await? {
            if let Err(error) = self.advance(&space.space_id, now).await {
                failures.push((space.space_id, error));
            }
        }
        Ok(failures)
    }

    /// Finish the withdrawals that a failure interrupted, and purge what is due. The
    /// other spaces are not even read: unlike [`Self::resume`], this never starts a
    /// unit that ended by itself. To call at regular intervals.
    pub async fn purge_due(
        &mut self,
        now: i64,
    ) -> Result<Vec<(ServerSpaceId, HostError)>, HostError> {
        let mut failures = Vec::new();
        for space in database::spaces(&mut self.db).await? {
            let due = match space.state {
                State::Retiring => true,
                State::Retired => space.purge_after_ms.is_some_and(|due| due <= now),
                _ => false,
            };
            if due {
                if let Err(error) = self.advance(&space.space_id, now).await {
                    failures.push((space.space_id, error));
                }
            }
        }
        Ok(failures)
    }

    pub(super) async fn space(&mut self, id: &ServerSpaceId) -> Result<HostedSpace, HostError> {
        database::find_space(&mut self.db, id)
            .await?
            .ok_or(HostError::NotFound)
    }

    /// Apply the recorded state of a space until nothing is left to do now.
    pub(super) async fn advance(
        &mut self,
        id: &ServerSpaceId,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let mut space = self.space(id).await?;
        if space.state == State::Provisioning {
            self.files.provision(&mut self.system, &space)?;
            database::set_state(&mut self.db, id, State::Associating).await?;
            space = self.space(id).await?;
        }
        match space.state {
            State::Associating | State::Active | State::Suspended => {
                let guests_allowed = database::guests_allowed(&mut self.db).await?;
                self.files
                    .update_policy(&mut self.system, &space, guests_allowed)?;
                self.system.start_unit(id, space.kind)?;
            }
            State::Retiring | State::Retired => {
                // Again once retired: a restored file must not bring the access
                // back.
                self.files.withdraw(&mut self.system, &space)?;
                if space.state == State::Retiring {
                    database::set_state(&mut self.db, id, State::Retired).await?;
                }
                if space.purge_after_ms.is_some_and(|due| due <= now) {
                    self.purge(id).await?;
                }
                space = self.space(id).await?;
            }
            State::Provisioning | State::Purged => {}
        }
        Ok(space)
    }

    /// Delete the data, then the account. The row comes last, so an interrupted
    /// purge starts again. It keeps the identifier and the UID, which are never
    /// used again.
    async fn purge(&mut self, id: &ServerSpaceId) -> Result<(), HostError> {
        self.files.purge(id)?;
        self.system.remove_account(id)?;
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        // Cancelled invitations of the account would also keep its identity.
        sqlx::query(
            "DELETE FROM host_invitations WHERE space_id = ?1 OR (state = 'cancelled'
             AND (relay_origin, account_id) =
                 (SELECT relay_origin, account_id FROM host_spaces WHERE space_id = ?1))",
        )
        .bind(id.as_str())
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE host_spaces SET state = 'purged', revision = revision + 1,
             relay_origin = NULL, account_id = NULL, instance_id = NULL WHERE space_id = ?",
        )
        .bind(id.as_str())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Space of the caller.
    pub async fn own_space(&mut self, peer: Peer) -> Result<HostedSpace, HostError> {
        match self.authority(peer).await? {
            Authority::Owner(space) | Authority::Guest(space) => Ok(space),
            Authority::Root => Err(HostError::Forbidden),
        }
    }

    /// Record the account and the instance that the calling space confirmed with
    /// the relay, then open its admission. Every refusal looks the same, so it
    /// reveals nothing about another space.
    pub async fn bind_space(
        &mut self,
        peer: Peer,
        account: &Account,
        instance_id: &str,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let space = self.space_to_bind(peer, account, instance_id).await?;
        match space.state {
            State::Associating => {
                sqlx::query(
                    "UPDATE host_spaces SET state = 'active', revision = revision + 1,
                     relay_origin = ?, account_id = ?, instance_id = ? WHERE space_id = ?",
                )
                .bind(&account.relay_origin)
                .bind(&account.account_id)
                .bind(instance_id)
                .bind(space.space_id.as_str())
                .execute(&mut self.db)
                .await
                .map_err(|error| on_duplicate(error, HostError::IdentityMismatch))?;
            }
            State::Active | State::Suspended
                if space.instance_id.as_deref() == Some(instance_id) => {}
            _ => return Err(HostError::IdentityMismatch),
        }
        self.advance(&space.space_id, now).await
    }

    /// Replace the revoked instance of the calling space, for instance after a
    /// restoration on the same machine. Repeating a successful call only applies
    /// the recorded state again, and [`Self::bind_space`] then accepts the new
    /// instance.
    ///
    /// The host does not read the space, so it relies on the relay for the
    /// revocation. A suspended space stays suspended, and the hold of a restored
    /// space still refuses every departure until the space itself ends it.
    pub async fn replace_instance(
        &mut self,
        peer: Peer,
        account: &Account,
        instance_id: &str,
        proof: &[u8],
        _now: i64,
    ) -> Result<HostedSpace, HostError> {
        let space = self.space_to_bind(peer, account, instance_id).await?;
        let former = match (space.state, &space.instance_id) {
            (State::Active | State::Suspended, Some(former)) => former.clone(),
            _ => return Err(HostError::IdentityMismatch),
        };
        if former != instance_id {
            let claim = ReplacementClaim {
                machine_id: self.machine_id.clone(),
                space_id: space.space_id.clone(),
                account: account.clone(),
                revoked_instance_id: former,
                instance_id: instance_id.to_owned(),
            };
            self.relay.replacement(&claim, proof)?;
            let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
            sqlx::query(
                "UPDATE host_spaces SET instance_id = ?, revision = revision + 1
                 WHERE space_id = ?",
            )
            .bind(instance_id)
            .bind(space.space_id.as_str())
            .execute(&mut *tx)
            .await
            .map_err(|error| on_duplicate(error, HostError::IdentityMismatch))?;
            // Close the admission before the commit. Otherwise, a stop just after
            // it would leave the policy of the former instance open. A stop just
            // before it changes nothing: `resume` applies the former state again.
            let mut closed = database::find_space(&mut tx, &space.space_id)
                .await?
                .ok_or(HostError::InvalidState)?;
            if closed.state == State::Active {
                closed.state = State::Associating;
            }
            self.files.update_policy(&mut self.system, &closed, false)?;
            tx.commit().await?;
        }
        // The restoring process still holds the space lock. Only the final
        // bind, after recording the association and releasing it, starts the unit.
        let current = self.space(&space.space_id).await?;
        let guests_allowed = database::guests_allowed(&mut self.db).await?;
        self.files
            .update_policy(&mut self.system, &current, guests_allowed)?;
        Ok(current)
    }

    /// Space of the caller, if this account may be bound to it.
    async fn space_to_bind(
        &mut self,
        peer: Peer,
        account: &Account,
        instance_id: &str,
    ) -> Result<HostedSpace, HostError> {
        let space = self.own_space(peer).await?;
        if RelayOrigin::parse(&account.relay_origin).is_err()
            || !is_opaque_id(&account.account_id)
            || !is_opaque_id(instance_id)
        {
            return Err(HostError::InvalidRequest);
        }
        if space.account.as_ref().is_some_and(|known| known != account) {
            return Err(HostError::IdentityMismatch);
        }
        Ok(space)
    }

    /// Close the admission of a space and let its current work finish.
    pub async fn suspend_space(
        &mut self,
        peer: Peer,
        id: &ServerSpaceId,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        self.set_suspended(peer, id, State::Suspended, now).await
    }

    /// Open the admission of a suspended space.
    pub async fn unsuspend_space(
        &mut self,
        peer: Peer,
        id: &ServerSpaceId,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        self.set_suspended(peer, id, State::Active, now).await
    }

    async fn set_suspended(
        &mut self,
        peer: Peer,
        id: &ServerSpaceId,
        wanted: State,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let space = match self.authority(peer).await? {
            Authority::Root => self.space(id).await?,
            Authority::Owner(_) => self.guest(id).await?,
            Authority::Guest(_) => return Err(HostError::Forbidden),
        };
        if !matches!(space.state, State::Active | State::Suspended) {
            return Err(HostError::Forbidden);
        }
        if space.state != wanted {
            database::set_state(&mut self.db, id, wanted).await?;
        }
        self.advance(id, now).await
    }

    async fn guest(&mut self, id: &ServerSpaceId) -> Result<HostedSpace, HostError> {
        let space = self.space(id).await?;
        (space.kind == Kind::Guest)
            .then_some(space)
            .ok_or(HostError::NotFound)
    }

    /// Withdraw the calling space, whose account Connect declared deleted. The host
    /// cannot reach Connect: it relies on the space, which may only give up its own
    /// data. The account and the instance must be the recorded ones, so a request of
    /// a former instance never removes the data of the current one.
    pub async fn retire_deleted_account(
        &mut self,
        peer: Peer,
        account: &Account,
        instance_id: &str,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let space = self.own_space(peer).await?;
        if space.account.as_ref() != Some(account)
            || space.instance_id.as_deref() != Some(instance_id)
        {
            return Err(HostError::IdentityMismatch);
        }
        self.retire_space(peer, &space.space_id, now).await
    }

    /// Withdraw one access for good. The other spaces are not touched.
    ///
    /// The decision is recorded first, so it survives any failure: repeat the
    /// call or [`Self::resume`] to finish it. Older invitations of the same
    /// account are cancelled, because only a new one may open a new space.
    pub async fn retire_space(
        &mut self,
        peer: Peer,
        id: &ServerSpaceId,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let space = match self.authority(peer).await? {
            Authority::Root => self.space(id).await?,
            Authority::Owner(own) | Authority::Guest(own) if own.space_id == *id => own,
            Authority::Owner(_) => self.guest(id).await?,
            Authority::Guest(_) => return Err(HostError::NotFound),
        };
        match space.state {
            State::Retired | State::Purged => return Ok(space),
            State::Retiring => {}
            _ => {
                let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
                // The retention counts from the decision, however long the stop
                // takes.
                sqlx::query(
                    "UPDATE host_spaces SET state = 'retiring', revision = revision + 1,
                     purge_after_ms = ? WHERE space_id = ?",
                )
                .bind(now.saturating_add(self.retention_ms))
                .bind(id.as_str())
                .execute(&mut *tx)
                .await?;
                match (space.kind, &space.account) {
                    // Nobody is left to confirm the owner's invitations.
                    (Kind::Owner, _) => invitations::cancel_pending(&mut tx, None).await?,
                    (Kind::Guest, Some(account)) => {
                        invitations::cancel_pending(&mut tx, Some(account)).await?;
                    }
                    (Kind::Guest, None) => return Err(HostError::InvalidState),
                }
                tx.commit().await?;
            }
        }
        self.advance(id, now).await
    }
}
