//! Invitations of named accounts, each usable once.
use super::{
    database, is_opaque_id, names, on_duplicate, AcceptanceClaim, Account, Authority,
    GuestAuthorization, Host, HostError, HostedSpace, Kind, Peer, RelayVerifier, State, System,
    UIDS,
};
use crate::identity::ServerSpaceId;
use serde::Serialize;
use sqlx::{Connection, SqliteConnection};

names! {
    /// Outcome of an invitation. A pending one may have expired.
    InvitationState { Pending = "pending", Accepted = "accepted", Cancelled = "cancelled" }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invitation {
    pub invitation_id: String,
    pub account: Account,
    pub state: InvitationState,
    pub expires_at_ms: i64,
    /// Space created by the acceptance, with its state.
    pub space: Option<(ServerSpaceId, State)>,
}

/// Acceptance carried by the owner's space on behalf of the relay.
#[derive(Debug, Clone, Copy)]
pub struct Acceptance<'a> {
    pub invitation_id: &'a str,
    pub account_id: &'a str,
    /// Opaque to the host, and checked by its [`RelayVerifier`].
    pub proof: &'a [u8],
}

type InvitationRow = (
    String,
    String,
    String,
    String,
    i64,
    Option<String>,
    Option<String>,
);

macro_rules! select_invitations {
    ($rest:literal) => {
        concat!(
            "SELECT invitation_id, i.relay_origin, i.account_id, i.state, expires_at_ms,
                    i.space_id, s.state
             FROM host_invitations i LEFT JOIN host_spaces s ON s.space_id = i.space_id ",
            $rest
        )
    };
}

fn invitation(row: InvitationRow) -> Result<Invitation, HostError> {
    let (invitation_id, relay_origin, account_id, state, expires_at_ms, space_id, space_state) =
        row;
    let space = match space_id.zip(space_state) {
        Some((id, state)) => Some((
            ServerSpaceId::parse(&id).map_err(|_| HostError::InvalidState)?,
            State::parse(&state).ok_or(HostError::InvalidState)?,
        )),
        None => None,
    };
    Ok(Invitation {
        invitation_id,
        account: Account {
            relay_origin,
            account_id,
        },
        state: InvitationState::parse(&state).ok_or(HostError::InvalidState)?,
        expires_at_ms,
        space,
    })
}

async fn find(db: &mut SqliteConnection, id: &str) -> Result<Option<Invitation>, HostError> {
    let row: Option<InvitationRow> =
        sqlx::query_as(select_invitations!("WHERE i.invitation_id = ?"))
            .bind(id)
            .fetch_optional(db)
            .await?;
    row.map(invitation).transpose()
}

/// Cancel what is still pending for an account, or for everyone.
pub(super) async fn cancel_pending(
    db: &mut SqliteConnection,
    account: Option<&Account>,
) -> Result<(), HostError> {
    let (relay_origin, account_id) = account
        .map(|account| (&account.relay_origin, &account.account_id))
        .unzip();
    sqlx::query(
        "UPDATE host_invitations SET state = 'cancelled' WHERE state = 'pending'
         AND (?1 IS NULL OR (relay_origin = ?1 AND account_id = ?2))",
    )
    .bind(relay_origin)
    .bind(account_id)
    .execute(db)
    .await?;
    Ok(())
}

/// First number above all those in use, so that none is given twice even after
/// a purge. Purged spaces keep theirs in `host.db`.
async fn next_uid(db: &mut SqliteConnection, system: &mut impl System) -> Result<u32, HostError> {
    let recorded: Option<u32> = sqlx::query_scalar("SELECT max(uid) FROM host_spaces")
        .fetch_one(db)
        .await?;
    let used = recorded.max(system.highest_id()?);
    let next = used.map_or(*UIDS.start(), |used| used.saturating_add(1));
    UIDS.contains(&next)
        .then_some(next)
        .ok_or(HostError::UidsExhausted)
}

