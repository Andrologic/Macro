//! [`InstanceStore`] over the database of a space.
//!
//! Every method runs in one transaction that first checks that the space is
//! still associated with the same instance. A space that was restored, or
//! associated again, therefore answers nothing to an older producer.
use super::{
    identity::Binding,
    mandate::{
        admit_space_proof, admit_space_rights, admit_validation, Mandate, SpaceRights,
        SpaceRightsContext, SpaceRightsProof,
    },
    producer::{
        Committed, DeviceRecord, InstanceStore, Revocation, RightsCommit, SpaceProof, StoreError,
    },
    receipt::{Receipt, ReceiptState},
    rights::{Device, Rights, RightsState},
    session::RelayOrigin,
    Check, Code,
};
use crate::{
    deployment::{recorded_control, recorded_launch, RecordedLaunch},
    error::SpaceError,
    store::SpaceStore,
};
use sqlx::{Row, Sqlite, SqliteConnection, SqlitePool, Transaction};

/// The rows and the scope are read from the same snapshot.
const READ: &str = "BEGIN";
/// Nothing changes between the checks and the writes.
const WRITE: &str = "BEGIN IMMEDIATE";

/// Durable state of the confirmed instance of a space. It keeps the space locked.
#[derive(Debug, Clone)]
pub struct SpaceInstanceStore {
    pool: SqlitePool,
    relay_origin: String,
    account_id: String,
    space_id: String,
    instance_id: String,
}

