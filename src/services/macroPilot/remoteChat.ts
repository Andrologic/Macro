import { readApproval, type ApprovalPageRequest } from './remoteApprovals';
import type { NewRemoteChat } from './newRemoteChat';
import type { ConversationQuestionnaireDraft } from '../../types';
import type { ContentConversation, ContentConversationQuestion } from './contentProtocol';
import { PilotClientError } from './clientError';
import { assertDeliveryResult, object, same, stableJson, validAnswers, validateA1, type Actor, type Command } from './protocol';

export type ChatTarget = ContentConversation;
export type ChatExchange = { transport_version: '1.0'; type: 'exchange'; exchange_id: string; message: Command };
type ConsumerExchange = Omit<ChatExchange, 'message'> & { message: ApprovalPageRequest | Command };
type Status = 'idle' | 'pending' | 'invalid' | 'failed' | 'stale' | 'uncertain';
export type ChatDraft = { text: string; status: Status };
const empty: ChatDraft = { text: '', status: 'idle' };
export const remoteMessageLimit = 4000;

export interface QuestionControl {
  key: string;
  steps: { id: string; prompt: string; choices: string[]; freeTextAllowed: boolean; free_text_placeholder?: string }[];
  draft: ConversationQuestionnaireDraft;
  save(draft: ConversationQuestionnaireDraft): void;
  submit(draft: ConversationQuestionnaireDraft): Promise<void>;
}

interface ChatPort {
  actor: Actor;
  id(prefix: string): string;
  now(): number;
  request(exchange: ConsumerExchange, poll: boolean, signal: AbortSignal, guard: () => void, dispatched: () => void):
    Promise<{ status: number; data: unknown }>;
}

function receipt(exchange: ChatExchange, data: unknown): Status | 'accepted' {
  assertDeliveryResult(data);
  const result = object(data);
  const reply = object(result.message);
  if (result.exchange_id !== exchange.exchange_id) throw new PilotClientError('invalid_response');
  if (reply.type === 'error') {
    if (reply.request_id !== exchange.exchange_id) throw new PilotClientError('invalid_response');
  } else {
    const sent = exchange.message;
    if (reply.type !== 'command_result' || reply.command_id !== sent.command_id ||
      reply.idempotency_key !== sent.idempotency_key || !same(reply.target, sent.target) ||
      reply.previous_revision !== sent.expected_revision) throw new PilotClientError('invalid_response');
    if ((reply.outcome === 'accepted' || reply.outcome === 'duplicate') && !reply.error) return 'accepted';
    if (reply.outcome !== 'rejected') throw new PilotClientError('invalid_response');
  }
  const code = object(reply.error).code;
  if (code === 'conflict' && reply.type === 'error') return 'uncertain';
  return code === 'stale_revision' ? 'stale' : 'failed';
}

/** In-memory drafts and pending commands belong to one authenticated reader scope.
 * Only an explicit retry can replay an uncertain command, always byte-for-byte. */
export class RemoteChatOutbox {
  // The outbox survives mode switches and is replaced when the authenticated scope changes.
  readonly newDrafts = new Map<string, { text: string; project: string; model: string; intent?: NewRemoteChat }>();
  private questionDrafts = new Map<string, { revision: number; draft: ConversationQuestionnaireDraft }>();
  private drafts = new Map<string, ChatDraft>();
  private attempts = new Map<string, ChatExchange>();
  private listeners = new Set<() => void>();
  constructor(private readonly port: ChatPort) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  get(ref: ChatTarget): ChatDraft { return this.drafts.get(stableJson(ref)) ?? empty; }
  private update(key: string, value: ChatDraft) {
    if (value === empty) this.drafts.delete(key);
    else this.drafts.set(key, value);
    for (const listener of this.listeners) listener();
  }
  edit(ref: ChatTarget, text: string) {
    const key = stableJson(ref);
    if (!this.attempts.has(key)) this.update(key, text ? { text, status: 'idle' } : empty);
  }
  question(ref: ChatTarget, revision: number, question: ContentConversationQuestion,
    send: (answers: { step_id: string; answer: string }[]) => Promise<boolean>): QuestionControl {
    const target = stableJson(ref);
    const previous = this.questionDrafts.get(target);
    const assistantMessageId = question.assistant_message_id;
    const draft: ConversationQuestionnaireDraft = previous?.revision === revision &&
      previous.draft.assistantMessageId === assistantMessageId ? previous.draft : {
        mode: 'pending_reply', assistantMessageId, currentStepIndex: 0, answersByStepId: {}, draftTextByStepId: {},
      };
    if (previous && previous.draft !== draft) this.questionDrafts.delete(target);
    return {
      key: stableJson([ref, assistantMessageId, revision]),
      draft,
      steps: question.steps.map(step => ({
        id: step.step_id, prompt: step.prompt, choices: step.choices,
        freeTextAllowed: step.free_text_allowed, free_text_placeholder: step.free_text_placeholder,
      })),
      save: value => this.questionDrafts.set(target, { revision, draft: value }),
      submit: async value => {
        const answers = question.steps.map(({ step_id }) => ({ step_id, answer: value.answersByStepId[step_id] }));
        if (value.assistantMessageId !== assistantMessageId || !validAnswers(question.steps, answers) ||
            answers.some(({ answer }) => typeof answer !== 'string' || !answer.trim() || Array.from(answer).length > remoteMessageLimit)) {
          throw new PilotClientError('validation_failed');
        }
        if (await send(answers) && this.questionDrafts.get(target)?.draft === value) this.questionDrafts.delete(target);
      },
    };
  }
  private command(ref: ChatTarget, revision: number, text: string): Command {
    return {
      contract_version: '1.0', type: 'command', kind: 'conversation.send',
      command_id: this.port.id('command'), idempotency_key: this.port.id('intent'),
      issued_at: new Date(this.port.now()).toISOString(), issued_by: { ...this.port.actor },
      target: { ...ref }, expected_revision: revision, payload: { content: text },
    };
  }
  validFirstMessage(instanceId: string, text: string): boolean {
    return Boolean(text.trim()) && validateA1(this.command({
      instance_id: instanceId, kind: 'conversation', conversation_id: 'pending',
    }, 1, text));
  }
  private async poll(exchange: ConsumerExchange, result: Awaited<ReturnType<ChatPort['request']>>,
    signal: AbortSignal, next: () => ReturnType<ChatPort['request']>) {
    let expiry: number | undefined;
    for (let count = 0; result.status === 202; count++) {
      const ack = object(result.data);
      const expires = Date.parse(String(ack.expires_at));
      if (ack.transport_version !== '1.0' || ack.exchange_id !== exchange.exchange_id ||
        Object.keys(ack).length !== 3 || typeof ack.expires_at !== 'string' || !Number.isFinite(expires) || expires <= this.port.now() ||
        expiry !== undefined && expires !== expiry || count >= 64) throw new PilotClientError('invalid_response');
      expiry = expires;
      await new Promise(resolve => setTimeout(resolve, count < 3 ? 350 : 1000));
      signal.throwIfAborted();
      result = await next();
    }
    if (result.status !== 200) throw new PilotClientError('invalid_response');
    return result;
  }

