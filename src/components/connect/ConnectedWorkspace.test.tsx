import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { WorkspaceNavigationContext } from '../../composition/workspaceNavigation';
import { act, StrictMode, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RemoteChatOutbox, type ChatExchange } from '../../services/macroPilot/remoteChat';
import { PilotClientError } from '../../services/macroPilot/clientError';
import en from '../../i18n/locales/en.json';
import { createConnectConsumerFixture } from '../../../dev/fixtures/connectConsumer';
const actionError = mock(() => {});
mock.module('../ui/toastService', () => ({ notify: { error: actionError } }));
mock.module('../../i18n/format', () => ({ formatDate: (date: Date | string | number) => String(date) }));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, string>) => {
  const value = key.split('.').reduce((v: unknown, k) => v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined, en);
  return Object.entries(options ?? {}).reduce((text, [name, item]) => text.replace(`{{${name}}}`, item), typeof value === 'string' ? value : options?.defaultValue ?? key);
} }) }));
const { WorkspaceCenter, RemoteCatalogActions, RemoteWorkspaceProvider, RemoteConversationItem, useConnectedWorkspace } = await import('./ConnectedWorkspace');

function Workspace() {
  const remote = useConnectedWorkspace();
  const navigation = useContext(WorkspaceNavigationContext);
  return <>
    <aside>
      {remote?.destinations.map(p => <button key={p.key} onClick={() => remote.startChat(p.key)}>New on {p.label}</button>)}
      {remote?.entries.map(row => <button key={row.id} onClick={event => remote.selectEntry(row, event.currentTarget)}>{row.entry.name}</button>)}
      {remote?.rows.map(row => <RemoteConversationItem key={row.id} row={row} />)}
      <RemoteCatalogActions />
    </aside>
    <WorkspaceCenter>Local Chat</WorkspaceCenter>
    {navigation?.hasArchitectGraph && <strong>{remote?.active?.design?.nodes[0]?.title}</strong>}
    {navigation ? <output data-host={navigation.selection.targetId} data-entity={navigation.selection.entityId}>
      <button onClick={navigation.newConversation}>New on current computer</button>
    </output> : 'Local tools'}
  </>;
}

let root: Root, container: HTMLDivElement;
afterEach(async () => { if (root) await act(async () => root.unmount()); container?.remove(); });
const settle = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check() && Date.now() < end) await act(async () => { await new Promise(done => setTimeout(done, 3)); }); expect(check()).toBe(true); };
async function mount(options: Parameters<typeof createConnectConsumerFixture>[0] = {},
  setup?: (fixture: ReturnType<typeof createConnectConsumerFixture>) => void,
  ready = () => Boolean(card('Alpha Chat 1') && card('Beta Chat 1'))) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  const fixture = createConnectConsumerFixture(options);
  setup?.(fixture);
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
  const render = (enabled = true, archived = false, localId = 'local', mode: 'Chat' | 'Architect' = 'Chat') =>
    act(async () => root.render(<StrictMode>
      <RemoteWorkspaceProvider mode={mode} ports={enabled ? fixture.ports : null} archived={archived} localId={localId}>
        <Workspace />
      </RemoteWorkspaceProvider>
    </StrictMode>));
  await render(false);
  expect(fixture.owner()).toBeUndefined();
  await render();
  await settle(ready);
  return { fixture, render };
}
function card(text: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('aside button')].find(b => b.textContent?.includes(text))!;
}
async function open(name: string) {
  await act(async () => card(name + ' Chat 1').click());
  await settle(() => document.body.textContent!.includes('instance:' + name.toLowerCase() + ' message'));
}

function enableSending(fixture: ReturnType<typeof createConnectConsumerFixture>, delivered: ChatExchange[],
  beforeReceipt?: () => Promise<boolean>, approvalPage?: () => unknown[]) {
  const { accountId, sessionId } = fixture.ports.context();
  const outbox = new RemoteChatOutbox({
    actor: { account_id: accountId, session_id: sessionId, device_id: 'device:fixture' },
    now: Date.now, id: prefix => prefix + ':' + crypto.randomUUID(),
    request: async (exchange, _, __, guard, dispatched) => {
      guard();
      dispatched();
      if (exchange.message.type === 'page_request') {
        if (!approvalPage) throw new Error('Unexpected page request');
        return { status: 200, data: { transport_version: '1.0', type: 'delivery_result',
          exchange_id: exchange.exchange_id, delivery_id: 'delivery:example', message: { contract_version: '1.0',
            type: 'page', item_type: 'tool_approval', items: approvalPage(), has_more: false } } };
      }
      delivered.push({ ...exchange, message: exchange.message });
      if (beforeReceipt && !await beforeReceipt()) return { status: 403, data: { type: 'error' } };
      const command = exchange.message;
      return { status: 200, data: { transport_version: '1.0', type: 'delivery_result',
        exchange_id: exchange.exchange_id, delivery_id: 'delivery:example', message: { contract_version: '1.0',
          type: 'command_result', outcome: 'accepted', command_id: command.command_id,
          idempotency_key: command.idempotency_key, target: command.target,
          previous_revision: command.expected_revision, resulting_revision: command.expected_revision + 1 } } };
    },
  });
  fixture.ports.outbox = outbox;
  fixture.transport.chatOutbox = () => outbox;
  fixture.negotiate((id, dispatch) => Promise.resolve({ ...fixture.negotiated(id, dispatch), commands: dispatch.request.commands }));
  fixture.directoryRead(async request => {
    const page = fixture.directory(request);
    for (const item of page.items) if (item.type === 'instance_access') Object.assign(item, { permissions: ['supervise', 'respond'] });
    return page;
  });
  fixture.read(async (id, dispatch) => {
    const data = fixture.terminal(id, dispatch);
    if (data.operation === 'conversations.catalog') {
      Object.assign(data.result.items[0], { revision: 8, attention: delivered.length ? 'generating' : 'none' });
    } else if (data.operation === 'conversation.window' && delivered.length) {
      Object.assign(data.result.items.at(-1)!, { text: delivered[0].message.payload.content, role: 'user' });
    }
    return data;
  });
}