impl SpaceInstanceStore {
    /// Recover only the public binding of the current instance. The caller
    /// obtains the origin and instance from the host, never from a delivery.
    /// The original grant in the receipt must not replace today's rights.
    pub async fn resume(
        space: &SpaceStore,
        origin: &RelayOrigin,
        instance: &str,
    ) -> Result<(Self, Binding), SpaceError> {
        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT s.account_id, r.receipt_json FROM server_space s
             JOIN server_connect_receipts r ON r.instance_id = s.instance_id
             WHERE s.space_id = ? AND s.relay_origin = ? AND s.instance_id = ?
               AND s.hold <> 'restore'
               AND json_extract(r.receipt_json, '$.operation') = 'association.confirm'
               AND json_extract(r.receipt_json, '$.state') = 'applied' LIMIT 2",
        )
        .bind(space.space().context().space_id().as_str())
        .bind(origin.as_str())
        .bind(instance)
        .fetch_all(space.pool())
        .await?;
        let [(account, raw)] = rows.as_slice() else {
            return Err(SpaceError::InvalidStorage);
        };
        let receipt: serde_json::Value =
            serde_json::from_str(raw).map_err(|_| SpaceError::InvalidStorage)?;
        let message = super::message::Message::new(serde_json::json!({
            "contract":super::CONTRACT, "type":"response", "operation":"association.confirm",
            "account_id":account, "request_id":"request-resume",
            "result":{"receipt":receipt,"replayed":true}
        }))
        .map_err(|_| SpaceError::InvalidStorage)?;
        let binding: Binding =
            super::canonical::typed(&message.result()["receipt"]["result"]["binding"])
                .map_err(|_| SpaceError::InvalidStorage)?;
        if binding.account_id != *account
            || binding.instance_id != instance
            || binding.space_id != space.space().context().space_id().as_str()
        {
            return Err(SpaceError::ForeignDatabase);
        }
        let store = Self::open(space, origin, &binding).await?;
        Ok((store, binding))
    }

    /// Refuse a binding that is not the association recorded in the space, and a
    /// space held after a restoration. This records no association.
    pub async fn open(
        space: &SpaceStore,
        origin: &RelayOrigin,
        binding: &Binding,
    ) -> Result<Self, SpaceError> {
        let store = Self {
            pool: space.pool().clone(),
            relay_origin: origin.as_str().to_owned(),
            account_id: binding.account_id.clone(),
            space_id: binding.space_id.clone(),
            instance_id: binding.instance_id.clone(),
        };
        store.begin(READ).await?;
        Ok(store)
    }

    async fn begin(
        &self,
        statement: &'static str,
    ) -> Result<Transaction<'static, Sqlite>, SpaceError> {
        let mut tx = self.pool.begin_with(statement).await?;
        self.check_scope(&mut tx).await?;
        Ok(tx)
    }

    /// The space still has this exact association, and no restoration holds it.
    async fn check_scope(&self, connection: &mut SqliteConnection) -> Result<(), SpaceError> {
        let associated: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM server_space
             WHERE space_id = ? AND relay_origin = ? AND account_id = ? AND instance_id = ?
               AND hold <> 'restore')",
        )
        .bind(&self.space_id)
        .bind(&self.relay_origin)
        .bind(&self.account_id)
        .bind(&self.instance_id)
        .fetch_one(connection)
        .await?;
        if associated {
            Ok(())
        } else {
            Err(SpaceError::ForeignDatabase)
        }
    }

    pub(super) fn serves(&self, origin: &RelayOrigin, binding: &Binding) -> bool {
        self.relay_origin == origin.as_str()
            && self.account_id == binding.account_id
            && self.space_id == binding.space_id
            && self.instance_id == binding.instance_id
    }

    /// Read the association, the device and the revocations again on the
    /// connection of an effect, so in its transaction when it has one. Return
    /// the device and the last revocation applied.
    pub(crate) async fn reread(
        &self,
        connection: &mut SqliteConnection,
        device: &Device,
    ) -> Result<(Option<DeviceRecord>, i64), StoreError> {
        self.check_scope(connection).await?;
        let record = self.find_device(connection, device).await?;
        Ok((record, self.sequence(connection).await?))
    }

    /// Check that the device still has exactly these rights: the generation, the
    /// state and the permissions. Return the last revocation applied.
    pub(crate) async fn recheck_rights(
        &self,
        connection: &mut SqliteConnection,
        device: &Device,
        rights: &Rights,
    ) -> Check<i64> {
        let (record, sequence) = self.reread(connection, device).await?;
        let unchanged = record
            .is_some_and(|record| record.encryption_key.is_some() && record.rights == *rights);
        super::ensure(unchanged, "stale_rights")?;
        Ok(sequence)
    }

    fn owns(&self, rights: &Rights) -> bool {
        rights.account_id == self.account_id && rights.instance_id == self.instance_id
    }

    /// Whether the rights, the key and the receipt describe the same change.
    fn accepts(&self, commit: &RightsCommit) -> bool {
        let (rights, receipt) = (&commit.target.rights, &commit.receipt);
        self.owns(rights)
            && commit.actor.account_id == self.account_id
            && commit.expected_generation.checked_add(1) == Some(rights.generation)
            && rights.check().is_ok()
            && (rights.state == RightsState::Granted) == commit.target.encryption_key.is_some()
            && receipt.actor == commit.actor
            && receipt.instance_id.as_ref() == Some(&self.instance_id)
            && receipt.state == ReceiptState::Applied
            && serde_json::to_value(rights).is_ok_and(|result| result == receipt.result)
    }

    async fn find_device(
        &self,
        connection: &mut SqliteConnection,
        device: &Device,
    ) -> Result<Option<DeviceRecord>, StoreError> {
        if device.account_id != self.account_id {
            return Ok(None);
        }
        let row: Option<(i64, String, Option<String>)> = sqlx::query_as(
            "SELECT generation, permissions_json, encryption_key FROM server_devices
             WHERE instance_id = ? AND session_id = ? AND device_id = ?",
        )
        .bind(&self.instance_id)
        .bind(&device.session_id)
        .bind(&device.device_id)
        .fetch_optional(connection)
        .await?;
        row.map(|(generation, permissions, encryption_key)| {
            Ok(DeviceRecord {
                rights: self.rights(device.clone(), generation, &permissions)?,
                encryption_key,
            })
        })
        .transpose()
    }

    fn rights(
        &self,
        device: Device,
        generation: i64,
        permissions: &str,
    ) -> Result<Rights, StoreError> {
        let permissions: Vec<_> = serde_json::from_str(permissions)?;
        Ok(Rights {
            account_id: device.account_id,
            session_id: device.session_id,
            device_id: device.device_id,
            instance_id: self.instance_id.clone(),
            generation,
            state: if permissions.is_empty() {
                RightsState::Revoked
            } else {
                RightsState::Granted
            },
            permissions,
        })
    }

    async fn find_receipt(
        &self,
        connection: &mut SqliteConnection,
        operation_id: &str,
    ) -> Result<Option<Receipt>, StoreError> {
        let receipt: Option<String> = sqlx::query_scalar(
            "SELECT receipt_json FROM server_connect_receipts
             WHERE instance_id = ?1 AND operation_id = ?2
             UNION ALL
             SELECT receipt_json FROM server_operations
             WHERE operation_id = ?2 AND (kind GLOB 'publication.*' OR kind IN
                 ('schedule.create', 'schedule.clear', 'deployment.suspend', 'deployment.resume'))
               AND json_extract(receipt_json, '$.instance_id') = ?1",
        )
        .bind(&self.instance_id)
        .bind(operation_id)
        .fetch_optional(&mut *connection)
        .await?;
        if let Some(receipt) = receipt {
            return Ok(Some(serde_json::from_str(&receipt)?));
        }
        match recorded_launch(connection, operation_id).await {
            Ok(None) => Ok(None),
            // As for a launch, only its service follows an open operation.
            Err(Code("operation_conflict")) => {
                match recorded_control(connection, operation_id).await {
                    Ok(found) => Ok(found.map(|found| found.receipt)),
                    Err(Code("operation_conflict")) => Ok(None),
                    Err(_) => Err(StoreError),
                }
            }
            Ok(Some(RecordedLaunch::Settled(receipt))) => Ok(Some(receipt)),
            // Only the service of the launches knows whether the start is over.
            Ok(Some(RecordedLaunch::Started { pending, .. })) => Ok(Some(pending)),
            Err(_) => Err(StoreError),
        }
    }

    /// Agreement of the active revision, with the latest time recorded.
    async fn find_mandate(
        &self,
        connection: &mut SqliteConnection,
        deployment: &str,
    ) -> Result<Option<(Mandate, i64)>, StoreError> {
        let row = sqlx::query(
            "SELECT d.mandate, m.mandate_id, m.revision, m.deployment_revision, m.plan_sha256,
                    m.validated_at, m.expires_at, m.revoked_at, m.applied_through_sequence,
                    (SELECT clock_floor_ms FROM server_space WHERE singleton = 1) AS floor
             FROM server_deployments d
             JOIN server_deployment_revisions r
               ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
             JOIN server_mandates m
               ON m.mandate_id = json_extract(r.configuration_json, '$.mandate.mandate_id')
              AND m.instance_id = json_extract(r.configuration_json, '$.mandate.instance_id')
              AND m.deployment_id = d.deployment_id AND m.deployment_revision = r.revision
              AND m.plan_sha256 = r.plan_sha256
             WHERE d.deployment_id = ? AND m.instance_id = ? AND d.mandate <> 'none'",
        )
        .bind(deployment)
        .bind(&self.instance_id)
        .fetch_optional(connection)
        .await?;
        let Some(row) = row else { return Ok(None) };
        let revoked_at: Option<String> = row.try_get("revoked_at")?;
        // Never invent a date for a local suspension, or report it as active.
        if row.try_get::<&str, _>("mandate")? != "active" && revoked_at.is_none() {
            return Err(StoreError);
        }
        let mandate = Mandate {
            mandate_id: row.try_get("mandate_id")?,
            revision: row.try_get("revision")?,
            account_id: self.account_id.clone(),
            instance_id: self.instance_id.clone(),
            space_id: self.space_id.clone(),
            deployment_id: deployment.to_owned(),
            deployment_revision: row.try_get("deployment_revision")?,
            plan_sha256: row.try_get("plan_sha256")?,
            state: if revoked_at.is_some() {
                super::mandate::MandateState::Revoked
            } else {
                super::mandate::MandateState::Active
            },
            validated_at: row.try_get("validated_at")?,
            expires_at: row.try_get("expires_at")?,
            revoked_at,
            applied_through_sequence: row.try_get("applied_through_sequence")?,
        };
        Ok(Some((mandate, row.try_get("floor")?)))
    }

    async fn sequence(&self, connection: &mut SqliteConnection) -> Result<i64, StoreError> {
        Ok(sqlx::query_scalar(
            "SELECT coalesce(max(sequence), 0) FROM server_revocations WHERE instance_id = ?",
        )
        .bind(&self.instance_id)
        .fetch_one(connection)
        .await?)
    }

    async fn revoke(
        &self,
        connection: &mut SqliteConnection,
        revocation: &Revocation,
    ) -> Result<(), StoreError> {
        // The schema refuses a gap in the sequence.
        sqlx::query(
            "INSERT INTO server_revocations (instance_id, sequence, operation_id, mandate_id,
                 mandate_revision, deployment_id, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&self.instance_id)
        .bind(revocation.sequence)
        .bind(&revocation.operation_id)
        .bind(&revocation.mandate_id)
        .bind(revocation.mandate_revision)
        .bind(&revocation.deployment_id)
        .bind(&revocation.revoked_at)
        .execute(&mut *connection)
        .await?;
        // Whatever its revision. The first revocation is final.
        sqlx::query(
            "UPDATE server_mandates SET revoked_at = ?, applied_through_sequence = ?
             WHERE instance_id = ? AND mandate_id = ? AND revoked_at IS NULL",
        )
        .bind(&revocation.revoked_at)
        .bind(revocation.sequence)
        .bind(&self.instance_id)
        .bind(&revocation.mandate_id)
        .execute(&mut *connection)
        .await?;
        // A deployment authorized again under another mandate stays authorized.
        sqlx::query(
            "UPDATE server_deployments SET mandate = 'revoked'
             WHERE mandate = 'active'
               AND (deployment_id = ?2 OR deployment_id = (SELECT deployment_id
                    FROM server_mandates WHERE instance_id = ?1 AND mandate_id = ?3))
               AND NOT EXISTS (SELECT 1 FROM server_mandates AS other
                    WHERE other.instance_id = ?1 AND other.revoked_at IS NULL
                      AND other.deployment_id = server_deployments.deployment_id
                      AND other.deployment_revision = server_deployments.active_revision)",
        )
        .bind(&self.instance_id)
        .bind(&revocation.deployment_id)
        .bind(&revocation.mandate_id)
        .execute(connection)
        .await?;
        Ok(())
    }
}

