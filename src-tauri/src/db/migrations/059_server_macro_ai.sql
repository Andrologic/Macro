-- Macro AI access and consumption of a guest space, described in
-- docs/macro-server/macro-ai.md. Desktop installs these tables and never writes
-- to them. No limit is created here: without one, every call is refused.

-- Final for this space. A new invitation opens another, empty space.
CREATE TABLE server_macro_ai_withdrawal (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    withdrawn_at_ms INTEGER NOT NULL,
    -- Zero while the service has not confirmed that it closed the access.
    service_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (service_confirmed IN (0, 1))
);
CREATE TRIGGER server_macro_ai_withdrawal_final BEFORE UPDATE ON server_macro_ai_withdrawal
WHEN NEW.withdrawn_at_ms <> OLD.withdrawn_at_ms OR NEW.service_confirmed < OLD.service_confirmed
BEGIN SELECT RAISE(ABORT, 'immutable_withdrawal'); END;
CREATE TRIGGER server_macro_ai_withdrawal_retained BEFORE DELETE ON server_macro_ai_withdrawal
BEGIN SELECT RAISE(ABORT, 'retained_withdrawal'); END;
-- The last revision is in force. Older ones give their unit to past calls.
CREATE TABLE server_macro_ai_limits (
    revision INTEGER PRIMARY KEY CHECK (revision > 0),
    unit TEXT NOT NULL CHECK (length(unit) > 0),
    ceiling INTEGER NOT NULL CHECK (ceiling >= 0),
    renewal_json TEXT NOT NULL CHECK (json_type(renewal_json) = 'object')
);
CREATE TRIGGER server_macro_ai_limit_order BEFORE INSERT ON server_macro_ai_limits
WHEN NEW.revision <> 1 + (SELECT coalesce(max(revision), 0) FROM server_macro_ai_limits)
BEGIN SELECT RAISE(ABORT, 'limit_order'); END;
CREATE TRIGGER server_macro_ai_limit_immutable BEFORE UPDATE ON server_macro_ai_limits
BEGIN SELECT RAISE(ABORT, 'immutable_limit'); END;
CREATE TRIGGER server_macro_ai_limit_retained BEFORE DELETE ON server_macro_ai_limits
BEGIN SELECT RAISE(ABORT, 'retained_limit'); END;
-- One row per call, written before anything is sent. `reserved` and `missing`
-- calls count for their reservation, `released` ones for nothing. `system_id` is
-- not a foreign key: the consumption outlives a purged run.
CREATE TABLE server_macro_ai_calls (
    call_id TEXT PRIMARY KEY NOT NULL,
    system_id TEXT NOT NULL,
    params_sha256 TEXT NOT NULL CHECK (length(params_sha256) = 64),
    limit_revision INTEGER NOT NULL REFERENCES server_macro_ai_limits(revision),
    reserved_units INTEGER NOT NULL CHECK (reserved_units > 0),
    reserved_at_ms INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'reserved'
        CHECK (state IN ('reserved', 'measured', 'missing', 'released')),
    measured_units INTEGER CHECK (measured_units >= 0),
    CHECK ((state = 'measured') = (measured_units IS NOT NULL))
);
CREATE INDEX server_macro_ai_calls_by_time ON server_macro_ai_calls(reserved_at_ms);
CREATE TRIGGER server_macro_ai_call_final BEFORE UPDATE ON server_macro_ai_calls
WHEN OLD.state IN ('measured', 'released') OR NEW.state = 'reserved'
  OR NEW.call_id <> OLD.call_id OR NEW.system_id <> OLD.system_id
  OR NEW.params_sha256 <> OLD.params_sha256 OR NEW.limit_revision <> OLD.limit_revision
  OR NEW.reserved_units <> OLD.reserved_units OR NEW.reserved_at_ms <> OLD.reserved_at_ms
BEGIN SELECT RAISE(ABORT, 'immutable_macro_ai_call'); END;
