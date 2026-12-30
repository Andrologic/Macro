/// Read-only eligibility for a new turn. The browser must also check its actual
/// recovery copies: reserve_response creates an unsaved marker before dispatch,
/// and writing a copy to browser storage need not change that marker.
pub(crate) async fn retryable_message(
    db: &mut sqlx::SqliteConnection,
    conversation: &str,
    turn: &str,
    replacement: Option<(&str, &str)>,
) -> super::DbResult<Option<String>> {
    Ok(sqlx::query_scalar(
        r#"
        WITH latest AS (
            SELECT id, created_at, role, turn_id, content, completion_reason, hidden_context,
                   tool_traces_json, provider_input_items_json, provider_turn_state_json
            FROM messages WHERE conversation_id = ?1
            ORDER BY created_at DESC, id DESC LIMIT 2
        ), work AS (
            SELECT p.* FROM chat_admission_operations p
            JOIN chat_admission_owners o USING (conversation_id, incarnation)
            JOIN conversations c ON c.id = o.conversation_id
            WHERE c.id = ?1 AND o.mode = 'open' AND c.scope_mode = 'Chat'
              AND c.project_id IS NULL AND c.group_id IS NULL AND c.task_id IS NULL
        ), replacement AS (
            SELECT operation_id FROM work
            WHERE kind = 'turn' AND phase = 'prepared' AND parent_id IS NULL
              AND turn_id = ?3 AND turn_id <> ?2 AND browser_attempt = ?4
        ), history AS (
            SELECT * FROM work WHERE turn_id = ?2
        )
        SELECT q.id FROM latest q, latest a, history root
        WHERE a.id = (SELECT id FROM latest ORDER BY created_at DESC, id DESC LIMIT 1)
          AND a.role = 'assistant' AND q.role = 'user'
          AND a.turn_id = ?2 AND q.turn_id = ?2 AND trim(?2) <> ''
          AND trim(a.content, char(9,10,11,12,13,32)) = ''
          AND a.completion_reason IS NULL AND coalesce(a.hidden_context, '') = ''
          AND coalesce(a.tool_traces_json, '[]') = '[]'
          AND coalesce(a.provider_input_items_json, '[]') = '[]'
          AND a.provider_turn_state_json IS NULL
          AND root.kind = 'turn' AND root.parent_id IS NULL AND root.message_id = a.id
          AND root.phase IN ('unknown','no_effect') AND root.local_closed_at IS NOT NULL
          AND root.completion_receipt IS NULL
          AND (?3 IS NULL OR EXISTS (SELECT 1 FROM replacement))
          AND NOT EXISTS (SELECT 1 FROM tool_invocations WHERE conversation_id = ?1 AND turn_id = ?2)
          -- A prior retry leaves its journal intact after replacing the empty
          -- assistant. Its closed reservation no longer names a saved message.
          AND NOT EXISTS (
              SELECT 1 FROM work p
              WHERE (p.kind IN ('turn','compaction','provider','tool')
                     AND p.phase IN ('prepared','dispatched','result_pending')
                     AND p.operation_id NOT IN (SELECT operation_id FROM replacement))
                 OR (p.kind IN ('approval','question','unsaved')
                     AND p.phase NOT IN ('completed','no_effect')
                     AND NOT (p.kind = 'unsaved' AND p.phase IN ('prepared','unknown')
                              AND p.message_id IS NOT NULL AND EXISTS (
                         SELECT 1 FROM work owner
                         WHERE owner.operation_id = p.parent_id AND owner.kind = 'turn'
                           AND owner.phase IN ('unknown','no_effect') AND owner.local_closed_at IS NOT NULL
                           AND owner.browser_runtime = p.browser_runtime AND owner.message_id = p.message_id
                           AND owner.turn_id = p.turn_id
                           AND (owner.operation_id = root.operation_id OR (owner.turn_id <> ?2
                               AND NOT EXISTS (SELECT 1 FROM messages WHERE id = p.message_id)))
                     )))
          )
          -- Independent HTTP marks both the invocation and its native attempt.
          AND EXISTS (
              SELECT 1 FROM history p WHERE p.kind = 'provider' AND p.phase = 'unknown'
                AND trim(p.provider_id) <> '' AND trim(p.provider_context) <> ''
          )
          AND NOT EXISTS (
              SELECT 1 FROM history p
              WHERE p.operation_id IS NOT root.operation_id AND NOT (
                  (p.kind = 'unsaved' AND p.parent_id IS root.operation_id AND p.message_id IS a.id)
                  OR (p.kind = 'provider' AND p.phase = 'no_effect')
                  OR (p.kind = 'provider' AND p.phase = 'unknown' AND p.local_transport IS 'http'
                      AND p.local_closed_at IS NOT NULL AND p.request_id IS NOT NULL
                      AND p.message_id IS a.id AND p.completion_receipt IS NULL
                      AND p.parent_id IS NOT NULL
                      AND (p.parent_id IS root.operation_id OR p.parent_id IN (
                          SELECT operation_id FROM history
                          WHERE kind = 'provider' AND parent_id = root.operation_id AND phase = 'unknown'
                      )))
              )
          )
        "#,
    )
    .bind(conversation)
    .bind(turn)
    .bind(replacement.map(|(id, _)| id))
    .bind(replacement.map(|(_, attempt)| attempt))
    .fetch_optional(db)
    .await?)
}