impl InstanceStore for SpaceInstanceStore {
    async fn device(&self, device: &Device) -> Result<Option<DeviceRecord>, StoreError> {
        let mut tx = self.begin(READ).await?;
        self.find_device(&mut tx, device).await
    }

    async fn receipt(&self, operation_id: &str) -> Result<Option<Receipt>, StoreError> {
        let mut tx = self.begin(READ).await?;
        self.find_receipt(&mut tx, operation_id).await
    }

    async fn commit_rights(&self, commit: RightsCommit) -> Result<Committed, StoreError> {
        if !self.accepts(&commit) {
            return Err(StoreError);
        }
        let RightsCommit {
            actor,
            actor_generation,
            expected_generation,
            target,
            receipt,
        } = commit;
        let rights = &target.rights;
        let device = Device {
            account_id: rights.account_id.clone(),
            session_id: rights.session_id.clone(),
            device_id: rights.device_id.clone(),
        };
        let mut tx = self.begin(WRITE).await?;
        if let Some(stored) = self.find_receipt(&mut tx, &receipt.operation_id).await? {
            return Ok(Committed::Existing(Box::new(stored)));
        }
        let generation = |record: Option<DeviceRecord>| record.map(|it| it.rights.generation);
        let acting = generation(self.find_device(&mut tx, &actor).await?);
        let current = generation(self.find_device(&mut tx, &device).await?);
        if acting != Some(actor_generation) || current.unwrap_or(0) != expected_generation {
            return Ok(Committed::Stale);
        }
        // Without its publication, the new generation is pending for Connect.
        sqlx::query(
            "INSERT INTO server_devices (instance_id, session_id, device_id, generation,
                 permissions_json, encryption_key)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (instance_id, session_id, device_id) DO UPDATE SET
                 generation = excluded.generation,
                 permissions_json = excluded.permissions_json,
                 encryption_key = excluded.encryption_key",
        )
        .bind(&self.instance_id)
        .bind(&rights.session_id)
        .bind(&rights.device_id)
        .bind(rights.generation)
        .bind(serde_json::to_string(&rights.permissions)?)
        .bind(&target.encryption_key)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO server_connect_receipts (instance_id, operation_id, receipt_json)
             VALUES (?, ?, ?)",
        )
        .bind(&self.instance_id)
        .bind(&receipt.operation_id)
        .bind(serde_json::to_string(&receipt)?)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Committed::Applied)
    }

    /// Only the latest generation of each device, revocations first.
    async fn unpublished_rights(&self) -> Result<Vec<Rights>, StoreError> {
        let mut tx = self.begin(READ).await?;
        let rows: Vec<(String, String, i64, String)> = sqlx::query_as(
            "SELECT session_id, device_id, generation, permissions_json FROM server_devices
             WHERE instance_id = ? AND published_generation < generation
             ORDER BY encryption_key IS NOT NULL, session_id, device_id",
        )
        .bind(&self.instance_id)
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(session_id, device_id, generation, permissions)| {
                let device = Device {
                    account_id: self.account_id.clone(),
                    session_id,
                    device_id,
                };
                self.rights(device, generation, &permissions)
            })
            .collect()
    }

    async fn rights_published(&self, rights: &Rights) -> Result<(), StoreError> {
        if !self.owns(rights) {
            return Err(StoreError);
        }
        let mut tx = self.begin(WRITE).await?;
        // A generation always names the same rights.
        sqlx::query(
            "UPDATE server_devices SET published_generation = generation
             WHERE instance_id = ? AND session_id = ? AND device_id = ? AND generation = ?",
        )
        .bind(&self.instance_id)
        .bind(&rights.session_id)
        .bind(&rights.device_id)
        .bind(rights.generation)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn mandate(&self, deployment: &str) -> Result<Option<(Mandate, i64)>, StoreError> {
        let mut tx = self.begin(READ).await?;
        self.find_mandate(&mut tx, deployment).await
    }

    async fn active_mandates(&self) -> Result<Vec<Mandate>, StoreError> {
        let mut tx = self.begin(READ).await?;
        let deployments: Vec<String> = sqlx::query_scalar(
            "SELECT deployment_id FROM server_deployments WHERE mandate = 'active'
             ORDER BY deployment_id",
        )
        .fetch_all(&mut *tx)
        .await?;
        let mut active = Vec::new();
        for deployment in deployments {
            let found = self.find_mandate(&mut tx, &deployment).await?;
            active.extend(
                found
                    .map(|(mandate, _)| mandate)
                    .filter(|it| !it.is_revoked()),
            );
        }
        Ok(active)
    }

    async fn clock_floor(&self) -> Result<i64, StoreError> {
        let mut tx = self.begin(READ).await?;
        Ok(
            sqlx::query_scalar("SELECT clock_floor_ms FROM server_space WHERE singleton = 1")
                .fetch_one(&mut *tx)
                .await?,
        )
    }

    async fn revocation_sequence(&self) -> Result<i64, StoreError> {
        let mut tx = self.begin(READ).await?;
        self.sequence(&mut tx).await
    }

    async fn apply_revocations(
        &self,
        after: i64,
        revocations: Vec<Revocation>,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(WRITE).await?;
        if self.sequence(&mut tx).await? != after {
            return Err(StoreError);
        }
        for revocation in &revocations {
            self.revoke(&mut tx, revocation).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn withdraw(&self) -> Result<(), StoreError> {
        let mut tx = self.begin(WRITE).await?;
        crate::recovery::withdraw_in(&mut tx)
            .await
            .map_err(|_| StoreError)?;
        tx.commit().await.map_err(SpaceError::from)?;
        Ok(())
    }

    async fn mandate_revoked(&self, id: &str) -> Result<bool, StoreError> {
        let mut tx = self.begin(READ).await?;
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM server_revocations WHERE instance_id = ?1 AND mandate_id = ?2)
                 OR EXISTS(SELECT 1 FROM server_mandates WHERE instance_id = ?1 AND mandate_id = ?2
                           AND revoked_at IS NOT NULL)",
        )
        .bind(&self.instance_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?)
    }

    async fn renew_mandate(&self, previous: &Mandate, renewed: &Mandate) -> Result<(), StoreError> {
        self.write_renewal(previous, renewed, None).await
    }

    async fn space_rights(&self) -> Result<SpaceRights, StoreError> {
        let mut tx = self.begin(READ).await?;
        let (space, _) = self.read_rights(&mut tx).await?;
        tx.commit().await?;
        Ok(space)
    }

    async fn renew_space(
        &self,
        previous: &SpaceRights,
        proof: &SpaceRightsProof,
        mut context: SpaceRightsContext<'_>,
    ) -> Result<(), StoreError> {
        let mut tx = self.begin(WRITE).await?;
        let (space, floor) = self.read_rights(&mut tx).await?;
        if space != *previous || self.sequence(&mut tx).await? != context.applied_through {
            return Err(StoreError);
        }
        context.last_observed = context.last_observed.max(floor);
        let validated = admit_space_proof(&space, proof, &context).map_err(|_| StoreError)?;
        write_rights(&mut tx, validated).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn renew_with_rights(
        &self,
        previous: &Mandate,
        renewed: &Mandate,
        proof: SpaceProof<'_>,
    ) -> Result<(), StoreError> {
        self.write_renewal(previous, renewed, Some(proof)).await
    }
}

impl SpaceInstanceStore {
    // begin() already checked the complete association in this transaction.
    async fn read_rights(
        &self,
        connection: &mut SqliteConnection,
    ) -> Result<(SpaceRights, i64), StoreError> {
        let (rights_generation, rights_validated_at_ms, floor) = sqlx::query_as(
            "SELECT rights_generation, rights_validated_at_ms, clock_floor_ms
             FROM server_space WHERE singleton = 1 AND hold = 'none'",
        )
        .fetch_one(connection)
        .await?;
        Ok((
            SpaceRights {
                relay_origin: self.relay_origin.clone(),
                account_id: self.account_id.clone(),
                instance_id: self.instance_id.clone(),
                space_id: self.space_id.clone(),
                rights_generation,
                rights_validated_at_ms,
            },
            floor,
        ))
    }

    async fn write_renewal(
        &self,
        previous: &Mandate,
        renewed: &Mandate,
        proof: Option<SpaceProof<'_>>,
    ) -> Result<(), StoreError> {
        // Only the validation may differ.
        let expected = Mandate {
            validated_at: renewed.validated_at.clone(),
            expires_at: renewed.expires_at.clone(),
            applied_through_sequence: renewed.applied_through_sequence,
            ..previous.clone()
        };
        if *renewed != expected
            || renewed.is_revoked()
            || renewed.check().is_err()
            || renewed.account_id != self.account_id
            || renewed.space_id != self.space_id
            || renewed.instance_id != self.instance_id
        {
            return Err(StoreError);
        }
        let mut tx = self.begin(WRITE).await?;
        if self.sequence(&mut tx).await? != renewed.applied_through_sequence {
            return Err(StoreError);
        }
        if let Some(SpaceProof {
            previous: expected_space,
            request,
            response,
            mut context,
        }) = proof
        {
            let (space, floor) = self.read_rights(&mut tx).await?;
            context.last_observed = context.last_observed.max(floor);
            if &space != expected_space
                || context.applied_through != renewed.applied_through_sequence
                || admit_validation(
                    previous,
                    request,
                    response,
                    context.started,
                    context.now,
                    context.applied_through,
                )
                .map_err(|_| StoreError)?
                    != *renewed
            {
                return Err(StoreError);
            }
            let validated =
                admit_space_rights(&space, request, response, &context).map_err(|_| StoreError)?;
            write_rights(&mut tx, validated).await?;
        }
        let updated = sqlx::query(
            "UPDATE server_mandates
             SET validated_at = ?, expires_at = ?, applied_through_sequence = ?
             WHERE instance_id = ? AND mandate_id = ? AND revision = ? AND deployment_id = ?
               AND deployment_revision = ? AND plan_sha256 = ? AND validated_at = ?
               AND expires_at = ? AND applied_through_sequence = ? AND revoked_at IS NULL",
        )
        .bind(&renewed.validated_at)
        .bind(&renewed.expires_at)
        .bind(renewed.applied_through_sequence)
        .bind(&self.instance_id)
        .bind(&previous.mandate_id)
        .bind(previous.revision)
        .bind(&previous.deployment_id)
        .bind(previous.deployment_revision)
        .bind(&previous.plan_sha256)
        .bind(&previous.validated_at)
        .bind(&previous.expires_at)
        .bind(previous.applied_through_sequence)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated != 1 {
            return Err(StoreError);
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn write_rights(connection: &mut SqliteConnection, validated: i64) -> Result<(), StoreError> {
    sqlx::query("UPDATE server_space SET rights_validated_at_ms = ? WHERE singleton = 1")
        .bind(validated)
        .execute(connection)
        .await?;
    Ok(())
}

impl From<SpaceError> for StoreError {
    fn from(_: SpaceError) -> Self {
        Self
    }
}

impl From<sqlx::Error> for StoreError {
    fn from(_: sqlx::Error) -> Self {
        Self
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(_: serde_json::Error) -> Self {
        Self
    }
}
