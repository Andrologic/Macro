export type PilotClientErrorCode =
  | 'unsupported_version'
  | 'unsupported_context'
  | 'stale_epoch'
  | 'authority_changed'
  | 'producer_changed'
  | 'instance_offline'
  | 'recovery_hold'
  | 'extension_unavailable'
  | 'snapshot_expired'
  | 'resource_limit'
  | 'context_changed'
  | 'access_not_saved'
  | 'invalid_configuration'
  | 'invalid_response'
  | 'validation_failed'
  | 'response_too_large'
  | 'redirect_refused'
  | 'unauthorized'
  | 'session_revoked'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'stale_revision'
  | 'unavailable'
  | 'native_desktop_required'
  | 'vault_unavailable'
  | 'vault_intervention_required'
  | 'vault_cancelled'
  | 'vault_suspended'
  | 'offline';

export class PilotClientError extends Error {
  constructor(
    public readonly code: PilotClientErrorCode,
    public readonly status?: number,
    public readonly retryable = false,
    public readonly requestId?: string,
  ) {
    super(code);
    this.name = 'PilotClientError';
  }
}
