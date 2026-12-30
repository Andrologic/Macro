import {
  validateResourceIntegrity as checkResourceIntegrity,
  validateCapturedFileBytes as checkCapturedFileBytes,
  validateMessage as checkMessage,
  validateExchange as checkExchange,
  validatePageContinuation as checkPageContinuation,
  type ContentValidation,
} from './contentValidators.generated';
import type { ContentMessage, ContentRequest } from './contentTypes.generated';

/** Read results need source validation after credential waits and on every retry. */
export const CONVERSATION_READ_OPERATIONS = new Set([
  'workspace.list', 'instance.models', 'projects.list', 'conversations.list', 'conversation.read',
  'conversations.catalog', 'conversations.search', 'conversation.window',
]);

export type * from './contentTypes.generated';
export type { ContentValidation } from './contentValidators.generated';

// Inputs may come from an untrusted transport. Malformed non-JSON values fail closed.
const checked = (validate: () => ContentValidation): ContentValidation => {
  try { return validate(); } catch { return { valid: false, errors: ['invalid content envelope'] }; }
};

/** Shape, UTF-8 bounds and within-envelope relationships, without network authority. */
export const validateMessage = (value: unknown): ContentValidation => checked(() => checkMessage(value));
/** Correlates a terminal response to its original request. Retain requests until completion. */
export const validateExchange = (request: unknown, response: unknown): ContentValidation => checked(() => checkExchange(request, response));
export const validateContentMessage = (value: unknown): value is ContentMessage => validateMessage(value).valid;
export const validateContentResponse = (request: unknown, response: unknown): boolean => validateExchange(request, response).valid;

export type ContentPageContinuationContext = {
  /** The outstanding request must use the cursor returned by the previous page. */
  request: ContentRequest;
  /** Identities retained from every earlier page of this capture. */
  seenIdentities?: ReadonlySet<string>;
};

type PageResult = { page: { snapshot_id: string; next_cursor: string | null }; items: Array<{
  entry_id?: string; fragment_id?: string; hit_id?: string; trace_id?: string; artifact_id?: string; message_id?: string; file_id?: string; session_id?: string; project_id?: string;
  ref?: { conversation_id?: string; task_id?: string };
}> };
const identity = (item: PageResult['items'][number]): string =>
  (item.entry_id ?? item.fragment_id ?? item.hit_id ?? item.trace_id ?? item.artifact_id ?? item.message_id ?? item.file_id ?? item.session_id ?? item.project_id ?? item.ref?.conversation_id ?? item.ref?.task_id)!;

/** Adjacent pages plus optional cursor ownership and identities from the full capture. */
export function validatePageContinuation(previous: unknown, next: unknown, context?: ContentPageContinuationContext): ContentValidation {
  return checked(() => {
    const result = checkPageContinuation(previous, next);
    if (!result.valid || !context) return result;
    const before = (previous as { result: PageResult }).result;
    const after = (next as { result: PageResult }).result;
    const body = context.request.body as { continuation?: { snapshot_id: string; cursor: string } };
    if (!checkExchange(context.request, next).valid) result.errors.push('page request mismatch');
    if (body.continuation?.snapshot_id !== before.page.snapshot_id || body.continuation?.cursor !== before.page.next_cursor) {
      result.errors.push('outstanding cursor mismatch');
    }
    if (context.seenIdentities && after.items.some(item => context.seenIdentities!.has(identity(item)))) {
      result.errors.push('repeated earlier page identity');
    }
    return { valid: result.errors.length === 0, errors: result.errors };
  });
}
export const validateContentPageContinuation = (previous: unknown, next: unknown, context?: ContentPageContinuationContext): boolean =>
  validatePageContinuation(previous, next, context).valid;

/** Required after synchronous validation for hash-bearing embedded resources. */
export const validateContentIntegrity = async (value: unknown): Promise<boolean> => {
  try { return (await checkResourceIntegrity(value)).valid; } catch { return false; }
};
export const validateContentFileBytes = async (capture: unknown, bytes: Uint8Array): Promise<boolean> => {
  try { return await checkCapturedFileBytes(capture, bytes); } catch { return false; }
};
