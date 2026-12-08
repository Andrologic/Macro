-- Embedded counterparts of the Argentic runtime recovery and answer-ID schemas.
-- Source: Andrologic/argentic 8074f12, crates/argentic-runtime/assets/schema.

CREATE TABLE IF NOT EXISTS engine_flow030_call_recovery (
       call_id TEXT NOT NULL PRIMARY KEY REFERENCES engine_flow030_calls(call_id),
       executor_json TEXT CHECK(json_valid(executor_json)),
       physical_end TEXT CHECK(physical_end IN ('transportJoined','linuxReaper'))
     );

CREATE TABLE IF NOT EXISTS engine_flow030_stop_resolutions (
       system_id TEXT NOT NULL PRIMARY KEY, invocation_id TEXT NOT NULL,
       stop_request_id TEXT NOT NULL REFERENCES engine_flow030_system_stop_requests(request_id),
       resolution_json TEXT NOT NULL CHECK(json_valid(resolution_json)),
       FOREIGN KEY(system_id,invocation_id) REFERENCES engine_flow030_runs(system_id,invocation_id)
     );

CREATE TABLE engine_stop_quarantine (
    system_id TEXT PRIMARY KEY NOT NULL,
    invocation_id TEXT NOT NULL,
    FOREIGN KEY(system_id, invocation_id)
        REFERENCES engine_flow030_runs(system_id, invocation_id)
);

CREATE TABLE engine_human_answer_ids (
    system_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    answer_id TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL CHECK(length(payload_sha256) = 64),
    receipt_id TEXT NOT NULL,
    PRIMARY KEY(system_id, answer_id),
    FOREIGN KEY(system_id, invocation_id, receipt_id)
        REFERENCES engine_flow030_human_submissions(system_id, invocation_id, receipt_id)
) WITHOUT ROWID;
CREATE TRIGGER engine_human_answer_id_immutable
    BEFORE UPDATE ON engine_human_answer_ids
BEGIN SELECT RAISE(ABORT,'immutable human answer id'); END;
CREATE TRIGGER engine_human_answer_id_retained
    BEFORE DELETE ON engine_human_answer_ids
    WHEN NOT EXISTS (
        SELECT 1 FROM operate_run_deletions
        WHERE system_id=OLD.system_id AND invocation_id=OLD.invocation_id
    )
BEGIN SELECT RAISE(ABORT,'retained human answer id'); END;