describe('Connected workspace', () => {
  const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text)!;

  it('retries the failed catalog read and reuses the cursor when the next page fails', async () => {
    const labels = en.settings.connectReader;
    let failNextRead!: () => void;
    await mount({}, fixture => {
      const create = fixture.ports.createOwner;
      fixture.ports.createOwner = () => {
        const owner = create();
        const acquire = owner.acquire.bind(owner);
        spyOn(owner, 'acquire').mockImplementation((...args) => {
          const lease = acquire(...args);
          if (args[0] === 'instance:alpha') {
            const read = spyOn(lease, 'read');
            failNextRead = () => read.mockRejectedValueOnce(new PilotClientError('validation_failed'));
            failNextRead();
          }
          return lease;
        });
        return owner;
      };
    }, () => Boolean(button(en.common.retry) && card('Beta Chat 1')));
    const alpha = () => [...container.querySelectorAll('aside > div > span')].find(s => s.textContent === 'Alpha PC')!.parentElement!;
    expect(alpha().textContent).not.toContain(labels.first);
    await act(async () => button(en.common.retry).click());
    await settle(() => Boolean(card('Alpha Chat 1')));
    failNextRead();
    const next = [...alpha().querySelectorAll('button')].find(b => b.textContent === labels.next)!;
    await act(async () => next.click());
    await settle(() => Boolean(button(en.common.retry)));
    expect(alpha().textContent).toContain(labels.first);
    expect(card('Alpha Chat 1')).toBeDefined();
    await act(async () => button(en.common.retry).click());
    await settle(() => Boolean(card('Alpha Chat 51')));
  });

  it('retries the same anchored window until latest messages are explicitly requested', async () => {
    const { fixture } = await mount();
    const owner = fixture.owner()!;
    const acquire = owner.acquire.bind(owner);
    let failRead: () => void;
    let lastBody: () => unknown;
    spyOn(owner, 'acquire').mockImplementationOnce((...args) => {
      const lease = acquire(...args);
      const read = spyOn(lease, 'read');
      lastBody = () => read.mock.calls.at(-1)?.[1];
      failRead = () => read.mockRejectedValueOnce(new PilotClientError('validation_failed'));
      return lease;
    });
    const labels = en.settings.connectReader;
    await open('Alpha');
    for (let i = 1; i < 10; i++) {
      await settle(() => button(labels.older)?.disabled === false);
      await act(async () => button(labels.older).click());
    }
    await settle(() => Boolean(button(labels.anchor)));
    failRead!();
    await act(async () => button(labels.anchor).click());
    await settle(() => Boolean(button(en.common.retry)));
    const failed = lastBody!();
    expect(failed).toMatchObject({ direction: 'backward', message_id: expect.any(String) });
    expect(button(labels.latest)).toBeDefined();
    await act(async () => button(en.common.retry).click());
    await settle(() => Boolean(button(labels.older)));
    expect(lastBody!()).toEqual(failed);
    await act(async () => button(labels.latest).click());
    expect(lastBody!()).not.toHaveProperty('message_id');
    await settle(() => Boolean(button(labels.older)));
    expect(document.body.textContent).not.toContain(labels.newCapture);
  });

  it('clears the directory error when verifying computers succeeds', async () => {
    const labels = en.settings.connectReader;
    const { fixture } = await mount({}, f => {
      f.directoryRead(async () => { throw new PilotClientError('validation_failed'); });
    }, () => Boolean(button(labels.verify)));
    expect(container.textContent).toContain(labels.errors.validation_failed);
    fixture.directoryRead(undefined);
    await act(async () => button(labels.verify).click());
    await settle(() => Boolean(card('Alpha Chat 1') && card('Beta Chat 1')));
    expect(container.textContent).not.toContain(labels.errors.validation_failed);
  });

  it('sends from Architect to the selected host, refreshes the graph and keeps archived designs read-only', async () => {
    const delivered: ChatExchange[] = [];
    const { fixture, render } = await mount({}, f => enableSending(f, delivered));
    fixture.read(async (id, dispatch) => {
      if (dispatch.kind !== 'submit' || dispatch.request.operation !== 'workspace.list') return fixture.terminal(id, dispatch);
      const { request } = dispatch;
      const archived = id === 'instance:beta';
      const node = { title: archived ? 'Archive' : delivered.length ? 'Edited' : 'Original', kind: 'invoke', unresolved: false };
      const entry = { entry_id: 'same', mode: 'Architect', name: 'Design ' + id, project: 'Demo', project_key: 'project',
        archived, conversation_id: 'conversation:same' };
      return { contract_version: '2.0', type: 'response', operation: request.operation, request_id: request.request_id,
        account_id: request.account_id, result: { instance_id: id, mode: 'Architect', items: [entry],
          ...(request.body.architect_entry_id && { architect: { entry_id: 'same', revision: 1 + delivered.length,
            nodes: [node], edges: [], state: 'ready', ...(!archived && { conversation: { id: entry.conversation_id, revision: 81, attention: 'none' } }) } }),
          page: { snapshot_id: 'snapshot:a', revision: 0, observed_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60000).toISOString(), export_policy_revision: 'visible-1', total: 1, offset: 0, next_cursor: null } } };
    });
    await render(true, false, 'local', 'Architect');
    await settle(() => Boolean(card('Design instance:alpha') && card('Design instance:beta')));
    await act(async () => card('Design instance:alpha').click());
    await settle(() => Boolean(document.querySelector('textarea')) && container.textContent!.includes('Original'));
    const field = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Add a review');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle(() => container.textContent!.includes('Edited'));
    expect(delivered).toHaveLength(1);
    expect(delivered[0].message).toMatchObject({ kind: 'conversation.send', expected_revision: 81,
      target: { instance_id: 'instance:alpha', conversation_id: 'conversation:same' }, payload: { content: 'Add a review' } });
    await act(async () => card('Design instance:beta').click());
    await settle(() => Boolean(container.querySelector('strong')?.textContent === 'Archive'));
    expect(container.textContent).not.toContain('Edited');
    expect(container.querySelector('textarea')).toBeNull();
  });

  it.each(['lost receipt', 'switch during creation', 'nonempty chat'] as const)('resumes creation and sends only to the intended empty chat (%s)', async scenario => {
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const delivered: ChatExchange[] = [];
    const creations: unknown[] = [];
    const ref = { instance_id: 'instance:alpha', kind: 'conversation', conversation_id: 'chat-created' };
    const models = [{ provider_id: 'provider', provider_name: 'Example', model_id: 'model', model_name: 'Remote model', reasoning_efforts: [] }];
    let selection: unknown = null;
    const { fixture } = await mount({}, f => {
      enableSending(f, delivered);
      f.read(async (id, dispatch) => {
        if (dispatch.kind === 'events' || dispatch.kind === 'negotiate') throw new Error('unexpected dispatch');
        const { operation, request_id, account_id, body } = dispatch.request;
        const response = (result: unknown) => ({ contract_version: '2.0', type: 'response', operation, request_id, account_id, result });
        const observed_at = new Date().toISOString(), expires_at = new Date(Date.now() + 30000).toISOString();
        if (operation === 'projects.list') return response({ items: [], page: { observed_at, expires_at,
          snapshot_id: 'projects', revision: 1, total: 0, offset: 0, next_cursor: null, export_policy_revision: 'visible-1' } });
        if (operation === 'instance.models') return response({ instance_id: id, observed_at, expires_at, models });
        if (operation === 'conversation.create') {
          creations.push(body);
          if (creations.length === 1) {
            if (scenario === 'switch during creation') await delayed;
            else throw new Error('Lost receipt');
          }
          return response({ ref, outcome: 'duplicate', revision: 1 });
        }
        if (operation === 'conversation.interactions') return response({ ref, snapshot_id: 'snapshot:chat',
          expires_at, revision: selection ? 2 : 1, question: null, generation_id: null,
          actions: ['select_model'], model_catalog: { models, selection } });
        if (operation === 'conversation.interact') {
          selection = body.selection;
          return response({ outcome: 'applied', revision: 2 });
        }
        const data = f.terminal(id, dispatch);
        if (id === ref.instance_id && operation === 'conversations.catalog' && selection) {
          Object.assign(data.result.items[0], { ref, title: 'Created remotely', revision: 8 });
        } else if (operation === 'conversation.window' && id === ref.instance_id && scenario !== 'nonempty chat') {
          data.result.items = [];
          Object.assign(data.result.page, { total: 0, offset: 0, next_cursor: null });
        }
        return data;
      });
    });
    const input = () => document.querySelector('textarea')!;
    await act(async () => card('New on Alpha').click());
    await settle(() => document.body.textContent!.includes('Remote model'));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'Premier message');
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => card('New on Beta').click());
    expect(input().value).toBe('');
    await act(async () => card('New on Alpha').click());
    await settle(() => document.body.textContent!.includes('Remote model'));
    expect(input().value).toBe('Premier message');
    const send = () => act(async () => document.querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')!.click());
    await send();
    if (scenario === 'switch during creation') {
      await settle(() => creations.length === 1);
      expect(document.querySelector('article')?.textContent).toBe('Premier message');
      expect(input().value).toBe('');
      expect(input().readOnly).toBe(true);
      expect(document.body.textContent).not.toContain(en.settings.connectReader.readOnly);
      await open('Beta');
      await act(async () => { finish(); });
      expect(selection).toBeNull();
      expect(input().value).toBe('');
      await act(async () => card('New on Alpha').click());
    }
    await settle(() => document.body.textContent!.includes(en.settings.connectReader.createFailed));
    expect(input().value).toBe('Premier message');
    expect(document.querySelector('article')).toBeNull();
    expect(delivered).toHaveLength(0);
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(creations).toHaveLength(1);
    await send();
    await settle(() => !!card('Created remotely') && !!input() &&
      (scenario === 'nonempty chat' ? !!document.querySelector('article') : delivered.length === 1));
    expect(creations).toHaveLength(2);
    expect(creations[1]).toEqual(creations[0]);
    expect(selection).toEqual({ provider_id: 'provider', model_id: 'model', reasoning_effort: null });
    if (scenario === 'nonempty chat') {
      expect(delivered).toHaveLength(0);
      expect(input().value).toBe('Premier message');
    } else expect(delivered[0].message).toMatchObject({ target: ref, expected_revision: 8, payload: { content: 'Premier message' } });
    expect(fixture.calls.filter(c => c.dispatch.kind === 'setup').every(c => c.id === ref.instance_id)).toBe(true);
  });

  it.each(['accepted', 'refused'])('keeps a single outgoing bubble until the remote receipt is %s', async outcome => {
    const delivered: ChatExchange[] = [];
    let finish!: (ok: boolean) => void;
    const receipt = new Promise<boolean>(resolve => { finish = resolve; });
    let refresh!: () => void;
    const refreshed = new Promise<void>(resolve => { refresh = resolve; });
    let reading = false;
    await mount({}, f => {
      enableSending(f, delivered, () => receipt);
      f.read(async (id, dispatch) => {
        const data = f.terminal(id, dispatch);
        if (data.operation === 'conversation.window' && delivered.length) {
          reading = true;
          await refreshed;
          const { items, page } = data.result;
          items.shift();
          items.push({ message_id: 'message:echo', role: 'user', text: 'Bonjour', position: page.total,
            content_state: 'complete', completion: 'complete', created_at: page.observed_at });
          page.total++;
          page.offset++;
        }
        return data;
      });
    });
    await open('Alpha');
    const input = () => document.querySelector('textarea')!;
    const matches = () => [...document.querySelectorAll('article')].filter(el => el.textContent === 'Bonjour');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'Bonjour');
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    const checkPending = () => {
      expect(matches()).toHaveLength(1);
      expect(matches()[0].querySelector('[role=status]')).toBeTruthy();
      expect(input().value).toBe('');
      expect(input().readOnly).toBe(true);
      expect(document.body.textContent).toContain('instance:alpha message');
      expect(document.body.textContent).not.toContain(en.settings.connectReader.readOnly);
    };
    checkPending();
    await act(async () => { finish(outcome === 'accepted'); });
    if (outcome === 'accepted') {
      await settle(() => reading);
      checkPending();
      await act(async () => { refresh(); });
      await settle(() => !!input() && !input().readOnly);
      expect(matches()).toHaveLength(1);
      expect(matches()[0].querySelector('[role=status]')).toBeNull();
    } else {
      expect(matches()).toHaveLength(0);
      expect(input().value).toBe('Bonjour');
      expect(input().readOnly).toBe(false);
    }
    expect(delivered).toHaveLength(1);
  });

  it.each(['once', 'refuse', 'no permission', 'lost receipt', 'switch'] as const)('handles a connected tool request (%s)', async scenario => {
    const target = { type: 'tool_approval', instance_id: 'instance:alpha', conversation_id: 'conversation:same',
      assistant_message_id: 'message:alpha', tool_call_id: 'tool:alpha' };
    const delivered: ChatExchange[] = [];
    const opaque = scenario === 'refuse';
    let pages = 0;
    await mount({}, f => {
      enableSending(f, delivered, async () => scenario !== 'lost receipt', () => {
        pages++;
        return [{ contract_version: '1.0', type: 'tool_approval', ref: target, state: 'pending', revision: 17,
          tool_id: opaque ? 'terminal_run' : 'mcp__studio__status', action_group: 'escape', risk_level: 'strict',
          summary: opaque ? 'Run a command' : 'MCP · studio / status ()', is_destructive: opaque,
          allowed_scopes: ['once', 'conversation'], observed_at: new Date().toISOString() }];
      });
      f.directoryRead(async request => {
        const page = f.directory(request);
        for (const item of page.items) if (item.type === 'instance_access') {
          Object.assign(item, { permissions: ['supervise', scenario === 'no permission' ? 'respond' : 'approve_tools'] });
        }
        return page;
      });
      f.read(async (id, dispatch) => {
        const data = f.terminal(id, dispatch);
        if (id === target.instance_id && data.operation === 'conversations.catalog' && !delivered.length) {
          Object.assign(data.result.items[0], { attention: 'tool_approval' });
        }
        return data;
      });
    });
    const footer = () => container.querySelector('[data-testid="tool-approval-footer"]');
    const button = (text: string) => [...(footer()?.querySelectorAll('button') ?? [])].find(b => b.textContent === text);
    await open('Alpha');
    if (scenario === 'no permission') {
      expect(footer()).toBeNull();
      expect(pages).toBe(0);
      expect(container.textContent).toContain(en.settings.connectReader.attention.tool_approval);
      return;
    }
    await settle(() => Boolean(footer()));
    expect(button(en.chat.toolApprovalAllowConversation)).toBeUndefined();
    expect(container.querySelector('textarea')).toBeNull();
    if (!opaque) {
      expect(footer()?.textContent).toContain('studio / status');
      expect(footer()?.textContent).not.toContain(en.chat.toolApprovalCategoryModify);
    }
    if (scenario === 'switch') {
      const allow = button(en.chat.toolApprovalAllowOnce)!;
      await open('Beta');
      await act(async () => allow.click());
      expect(footer()).toBeNull();
      expect(delivered).toHaveLength(0);
      return;
    }
    if (opaque) {
      expect(button(en.chat.toolApprovalAllowOnce)).toBeUndefined();
      expect(footer()?.textContent).toContain('Alpha');
      await act(async () => button(en.chat.toolApprovalDeny)!.click());
      const reason = footer()!.querySelector('textarea')!;
      const fill = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(reason, value);
        reason.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await fill('Check /tmp/private');
      await act(async () => button(en.chat.toolApprovalConfirmDeny)!.click());
      expect(delivered).toHaveLength(0);
      expect(reason.value).toBe('Check /tmp/private');
      await fill('Skip this step');
    }
    const submit = button(opaque ? en.chat.toolApprovalConfirmDeny : en.chat.toolApprovalAllowOnce)!;
    await act(async () => { submit.click(); submit.click(); });
    await settle(() => !footer());
    expect(delivered).toHaveLength(1);
    expect(delivered[0].message).toMatchObject({ kind: 'tool_approval.resolve', target, expected_revision: 17,
      payload: opaque ? { verdict: 'deny', reason: 'Skip this step' } : { verdict: 'approve', grant_scope: 'once' } });
    if (scenario === 'lost receipt') expect(actionError).toHaveBeenCalledWith(en.settings.connectReader.approvalUnconfirmed);
  });

  it.each(['answer', 'replaced', 'withheld', 'lost receipt', 'retry'] as const)('handles a connected questionnaire in Chat (%s)', async scenario => {
    const id = 'instance:alpha';
    const ref = { instance_id: id, kind: 'conversation' as const, conversation_id: 'conversation:same' };
    const answers: unknown[] = [], sends: ChatExchange[] = [];
    let revision = 4, pending = true, reads = 0;
    const { fixture } = await mount({}, f => {
      enableSending(f, sends);
      f.ports.outbox!.edit(ref, 'Next message');
      f.read(async (target, dispatch) => {
        if (dispatch.kind === 'events' || dispatch.kind === 'negotiate') throw new Error('Unexpected request');
        const { operation, request_id, account_id, body } = dispatch.request;
        const response = (result: unknown) => ({ contract_version: '2.0', type: 'response', operation, request_id, account_id, result });
        if (operation === 'conversation.interactions') {
          reads++;
          return response({ ref, snapshot_id: 'snapshot-' + revision, revision, generation_id: null,
            expires_at: new Date(Date.now() + 30000).toISOString(),
            actions: scenario === 'withheld' ? [] : ['answer'],
            question: { assistant_message_id: 'question-' + revision, steps: [
              { step_id: 'format', prompt: 'Format ' + revision, choices: ['PDF', 'CSV'], free_text_allowed: false },
              { step_id: 'name', prompt: 'Report title', choices: [], free_text_allowed: true, free_text_placeholder: 'Title' },
            ] } });
        }
        if (operation === 'conversation.interact') {
          answers.push(body);
          if (scenario === 'retry' && answers.length === 1) throw new Error('Offline');
          pending = false;
          if (scenario === 'lost receipt') throw new Error('Lost receipt');
          return response({ outcome: 'applied', revision: revision + 1 });
        }
        const data = f.terminal(target, dispatch);
        if (target === id && operation === 'conversations.catalog' && pending) Object.assign(data.result.items[0], { attention: 'user_request' });
        return data;
      });
    });
    const footer = () => document.querySelector<HTMLElement>('[data-testid="questionnaire-footer"]');
    const title = () => footer()?.querySelector('input');
    const choice = () => footer()?.querySelector<HTMLButtonElement>('[data-testid="questionnaire-choice-list"] button');
    await open('Alpha');
    await settle(() => reads > 0);
    if (scenario === 'withheld') {
      expect(footer()).toBeNull();
      expect(document.body.textContent).not.toContain('Format 4');
      expect(document.body.textContent).toContain(en.settings.connectReader.attention.user_request);
      expect(answers).toHaveLength(0);
      return;
    }
    await settle(() => Boolean(choice()));
    expect(document.querySelector('textarea')).toBeNull();
    expect(title()).toBeNull();
    await act(async () => choice()!.click());
    expect(title()?.placeholder).toBe('Title');
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title(), value);
      title()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type('Annual report');
    expect(answers).toHaveLength(0);
    if (scenario === 'replaced') {
      const old = title()!;
      revision++;
      await act(async () => fixture.emit(id, [{ kind: 'conversation.interactions_changed', scope: ref, revision }]));
      await settle(() => Boolean(footer()?.textContent?.includes('Format 5')));
      await act(async () => old.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await act(async () => choice()!.click());
      expect(title()?.value).toBe('');
      expect(answers).toHaveLength(0);
      return;
    }
    await open('Beta');
    expect(footer()).toBeNull();
    expect(document.querySelector('textarea')?.value).toBe('');
    await open('Alpha');
    await settle(() => title()?.value === 'Annual report');
    const enter = () => { title()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); };
    await type('x'.repeat(4001));
    await act(async () => enter());
    expect(answers).toHaveLength(0);
    await type('Annual report');
    actionError.mockClear();
    await act(async () => { enter(); enter(); });
    if (scenario === 'retry') {
      await settle(() => actionError.mock.calls.length === 1 && title()?.value === 'Annual report');
      expect(answers).toHaveLength(1);
      actionError.mockClear();
      await act(async () => enter());
    }
    await settle(() => document.querySelector('textarea')?.value === 'Next message');
    expect(answers).toHaveLength(scenario === 'retry' ? 2 : 1);
    expect(answers.at(-1)).toMatchObject({ action: 'answer', ref, expected_revision: 4, snapshot_id: 'snapshot-4',
      assistant_message_id: 'question-4', answers: [{ step_id: 'format', answer: 'PDF' }, { step_id: 'name', answer: 'Annual report' }] });
    expect(actionError.mock.calls.length).toBe(scenario === 'lost receipt' ? 1 : 0);
    expect(sends).toHaveLength(0);
    expect(footer()).toBeNull();
  });

  it.each(['stop', 'finish', 'withheld', 'lost stop receipt'] as const)('follows the displayed generation and preserves the next draft (%s)', async scenario => {
    const id = 'instance:alpha';
    const ref = { instance_id: id, kind: 'conversation' as const, conversation_id: 'conversation:same' };
    const stops: unknown[] = [], sends: ChatExchange[] = [];
    let running = true, revision = 4;
    const { fixture } = await mount({}, f => {
      enableSending(f, sends);
      f.read(async (target, dispatch) => {
        if (dispatch.kind === 'events' || dispatch.kind === 'negotiate') throw new Error('Unexpected request');
        const { operation, request_id, account_id, body } = dispatch.request;
        const response = (result: unknown) => ({ contract_version: '2.0', type: 'response', operation, request_id, account_id, result });
        const observed_at = new Date().toISOString(), expires_at = new Date(Date.now() + 15000).toISOString();
        const generation_id = 'generation-' + revision;
        if (operation === 'conversation.interactions') return response({ ref, snapshot_id: 'capture-' + revision,
          revision, expires_at, question: null, generation_id, actions: scenario === 'withheld' ? [] : ['stop'] });
        if (operation === 'conversation.interact') {
          stops.push(body);
          running = false;
          if (scenario === 'lost stop receipt') throw new Error('Lost stop receipt');
          return response({ outcome: 'applied', revision: revision + 1 });
        }
        if (operation === 'conversation.reflections.read') {
          const text = 'Progress ' + revision;
          const items = scenario === 'withheld' ? [] : [{ fragment_id: 'fragment', block_id: 'block', block_index: 0,
            offset_bytes: 0, total_bytes: text.length, state: 'partial', text }];
          return response({ ref, message_id: 'message:000649', turn_id: 'turn', source: 'active', generation_id,
            content_state: items.length ? 'available' : 'withheld', items, page: { observed_at, expires_at, revision,
              snapshot_id: 'reflection', offset: 0, total: items.length, next_cursor: null, export_policy_revision: 'visible-1' } });
        }
        const data = f.terminal(target, dispatch);
        if (target === id && operation === 'conversations.catalog' && running) Object.assign(data.result.items[0], { attention: 'generating' });
        if (target === id && operation === 'conversation.window') {
          const last = data.result.items.at(-1)!;
          if (running) {
            Reflect.deleteProperty(last, 'text');
            Object.assign(last, { content_state: 'pending', completion: 'unknown', reason: 'generating' });
          } else Object.assign(last, { text: 'Validated reply', completion: stops.length ? 'incomplete' : 'complete' });
        }
        return data;
      });
    });
    const center = () => document.querySelector('[data-tour-id="center-panel"]')!;
    const stop = () => document.querySelector<HTMLButtonElement>('[data-tour-id="chat-stop-button"]');
    await open('Alpha');
    await settle(() => center().textContent!.includes(en.settings.connectReader.attention.generating));
    expect(center().textContent).not.toContain(en.settings.connectReader.completion.unknown);
    if (scenario === 'withheld') {
      expect(stop()).toBeNull();
      expect(center().textContent).not.toContain('Progress');
      return;
    }
    await settle(() => Boolean(stop()) && center().textContent!.includes('Progress 4'));
    const reflection = center().querySelector<HTMLButtonElement>('[data-tour-id="chat-transcript"] button[aria-expanded="false"]')!;
    await act(async () => reflection.click());
    expect(reflection.getAttribute('aria-expanded')).toBe('true');
    expect(center().textContent).toContain('Progress 4');
    const field = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Next message');
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(stops).toHaveLength(0);
    if (scenario === 'lost stop receipt') {
      actionError.mockClear();
      await act(async () => stop()!.click());
      await settle(() => actionError.mock.calls.length === 1);
      expect(stops).toHaveLength(1);
    } else if (scenario === 'stop') {
      const first = stop()!;
      revision++;
      await act(async () => fixture.emit(id, [{ kind: 'conversation.interactions_changed', scope: ref, revision }]));
      await settle(() => Boolean(stop()) && stop() !== first && center().textContent!.includes('Progress 5'));
      expect(center().textContent).not.toContain('Progress 4');
      const current = stop()!;
      await act(async () => { first.click(); current.click(); current.click(); });
      expect(stops).toEqual([expect.objectContaining({ action: 'stop', ref, snapshot_id: 'capture-5', expected_revision: 5, generation_id: 'generation-5' })]);
    } else {
      running = false;
      await act(async () => fixture.emit(id, [
        { kind: 'conversations.changed', scope: { instance_id: id }, revision: 6 },
        { kind: 'conversation.resource_changed', scope: ref, revision: 6 },
      ]));
      expect(stops).toHaveLength(0);
    }
    await settle(() => center().textContent!.includes('Validated reply') && Boolean(document.querySelector('textarea')));
    expect(center().textContent).not.toContain('Progress');
    expect(stop()).toBeNull();
    expect(document.querySelector('textarea')?.value).toBe('Next message');
    expect(sends).toHaveLength(0);
  });

  it('isolates drafts and sends to the displayed machine using the card revision, then refreshes the transcript', async () => {
    const exchanges: ChatExchange[] = [];
    const { fixture } = await mount({}, f => enableSending(f, exchanges));
    const input = () => document.querySelector('textarea')!;
    await open('Alpha');
    expect(input()).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'Bonjour Alpha');
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await open('Beta');
    expect(input().value).toBe('');
    await open('Alpha');
    expect(input().value).toBe('Bonjour Alpha');
    for (const modifiers of [{ shiftKey: true }, { ctrlKey: true }, { isComposing: true }, { repeat: true }]) {
      await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...modifiers, bubbles: true })); });
    }
    expect(exchanges).toHaveLength(0);
    await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await settle(() => [...document.querySelectorAll('article')].some(article => article.textContent === 'Bonjour Alpha'));
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].message).toMatchObject({ expected_revision: 8, payload: { content: 'Bonjour Alpha' },
      target: { instance_id: 'instance:alpha', conversation_id: 'conversation:same' } });
    expect(input().value).toBe('');
    expect(document.querySelector<HTMLButtonElement>('[data-tour-id="chat-send-button"]')?.disabled).toBe(true);
    await act(async () => fixture.changeAccount());
    expect(input()).toBeNull();
  });
  it.each(['unsupported', 'supervise only', 'archived'] as const)('keeps %s chats read-only', async scenario => {
    const { render } = await mount({}, f => {
      enableSending(f, []);
      if (scenario === 'unsupported') f.negotiate((id, request) => Promise.resolve(f.negotiated(id, request)));
      if (scenario === 'supervise only') f.directoryRead(async request => f.directory(request));
    });
    if (scenario === 'archived') await render(true, true);
    else expect(card('New on Alpha')).toBeUndefined();
    await open('Alpha');
    expect(document.querySelector('textarea')).toBeNull();
  });
  it('routes rapid selections and new drafts to one computer, preserving drafts across modes', async () => {
    const { fixture, render } = await mount({}, f => {
      enableSending(f, []);
      f.read(async (id, dispatch) => {
        if (dispatch.kind !== 'submit') throw new Error('No command expected');
        const { operation, request_id, account_id } = dispatch.request;
        const response = (result: unknown) => ({ contract_version: '2.0', type: 'response', operation, request_id, account_id, result });
        const observed_at = new Date().toISOString(), expires_at = new Date(Date.now() + 30000).toISOString();
        if (operation === 'workspace.list' || operation === 'projects.list') return response({
          ...(operation === 'workspace.list' && { mode: 'Architect', instance_id: id }),
          items: [], page: { observed_at, expires_at, snapshot_id: 'empty', revision: 1, total: 0, offset: 0,
            next_cursor: null, export_policy_revision: 'visible-1' },
        });
        if (operation === 'instance.models') return response({ instance_id: id, observed_at, expires_at,
          models: [{ provider_id: 'provider', provider_name: 'Example', model_id: 'model', model_name: 'Remote model', reasoning_efforts: [] }] });
        return f.terminal(id, dispatch);
      });
    });
    const target = () => document.querySelector('output')!.dataset;
    const field = () => document.querySelector('textarea')!;
    await act(async () => { card('Alpha Chat 1').click(); card('Beta Chat 1').click(); });
    await settle(() => document.body.textContent!.includes('instance:beta message'));
    expect(target().host).toBe('instance:beta');
    expect(target().entity).toBe('conversation:same');
    expect(fixture.owner()!.diagnostics().subscribers).toBe(3);
    await act(async () => document.querySelector<HTMLButtonElement>('output button')!.click());
    await settle(() => document.body.textContent!.includes('Remote model'));
    expect(target().host).toBe('instance:beta');
    expect(target().entity).toBeUndefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'Draft on Beta');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render(true, false, 'plan', 'Architect');
    expect(document.querySelector('output')).toBeNull();
    await render();
    await settle(() => !!card('New on Alpha') && !!card('New on Beta'));
    await act(async () => card('New on Alpha').click());
    expect(field().value).toBe('');
    await act(async () => card('New on Beta').click());
    expect(field().value).toBe('Draft on Beta');
  });

  it('copies only the displayed text without activating remote links or local message actions', async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = mock(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      await mount();
      await open('Beta');
      for (const role of ['user', 'assistant']) {
        const row = document.querySelector(`article[data-chat-message-role="${role}"]`)!;
        const buttons = row.querySelectorAll('button');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].getAttribute('aria-label')).toBe(en.common.copy);
        expect(row.textContent).toContain('[local](macro:synthetic)');
        await act(async () => buttons[0].click());
        expect(writeText).toHaveBeenLastCalledWith(row.textContent);
      }
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('switches between equal IDs without local actions or a dialog and releases subscriptions', async () => {
    const { fixture, render } = await mount();
    expect(fixture.owner()!.diagnostics().targets).toBe(2);
    expect(document.querySelector('[role="dialog"],select')).toBeNull();
    await open('Alpha');
    expect(document.body.textContent).not.toContain('Local tools');
    await open('Beta');
    expect(document.body.textContent).not.toContain('instance:alpha message');
    expect(document.querySelectorAll('img,video,iframe,a[href]')).toHaveLength(0);
    expect(document.body.textContent).toContain('<img src=');
    expect(document.querySelectorAll('[aria-current=true]')).toHaveLength(1);
    expect(fixture.owner()!.diagnostics().subscribers).toBe(3);
    await act(async () => document.querySelector<HTMLButtonElement>('header button')!.click());
    expect(document.activeElement).toBe(card('Beta Chat 1'));
    expect(document.body.textContent).toContain('Local Chat');
    expect(document.body.textContent).toContain('Local tools');
    expect(fixture.owner()!.diagnostics().subscribers).toBe(2);
    await render(false);
    expect(fixture.owner()!.diagnostics()).toMatchObject({ targets: 0, subscribers: 0 });
    expect(fixture.listeners.size).toBe(0);
    expect(card('Alpha Chat 1')).toBeUndefined();
  });
  it('returns to local content on local selection and reloads the remote archive filter', async () => {
    const { fixture, render } = await mount();
    await open('Alpha');
    await render(true, false, 'another-local');
    expect(document.body.textContent).toContain('Local Chat');
    await render(true, true, 'another-local');
    await settle(() => Boolean(card('Alpha Chat 1') && card('Beta Chat 1')));
    const reads = fixture.calls.flatMap(({ dispatch }) => dispatch.kind === 'submit'
      && dispatch.request.operation === 'conversations.catalog' ? [dispatch.request.body] : []);
    expect(reads.slice(-2)).toMatchObject([
      { filter: { archived: 'archived' } }, { filter: { archived: 'archived' } },
    ]);
  });
  it('removes protected DOM when hidden and retires it on account change', async () => {
    const { fixture } = await mount();
    await open('Alpha');
    await act(async () => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
    expect(document.body.textContent).not.toContain('Alpha Chat 1');
    expect(document.body.textContent).not.toContain('Alpha PC');
    expect(fixture.owner()!.diagnostics().subscribers).toBe(0);
    await act(async () => fixture.changeAccount());
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    expect(fixture.listeners.size).toBe(0);
    expect(document.querySelectorAll('article')).toHaveLength(0);
  });
});

