import type { ConsumerLease, SharedConsumerReadPage } from './consumerConnections';
import type { ContentModelSelection, ContentProject, ContentRequest, ContentInstanceModels } from './contentProtocol';
import type { ChatTarget } from './remoteChat';
import { PilotClientError } from './clientError';
import { same } from './protocol';

export interface ChatOptions {
  projects: ContentProject[];
  models: ContentInstanceModels['models'];
  expires: number;
}

export async function chatOptions(lease: ConsumerLease, instanceId: string, signal: AbortSignal): Promise<ChatOptions> {
  const projects: ContentProject[] = [];
  const seen = new Set<string>();
  let previous: SharedConsumerReadPage<'projects.list'> | undefined;
  let continuation: ContentRequest<'projects.list'>['body']['continuation'];
  let expires = Infinity;
  for (let i = 0; ; i++) {
    if (i >= 10) throw new PilotClientError('resource_limit');
    previous = await lease.read('projects.list', { instance_id: instanceId, ...(continuation && { continuation }) },
      { previous, seenIdentities: seen, signal });
    const result = previous.response.result;
    if (!('items' in result)) throw new PilotClientError('invalid_response');
    const { items, page } = result;
    for (const project of items) {
      if (project.instance_id !== instanceId || seen.has(project.project_id)) throw new PilotClientError('invalid_response');
      seen.add(project.project_id);
      projects.push(project);
    }
    expires = Math.min(expires, Date.parse(page.expires_at));
    if (!page.next_cursor) break;
    continuation = { snapshot_id: page.snapshot_id, cursor: page.next_cursor };
  }
  const { response } = await lease.read('instance.models', { instance_id: instanceId }, { signal });
  return { projects, models: response.result.models, expires: Math.min(expires, Date.parse(response.result.expires_at)) };
}

/** One intent per draft. A retry after a lost response must recover the same chat.
 * Never reapply a model change blindly, especially if the owner has since edited the chat. */
export class NewRemoteChat {
  private readonly id = crypto.randomUUID();
  private created?: ChatTarget;
  private selecting?: ContentRequest<'conversation.interact'>['body'];
  constructor(readonly instanceId: string, readonly title: string, readonly projectId: string,
    readonly selection: ContentModelSelection) {}

  async prepare(lease: ConsumerLease, signal: AbortSignal, guard: () => void): Promise<ChatTarget> {
    guard();
    if (!this.created) {
      const result = await lease.setupChat('conversation.create', {
        instance_id: this.instanceId, idempotency_key: this.id, title: this.title,
        ...(this.projectId && { project_id: this.projectId }),
      }, signal, guard);
      if (result.ref.kind !== 'conversation' || result.ref.instance_id !== this.instanceId) throw new PilotClientError('invalid_response');
      this.created = result.ref;
    }
    const ref = this.created;
    const inspect = async () => {
      const state = await lease.setupChat('conversation.interactions', { ref }, signal, guard);
      if (Date.parse(state.expires_at) <= Date.now() || !state.actions.includes('select_model') ||
          !state.model_catalog?.models.some(model => model.provider_id === this.selection.provider_id &&
            model.model_id === this.selection.model_id)) throw new PilotClientError('stale_revision');
      return state;
    };
    const state = await inspect();
    if (same(state.model_catalog?.selection, this.selection)) return ref;
    if (state.model_catalog?.selection || this.selecting && this.selecting.expected_revision !== state.revision) {
      throw new PilotClientError('stale_revision');
    }
    this.selecting ??= { ref, snapshot_id: state.snapshot_id, expected_revision: state.revision,
      action: 'select_model', selection: this.selection, idempotency_key: crypto.randomUUID() };
    await lease.setupChat('conversation.interact', this.selecting, signal, guard);
    if (!same((await inspect()).model_catalog?.selection, this.selection)) throw new PilotClientError('stale_revision');
    return ref;
  }
}