impl<S: System, V: RelayVerifier> Host<S, V> {
    /// Apply what the relay's operator decided for this machine. A withdrawal
    /// blocks invitations and the departures of guests, never the owner's.
    ///
    /// Every guest policy is attempted. After an error, repeat the call or
    /// [`Self::resume`]: the decision is already recorded.
    pub async fn update_guest_authorization(
        &mut self,
        peer: Peer,
        proof: &[u8],
    ) -> Result<GuestAuthorization, HostError> {
        let owner = self.inviting_owner(peer).await?;
        let authorization =
            self.relay
                .guest_authorization(&self.machine_id, &owner.relay_origin, proof)?;
        let allowed = authorization == GuestAuthorization::Active;
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let changed = sqlx::query(
            "UPDATE host_machine SET guest_authorization = ?1 WHERE guest_authorization <> ?1",
        )
        .bind(if allowed { "active" } else { "withdrawn" })
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed > 0 {
            sqlx::query(
                "UPDATE host_spaces SET revision = revision + 1 WHERE kind = 'guest'
                 AND state IN ('associating', 'active', 'suspended')",
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;

        let mut result = Ok(authorization);
        for space in database::spaces(&mut self.db).await? {
            let live = matches!(
                space.state,
                State::Associating | State::Active | State::Suspended
            );
            if space.kind == Kind::Guest && live {
                let written = self.files.update_policy(&mut self.system, &space, allowed);
                if let Err(error) = written {
                    result = result.and(Err(error));
                }
            }
        }
        result
    }

    /// Invite one account of the owner's relay. Repeating the same request
    /// returns the same invitation.
    pub async fn create_invitation(
        &mut self,
        peer: Peer,
        invitation_id: &str,
        account_id: &str,
        expires_at_ms: i64,
        now: i64,
    ) -> Result<Invitation, HostError> {
        let account = Account {
            relay_origin: self.inviting_owner(peer).await?.relay_origin,
            account_id: account_id.to_owned(),
        };
        if !is_opaque_id(invitation_id) || !is_opaque_id(account_id) {
            return Err(HostError::InvalidRequest);
        }
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(existing) = find(&mut tx, invitation_id).await? {
            let same = existing.account == account && existing.expires_at_ms == expires_at_ms;
            return same.then_some(existing).ok_or(HostError::Conflict);
        }
        if !database::guests_allowed(&mut tx).await? {
            return Err(HostError::MachineNotAuthorized);
        }
        if expires_at_ms <= now {
            return Err(HostError::InvalidRequest);
        }
        let has_space: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM host_spaces WHERE relay_origin = ? AND account_id = ?
             AND state NOT IN ('retired', 'purged'))",
        )
        .bind(&account.relay_origin)
        .bind(&account.account_id)
        .fetch_one(&mut *tx)
        .await?;
        if has_space {
            return Err(HostError::AccountHasSpace);
        }
        sqlx::query(
            "INSERT INTO host_invitations (invitation_id, relay_origin, account_id, expires_at_ms)
             VALUES (?, ?, ?, ?)",
        )
        .bind(invitation_id)
        .bind(&account.relay_origin)
        .bind(&account.account_id)
        .bind(expires_at_ms)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Invitation {
            invitation_id: invitation_id.to_owned(),
            account,
            state: InvitationState::Pending,
            expires_at_ms,
            space: None,
        })
    }

    /// Cancel an invitation that was not accepted. Afterwards, only the
    /// withdrawal of the space removes the access.
    pub async fn cancel_invitation(
        &mut self,
        peer: Peer,
        invitation_id: &str,
    ) -> Result<(), HostError> {
        self.administrator(peer).await?;
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        let found = find(&mut tx, invitation_id).await?;
        match found.ok_or(HostError::NotFound)?.state {
            InvitationState::Cancelled => return Ok(()),
            InvitationState::Accepted => return Err(HostError::InvitationClosed),
            InvitationState::Pending => {}
        }
        sqlx::query("UPDATE host_invitations SET state = 'cancelled' WHERE invitation_id = ?")
            .bind(invitation_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Invited accounts and the state of their access.
    pub async fn invitations(&mut self, peer: Peer) -> Result<Vec<Invitation>, HostError> {
        self.administrator(peer).await?;
        let rows: Vec<InvitationRow> = sqlx::query_as(select_invitations!(
            "ORDER BY i.expires_at_ms, i.invitation_id"
        ))
        .fetch_all(&mut self.db)
        .await?;
        rows.into_iter().map(invitation).collect()
    }

    async fn administrator(&mut self, peer: Peer) -> Result<(), HostError> {
        match self.authority(peer).await? {
            Authority::Root | Authority::Owner(_) => Ok(()),
            Authority::Guest(_) => Err(HostError::Forbidden),
        }
    }

    /// Consume an invitation and create the space of its account.
    ///
    /// The invitation and the space are committed together. After an error in a
    /// later step, the same acceptance or [`Self::resume`] continues with the
    /// same space. Repeating it later never gives back a withdrawn access.
    pub async fn accept_invitation(
        &mut self,
        peer: Peer,
        acceptance: Acceptance<'_>,
        now: i64,
    ) -> Result<HostedSpace, HostError> {
        let owner = self.inviting_owner(peer).await?;
        // An invitation of another account or relay looks like a missing one.
        let invitation = find(&mut self.db, acceptance.invitation_id)
            .await?
            .filter(|found| {
                found.account.account_id == acceptance.account_id
                    && found.account.relay_origin == owner.relay_origin
            })
            .ok_or(HostError::NotFound)?;
        let claim = AcceptanceClaim {
            machine_id: self.machine_id.clone(),
            invitation_id: invitation.invitation_id,
            account: invitation.account,
        };
        self.relay.acceptance(&claim, acceptance.proof)?;

        let space_id = match (invitation.state, invitation.space) {
            (InvitationState::Accepted, Some((id, State::Provisioning | State::Associating))) => id,
            (InvitationState::Accepted, Some((id, _))) => return self.space(&id).await,
            (InvitationState::Pending, _) if now < invitation.expires_at_ms => {
                self.reserve_space(&claim, now).await?
            }
            _ => return Err(HostError::InvitationClosed),
        };
        self.advance(&space_id, now).await
    }

    async fn reserve_space(
        &mut self,
        claim: &AcceptanceClaim,
        now: i64,
    ) -> Result<ServerSpaceId, HostError> {
        let id = database::new_space_id()?;
        let mut tx = self.db.begin_with("BEGIN IMMEDIATE").await?;
        if !database::guests_allowed(&mut tx).await? {
            return Err(HostError::MachineNotAuthorized);
        }
        let uid = next_uid(&mut tx, &mut self.system).await?;
        database::insert_space(&mut tx, &id, Kind::Guest, uid, Some(&claim.account), now)
            .await
            .map_err(|error| on_duplicate(error, HostError::AccountHasSpace))?;
        sqlx::query(
            "UPDATE host_invitations SET state = 'accepted', space_id = ? WHERE invitation_id = ?",
        )
        .bind(id.as_str())
        .bind(&claim.invitation_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(id)
    }
}