it('keeps B7 RAM passive offline, removes selection/copy paths, and strips protected DOM at authority expiry', async () => {
  let now=0; const timers=new Map<object,{at:number;run():void}>();
  const timer=(run:()=>void,ms:number)=> { const key={}; timers.set(key,{at:now+ms,run}); return ()=> { timers.delete(key); }; };
  const { fixture } = await mount({ authorityLifetimeMs: 30000, monotonicNow:()=>now, timer });
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Alpha Chat 1'))!.click());
  await settle(() => document.body.textContent!.includes('instance:alpha message'));
  const panel = document.querySelector('aside')!;
  const text = document.querySelector('article')!;
  const range = document.createRange(); range.selectNodeContents(text); window.getSelection()!.addRange(range);
  await act(async () => { Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }); window.dispatchEvent(new Event('offline')); });
  expect(document.body.textContent).toContain('instance:alpha message'); expect(document.body.textContent).not.toContain('Alpha PC');
  expect(window.getSelection()!.toString()).toBe('');
  expect(document.querySelector('article button')).toBeNull();
  for (const event of ['copy','cut','dragstart']) expect(text.dispatchEvent(new Event(event, { bubbles:true, cancelable:true }))).toBe(false);
  expect(text.dispatchEvent(new KeyboardEvent('keydown', { key:'c', ctrlKey:true, bubbles:true, cancelable:true }))).toBe(false);
  expect([...panel.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent !== 'Close').every(b => b.disabled)).toBe(true);
  expect(document.querySelectorAll('img,video,iframe,a[href]')).toHaveLength(0);
  await act(async () => { now=30000; for(const [key,value] of [...timers]) if(value.at<=now) { timers.delete(key); value.run(); } });
  await settle(() => !document.body.textContent!.includes('instance:alpha message'));
  expect(document.body.textContent).not.toContain('Alpha Chat 1'); expect(document.querySelector('article')).toBeNull();
  expect(document.body.textContent).not.toContain('Local Chat');
  expect(document.body.textContent).not.toContain('Local tools');
  expect(fixture.owner()!.diagnostics().subscribers).toBe(3);
  await act(async () => document.querySelector<HTMLButtonElement>('header button')!.click());
  expect(document.body.textContent).toContain('Local Chat');
  expect(fixture.owner()!.diagnostics().subscribers).toBe(2);
});