  async pendingApproval(ref: ChatTarget, signal: AbortSignal, guard: () => void) {
    const exchange = async (message: ApprovalPageRequest | Command, expires: number) => {
      guard();
      if (!validateA1(message)) throw new PilotClientError('validation_failed');
      const base = { type: 'exchange' as const, transport_version: '1.0' as const, exchange_id: this.port.id('exchange') };
      const packet: ConsumerExchange = { ...base, message };
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      const request = (poll: boolean) => {
        guard();
        const beforeSend = () => {
          guard();
          if (this.port.now() >= expires) throw new PilotClientError('snapshot_expired');
        };
        return this.port.request(packet, poll, timeout, beforeSend, () => {});
      };
      const result = await this.poll(packet, await request(false), timeout, () => request(true));
      guard();
      if (packet.message.type === 'command') {
        const status = receipt({ ...base, message: packet.message }, result.data);
        if (status !== 'accepted') throw new PilotClientError(status === 'stale' ? 'stale_revision' : 'unavailable');
      } else {
        assertDeliveryResult(result.data);
        if (object(result.data).exchange_id !== packet.exchange_id) throw new PilotClientError('invalid_response');
      }
      return object(object(result.data).message);
    };
    return readApproval(ref, () => this.port.now(), exchange, async (target, revision, payload, expires) => {
      await exchange({
        contract_version: '1.0', type: 'command', kind: 'tool_approval.resolve',
        command_id: this.port.id('command'), idempotency_key: this.port.id('intent'),
        issued_at: new Date(this.port.now()).toISOString(), issued_by: { ...this.port.actor },
        target, expected_revision: revision, payload,
      }, expires);
    });
  }

  async send(ref: ChatTarget, revision: number, guard: () => void): Promise<Status | 'accepted'> {
    const key = stableJson(ref);
    const { text, status } = this.get(ref);
    if (status === 'pending' || !text.trim()) return status;
    const previous = this.attempts.get(key);
    const command = previous?.message ?? this.command(ref, revision, text);
    if (!validateA1(command) || !Number.isSafeInteger(command.expected_revision)) {
      this.update(key, { text, status: 'invalid' });
      return 'invalid';
    }
    const exchange: ChatExchange = previous ?? {
      type: 'exchange', transport_version: '1.0', exchange_id: this.port.id('exchange'), message: command,
    };
    this.attempts.set(key, exchange);
    this.update(key, { text, status: 'pending' });
    let sent = Boolean(previous);
    let outcome: Status | 'accepted';
    try {
      guard();
      const signal = AbortSignal.timeout(60_000);
      const request = (poll: boolean) => this.port.request(exchange, poll, signal, guard, () => { sent = true; });
      let result = await request(false);
      // A correlated refusal at submission proves non-admission. A polling
      // failure (or any failure after a lost receipt) cannot prove that.
      if (!previous && [400, 401, 403, 404, 413, 429].includes(result.status) && object(result.data).type === 'error') {
        sent = false;
        throw new PilotClientError('unavailable');
      }
      result = await this.poll(exchange, result, signal, () => request(true));
      outcome = receipt(exchange, result.data);
    } catch (error) {
      outcome = sent ? 'uncertain' : error instanceof PilotClientError && error.code === 'stale_revision' ? 'stale' : 'failed';
    }
    if (outcome !== 'uncertain') this.attempts.delete(key);
    this.update(key, outcome === 'accepted' ? empty : { text, status: outcome });
    return outcome;
  }
}
