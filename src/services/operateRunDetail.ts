import { CONTRACT, operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MandatePort } from './operateMandates';
import type { Binding, OperateServerRow } from './operateServerInbox';

export type DetailRow = Extract<OperateServerRow, { kind: 'run' | 'request' }>;
export type DetailSection = 'report' | 'prompt' | 'description' | 'content' | 'choices' | 'answer' | 'comment';
export interface DetailRequest {
  id: string;
  threadIds: readonly string[];
  kind: 'question' | 'approval';
  state: 'open' | 'submitted' | 'resolved' | 'expired' | 'cancelled';
  outcome: 'accepted' | 'refused' | 'declined' | 'answered' | null;
  openedAtMs: number;
  closedAtMs: number | null;
  withheld: boolean;
}
export interface DetailPart {
  index: number;
  /** `null` for the report. */
  request: DetailRequest | null;
  section: DetailSection;
  text: string;
  redacted: boolean;
}
export interface DetailCursor { content_sha256: string; part: number; offset: number }
export interface DetailPage { observedAtMs: number; parts: readonly DetailPart[]; next: DetailCursor | null }
/** `gone`: deleted or unknown. `changed`: read it again from the start. Only
 * `failed` lets what was already read stay visible. */
export type DetailResult = { state: 'ready'; page: DetailPage } | { state: 'gone' | 'changed' | 'denied' | 'limit' | 'failed' };

const operation = 'run.read';
const { permission, capability } = operationPolicy({ operation });

export function canReadRunDetail(port: MandatePort, binding: Binding) {
  return port.usage === 'personal' && port.isCurrent(binding)
    && !!permission && port.permissions.includes(permission) && !!capability && port.capabilities.includes(capability);
}

const refusals: Record<string, Exclude<DetailResult['state'], 'ready'>> = {
  not_found: 'gone', stale_revision: 'changed', resource_limit: 'limit',
  forbidden: 'denied', stale_rights: 'denied', capability_unavailable: 'denied', unauthorized: 'denied', session_revoked: 'denied',
};

/** One page. Nothing is kept here, nor written on this device. */
export async function readRunDetail(port: MandatePort, binding: Binding, run_id: string, thread_id: string | null,
  cursor: DetailCursor | null): Promise<DetailResult> {
  const { account_id, instance_id, generation, space_id } = binding;
  const request = { contract: CONTRACT, type: 'request', operation, request_id: crypto.randomUUID(),
    account_id, instance_id, rights_generation: generation, body: { run_id, thread_id, cursor } };
  if (!canReadRunDetail(port, binding)) return { state: 'denied' };
  if (!port.contract.validateMessage(request).valid) return { state: 'failed' };
  let response: Wire;
  try {
    response = await port.sealed(request);
  } catch {
    return { state: canReadRunDetail(port, binding) ? 'failed' : 'denied' };
  }
  if (!canReadRunDetail(port, binding)) return { state: 'denied' };
  if (!port.contract.validateExchange(request, response).valid) return { state: 'failed' };
  if (response.type === 'error') return { state: refusals[response.code] ?? 'failed' };
  const { result } = response;
  if (result.space_id !== space_id) return { state: 'failed' };
  return { state: 'ready', page: {
    observedAtMs: Date.parse(result.observed_at),
    next: result.next && { content_sha256: result.content_sha256, ...result.next },
    parts: result.parts.map(({ index, section, text, redacted, request: item }: Wire): DetailPart => ({
      index, section, text, redacted, request: item && {
        id: item.request_id, threadIds: item.thread_ids, kind: item.kind, state: item.state, outcome: item.outcome,
        openedAtMs: item.opened_at_ms, closedAtMs: item.closed_at_ms, withheld: item.withheld,
      },
    })),
  } };
}

/** The contract makes pages continuous. The first part may complete the last one. */
export function appendDetail(parts: readonly DetailPart[], page: DetailPage): DetailPart[] {
  const [first, ...others] = page.parts;
  const last = parts.at(-1);
  return first && last?.index === first.index
    ? [...parts.slice(0, -1), { ...last, text: last.text + first.text, redacted: last.redacted || first.redacted }, ...others]
    : [...parts, ...page.parts];
}