it('revalidates a pagehide/pageshow return without visibilitychange and removes the lifecycle listeners', async () => {
  const additions=spyOn(window,'addEventListener'), removals=spyOn(window,'removeEventListener');
  try {
    const {fixture}=await mount({authorityLifetimeMs:30000});
    const before=fixture.calls.filter(c=>c.dispatch.kind==='negotiate').length;
    await act(async ()=>window.dispatchEvent(new Event('pagehide')));
    expect(document.body.textContent).not.toContain('Alpha Chat 1'); expect(document.body.textContent).not.toContain('Alpha PC');
    expect(fixture.owner()!.diagnostics()).toMatchObject({targets:0,subscribers:0});
    await act(async ()=>window.dispatchEvent(new Event('pageshow')));
    await settle(()=>document.body.textContent!.includes('Alpha Chat 1'));
    expect(fixture.calls.filter(c=>c.dispatch.kind==='negotiate')).toHaveLength(before + 2);
    const lifecycleAdded=additions.mock.calls.filter(([type])=>type==='pageshow' || type==='pagehide');
    expect(lifecycleAdded.length).toBeGreaterThan(0);
    await act(async ()=>root.unmount());
    const lifecycleRemoved=removals.mock.calls.filter(([type])=>type==='pageshow' || type==='pagehide');
    expect(lifecycleRemoved).toEqual(lifecycleAdded); expect(fixture.listeners.size).toBe(0);
    const count=fixture.calls.length; window.dispatchEvent(new Event('pageshow')); expect(fixture.calls).toHaveLength(count);
  } finally { additions.mockRestore(); removals.mockRestore(); }
});
