-- What version 5 adds to a database created by version 1 alone. Macro Server uses
-- it. Desktop's Rust transition also handles older profiles. Keep immutable.
-- The indentation matches that transition, as backups compare the index text.
CREATE INDEX IF NOT EXISTS idx_messages_conversation_turn
        ON messages(conversation_id, turn_id);
CREATE TABLE IF NOT EXISTS conversation_compactions (
            conversation_id TEXT PRIMARY KEY,
            up_to_message_id TEXT NOT NULL,
            summary_text TEXT NOT NULL,
            tool_digest_json TEXT NOT NULL,
            used_source_passage_ids_json TEXT NOT NULL,
            interesting_source_passage_ids_json TEXT NOT NULL,
            estimated_tokens_before INTEGER NOT NULL,
            estimated_tokens_after INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            pruned_tool_context_message_ids_json TEXT NOT NULL DEFAULT '[]',
            reserved_tokens INTEGER,
            footprint_before_json TEXT,
            footprint_after_json TEXT,
            degraded_reason TEXT,
            compaction_kind TEXT,
            compaction_pass TEXT,
            summary_format_version INTEGER,
            summary_source TEXT,
            policy_version INTEGER,
            fingerprint_inputs_json TEXT,
            source_hashes_json TEXT,
            model_context_window_tokens INTEGER,
            provider_id TEXT,
            model_id TEXT,
            checkpoint_health TEXT,
            last_trigger TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
CREATE INDEX IF NOT EXISTS idx_conversation_compactions_updated_at
        ON conversation_compactions(updated_at DESC);
CREATE TABLE IF NOT EXISTS conversation_compaction_events (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            trigger TEXT NOT NULL,
            provider_id TEXT,
            model_id TEXT,
            model_context_window_tokens INTEGER,
            tokens_before INTEGER,
            tokens_after INTEGER,
            status TEXT NOT NULL,
            error_code TEXT,
            reason TEXT,
            metadata_json TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
CREATE INDEX IF NOT EXISTS idx_conversation_compaction_events_conversation
        ON conversation_compaction_events(conversation_id, created_at DESC);
ALTER TABLE ai_models ADD COLUMN reasoning_efforts_json TEXT;
ALTER TABLE ai_models ADD COLUMN default_reasoning_effort TEXT;
ALTER TABLE ai_models ADD COLUMN context_window_tokens INTEGER;
ALTER TABLE ai_models ADD COLUMN input_limit_tokens INTEGER;
ALTER TABLE ai_models ADD COLUMN output_limit_tokens INTEGER;
ALTER TABLE ai_models ADD COLUMN context_window_source TEXT;
ALTER TABLE ai_models ADD COLUMN context_limits_updated_at TEXT;
ALTER TABLE terminal_tabs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
