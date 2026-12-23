-- Durable state of the Connect instance of a Macro Server space, described in
-- docs/macro-server/connect.md. Desktop installs these tables and never writes
-- to them. The account and the space are those of server_space. Every row names
-- its instance, so that a new association inherits nothing from the old one.
CREATE TABLE server_devices (
    instance_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    -- Pending for Connect while it is behind the generation.
    published_generation INTEGER NOT NULL DEFAULT 0
        CHECK (published_generation BETWEEN 0 AND generation),
    -- An empty list is a revocation, which also forgets the key.
    permissions_json TEXT NOT NULL CHECK (json_type(permissions_json) = 'array'),
    encryption_key TEXT CHECK (length(encryption_key) = 43),
    PRIMARY KEY (instance_id, session_id, device_id),
    CHECK ((json_array_length(permissions_json) = 0) = (encryption_key IS NULL))
);
CREATE TRIGGER server_device_generation BEFORE UPDATE ON server_devices
WHEN NEW.instance_id <> OLD.instance_id OR NEW.session_id <> OLD.session_id
  OR NEW.device_id <> OLD.device_id
  OR NEW.generation NOT IN (OLD.generation, OLD.generation + 1)
  OR NEW.published_generation < OLD.published_generation
  OR (NEW.generation = OLD.generation AND (NEW.permissions_json <> OLD.permissions_json
      OR NEW.encryption_key IS NOT OLD.encryption_key))
BEGIN SELECT RAISE(ABORT, 'stale_device_rights'); END;
-- A deleted row would let an old generation be granted again.
CREATE TRIGGER server_device_retained BEFORE DELETE ON server_devices
BEGIN SELECT RAISE(ABORT, 'retained_device_rights'); END;
CREATE TABLE server_connect_receipts (
    instance_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    receipt_json TEXT NOT NULL CHECK (json_type(receipt_json) = 'object'),
    PRIMARY KEY (instance_id, operation_id),
    CHECK (json_extract(receipt_json, '$.instance_id') IS instance_id),
    CHECK (json_extract(receipt_json, '$.operation_id') IS operation_id),
    CHECK (coalesce(json_extract(receipt_json, '$.state'), '')
        IN ('pending', 'applied', 'rejected', 'unknown'))
);
CREATE TRIGGER server_connect_receipt_identity BEFORE UPDATE ON server_connect_receipts
WHEN NEW.instance_id <> OLD.instance_id OR NEW.operation_id <> OLD.operation_id
  OR json_extract(OLD.receipt_json, '$.state') IN ('applied', 'rejected')
  OR json_extract(NEW.receipt_json, '$.operation') IS NOT json_extract(OLD.receipt_json, '$.operation')
  OR json_extract(NEW.receipt_json, '$.actor') IS NOT json_extract(OLD.receipt_json, '$.actor')
  OR json_extract(NEW.receipt_json, '$.parameters_sha256')
      IS NOT json_extract(OLD.receipt_json, '$.parameters_sha256')
BEGIN SELECT RAISE(ABORT, 'immutable_receipt'); END;
CREATE TRIGGER server_connect_receipt_retained BEFORE DELETE ON server_connect_receipts
BEGIN SELECT RAISE(ABORT, 'retained_receipt'); END;
-- Every revocation read from Connect, including those of unknown mandates. The
-- last sequence is the one the instance has applied.
CREATE TABLE server_revocations (
    instance_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    operation_id TEXT NOT NULL,
    mandate_id TEXT NOT NULL,
    mandate_revision INTEGER NOT NULL,
    deployment_id TEXT NOT NULL,
    revoked_at TEXT NOT NULL,
    PRIMARY KEY (instance_id, sequence)
);
CREATE INDEX server_revocations_by_mandate ON server_revocations(instance_id, mandate_id);
CREATE TRIGGER server_revocation_order BEFORE INSERT ON server_revocations
WHEN NEW.sequence <> 1 + (SELECT coalesce(max(sequence), 0) FROM server_revocations
    WHERE instance_id = NEW.instance_id)
BEGIN SELECT RAISE(ABORT, 'revocation_order'); END;
CREATE TRIGGER server_revocation_immutable BEFORE UPDATE ON server_revocations
BEGIN SELECT RAISE(ABORT, 'immutable_revocation'); END;
CREATE TRIGGER server_revocation_retained BEFORE DELETE ON server_revocations
BEGIN SELECT RAISE(ABORT, 'retained_revocation'); END;
CREATE TABLE server_mandates (
    instance_id TEXT NOT NULL,
    mandate_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    deployment_id TEXT NOT NULL,
    deployment_revision INTEGER NOT NULL CHECK (deployment_revision > 0),
    plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
    validated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    -- Set once, for every revision of the mandate.
    revoked_at TEXT,
    applied_through_sequence INTEGER NOT NULL CHECK (applied_through_sequence >= 0),
    PRIMARY KEY (instance_id, mandate_id)
);
CREATE INDEX server_mandates_by_deployment ON server_mandates(instance_id, deployment_id);
-- Connect may revoke a mandate before the instance records it.
CREATE TRIGGER server_mandate_already_revoked BEFORE INSERT ON server_mandates
WHEN NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM server_revocations
    WHERE instance_id = NEW.instance_id AND mandate_id = NEW.mandate_id)
BEGIN SELECT RAISE(ABORT, 'mandate_revoked'); END;
CREATE TRIGGER server_mandate_identity BEFORE UPDATE ON server_mandates
WHEN OLD.revoked_at IS NOT NULL OR NEW.instance_id <> OLD.instance_id
  OR NEW.mandate_id <> OLD.mandate_id OR NEW.deployment_id <> OLD.deployment_id
  OR NEW.revision < OLD.revision
  OR NEW.applied_through_sequence < OLD.applied_through_sequence
BEGIN SELECT RAISE(ABORT, 'immutable_mandate'); END;

-- Version 56 kept the issued mandate inside each immutable revision. Import
-- only the current agreement of this instance, without extending its lifetime.
-- A restored space has already lost its association and active mandates.
WITH current AS (
    SELECT d.deployment_id, r.revision, r.plan_sha256,
           json_extract(r.configuration_json, '$.mandate') AS m
    FROM server_deployments d JOIN server_deployment_revisions r
      ON r.deployment_id = d.deployment_id AND r.revision = d.active_revision
    WHERE d.mandate = 'active'
      AND json_extract(r.configuration_json, '$.format') = 'macro-server-deployment/1'
      AND json_type(r.configuration_json, '$.mandate') = 'object'
)
INSERT INTO server_mandates
    (instance_id, mandate_id, revision, deployment_id, deployment_revision,
     plan_sha256, validated_at, expires_at, applied_through_sequence)
SELECT s.instance_id, json_extract(m, '$.mandate_id'), json_extract(m, '$.revision'),
       c.deployment_id, c.revision, c.plan_sha256, json_extract(m, '$.validated_at'),
       json_extract(m, '$.expires_at'), json_extract(m, '$.applied_through_sequence')
FROM current c CROSS JOIN server_space s
WHERE s.hold <> 'restore'
  AND json_extract(m, '$.state') = 'active' AND json_type(m, '$.revoked_at') = 'null'
  AND json_extract(m, '$.account_id') = s.account_id
  AND json_extract(m, '$.space_id') = s.space_id
  AND json_extract(m, '$.instance_id') = s.instance_id
  AND json_extract(m, '$.deployment_id') = c.deployment_id
  AND json_extract(m, '$.deployment_revision') = c.revision
  AND json_extract(m, '$.plan_sha256') = c.plan_sha256;
