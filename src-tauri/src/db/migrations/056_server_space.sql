-- Storage of a Macro Server space, specified in docs/macro-server/spaces.md.
-- Desktop installs these tables and never writes to them.
CREATE TABLE server_space (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    space_id TEXT NOT NULL CHECK (length(space_id) = 26 AND space_id NOT GLOB '*[^a-z2-7]*'),
    hold TEXT NOT NULL DEFAULT 'association' CHECK (hold IN ('none', 'association', 'restore')),
    relay_origin TEXT,
    account_id TEXT,
    instance_id TEXT,
    rights_generation INTEGER NOT NULL DEFAULT 0 CHECK (rights_generation >= 0),
    rights_validated_at_ms INTEGER,
    clock_floor_ms INTEGER NOT NULL DEFAULT 0,
    CHECK (hold <> 'none' OR (relay_origin IS NOT NULL AND account_id IS NOT NULL
        AND instance_id IS NOT NULL AND rights_validated_at_ms IS NOT NULL))
);
CREATE TABLE server_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    actor_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    params_sha256 TEXT NOT NULL CHECK (length(params_sha256) = 64),
    state TEXT NOT NULL DEFAULT 'accepted'
        CHECK (state IN ('accepted', 'succeeded', 'failed', 'unknown')),
    receipt_json TEXT CHECK (receipt_json IS NULL OR json_type(receipt_json) = 'object'),
    created_at_ms INTEGER NOT NULL,
    CHECK ((state = 'accepted') = (receipt_json IS NULL))
);
CREATE TRIGGER server_operation_identity BEFORE UPDATE ON server_operations
WHEN NEW.operation_id <> OLD.operation_id OR NEW.actor_id <> OLD.actor_id
  OR NEW.kind <> OLD.kind OR NEW.target_id <> OLD.target_id
  OR NEW.params_sha256 <> OLD.params_sha256 OR OLD.state IN ('succeeded', 'failed')
BEGIN SELECT RAISE(ABORT, 'immutable_operation'); END;
CREATE TABLE server_connections (
    connection_id TEXT PRIMARY KEY NOT NULL,
    class TEXT NOT NULL CHECK (class IN ('model', 'mcp')),
    binding_sha256 TEXT NOT NULL CHECK (length(binding_sha256) = 64),
    state TEXT NOT NULL DEFAULT 'reauth_required'
        CHECK (state IN ('active', 'reauth_required', 'revoked')),
    generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
    pending_generation INTEGER,
    pending_operation_id TEXT REFERENCES server_operations(operation_id),
    CHECK (state <> 'active' OR generation > 0),
    CHECK (pending_generation IS NULL OR pending_generation = generation + 1),
    CHECK ((pending_generation IS NULL) = (pending_operation_id IS NULL))
);
CREATE TRIGGER server_connection_identity BEFORE UPDATE ON server_connections
WHEN NEW.connection_id <> OLD.connection_id OR NEW.class <> OLD.class
  OR NEW.binding_sha256 <> OLD.binding_sha256 OR NEW.generation < OLD.generation
BEGIN SELECT RAISE(ABORT, 'immutable_connection'); END;
CREATE TABLE server_deployments (
    deployment_id TEXT PRIMARY KEY NOT NULL,
    system_key TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'enabled' CHECK (state IN ('enabled', 'suspended', 'removed')),
    mandate TEXT NOT NULL DEFAULT 'none' CHECK (mandate IN ('none', 'active', 'revoked')),
    active_revision INTEGER NOT NULL CHECK (active_revision > 0),
    CHECK (state <> 'removed' OR mandate <> 'active'),
    FOREIGN KEY (deployment_id, active_revision)
        REFERENCES server_deployment_revisions(deployment_id, revision) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX server_one_deployment_per_system ON server_deployments(system_key)
    WHERE state <> 'removed';
CREATE TABLE server_deployment_revisions (
    deployment_id TEXT NOT NULL REFERENCES server_deployments(deployment_id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    blueprint_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
    configuration_json TEXT NOT NULL CHECK (json_type(configuration_json) = 'object'),
    PRIMARY KEY (deployment_id, revision),
    FOREIGN KEY (blueprint_id, number) REFERENCES architect_versions(blueprint_id, number) ON DELETE RESTRICT
);
CREATE TRIGGER server_revision_immutable BEFORE UPDATE ON server_deployment_revisions
BEGIN SELECT RAISE(ABORT, 'immutable_revision'); END;
CREATE TABLE server_revision_connections (
    deployment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    slot TEXT NOT NULL,
    connection_id TEXT NOT NULL REFERENCES server_connections(connection_id),
    PRIMARY KEY (deployment_id, revision, slot),
    FOREIGN KEY (deployment_id, revision)
        REFERENCES server_deployment_revisions(deployment_id, revision) ON DELETE CASCADE
);
CREATE TABLE server_runs (
    system_id TEXT PRIMARY KEY NOT NULL REFERENCES architect_launch_runs(system_id),
    deployment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    operation_id TEXT UNIQUE REFERENCES server_operations(operation_id),
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    FOREIGN KEY (deployment_id, revision)
        REFERENCES server_deployment_revisions(deployment_id, revision)
);
CREATE UNIQUE INDEX server_one_active_run ON server_runs(deployment_id) WHERE ended_at_ms IS NULL;
