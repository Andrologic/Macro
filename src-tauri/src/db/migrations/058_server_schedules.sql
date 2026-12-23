-- Scheduled departures of a Macro Server space. Complements 053 and 056.
-- Desktop installs these tables and never writes to them.

-- Server side of a row of `architect_launch_schedules`, which keeps the timing
-- and the suspension. The deployment is explicit, so that a system removed and
-- deployed again does not inherit a schedule nobody agreed to.
CREATE TABLE server_schedules (
    schedule_id TEXT PRIMARY KEY NOT NULL
        REFERENCES architect_launch_schedules(id) ON DELETE CASCADE,
    deployment_id TEXT NOT NULL REFERENCES server_deployments(deployment_id),
    handled_through_ms INTEGER
);
-- One row per reserved deadline, or per range of deadlines refused together.
-- `schedule_id` is not a foreign key: results outlive their schedule.
-- `system_id` is the run started, or the one that prevented the departure.
CREATE TABLE server_departures (
    schedule_id TEXT NOT NULL,
    first_due_at_ms INTEGER NOT NULL,
    due_at_ms INTEGER NOT NULL,
    deployment_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    account_id TEXT,
    instance_id TEXT,
    space_id TEXT,
    state TEXT NOT NULL
        CHECK (state IN ('reserved', 'started', 'failed', 'interrupted', 'refused')),
    code TEXT,
    system_id TEXT,
    PRIMARY KEY (schedule_id, due_at_ms),
    FOREIGN KEY (deployment_id, revision)
        REFERENCES server_deployment_revisions(deployment_id, revision),
    CHECK (first_due_at_ms = due_at_ms OR (state = 'refused' AND first_due_at_ms < due_at_ms)),
    CHECK (state = 'refused' OR
        (account_id IS NOT NULL AND instance_id IS NOT NULL AND space_id IS NOT NULL)),
    CHECK ((code IS NOT NULL) = (state IN ('failed', 'refused'))),
    CHECK (state <> 'started' OR system_id IS NOT NULL),
    CHECK (state NOT IN ('failed', 'interrupted') OR system_id IS NULL)
);
CREATE UNIQUE INDEX server_one_reserved_departure ON server_departures(deployment_id)
    WHERE state = 'reserved';
CREATE TRIGGER server_departure_final BEFORE UPDATE ON server_departures
WHEN OLD.state <> 'reserved' OR NEW.schedule_id <> OLD.schedule_id
  OR NEW.due_at_ms <> OLD.due_at_ms OR NEW.deployment_id <> OLD.deployment_id
  OR NEW.revision <> OLD.revision OR NEW.account_id IS NOT OLD.account_id
  OR NEW.instance_id IS NOT OLD.instance_id OR NEW.space_id IS NOT OLD.space_id
  OR (OLD.system_id IS NOT NULL AND NEW.system_id IS NOT OLD.system_id)
BEGIN SELECT RAISE(ABORT, 'immutable_departure'); END;
