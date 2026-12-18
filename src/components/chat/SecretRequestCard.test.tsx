import { expect, it, mock, spyOn } from 'bun:test';
import { act, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import * as ipc from '../../services/ipc/mcp';
import {
  chatPrivateCallCard, readSecretRequest, replyToChatPrivateCall, runChatPrivateCall,
  type McpCallDestination, type SecretRequest,
} from '../../services/chatPrivateCall';
import type { ScopedTurnConfiguration } from '../../services/configurationClient';

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, string>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  }),
}));
const openedUrls: string[] = [];
mock.module('../../services/externalUrlOpener', () => ({
  openExternalUrl: async (url: string) => { openedUrls.push(url); },
}));

const { SecretRequestCard } = await import('../ui/SecretRequestCard');

const readMcpCall = (args: Record<string, unknown>) => readSecretRequest(args) as SecretRequest & { destination: McpCallDestination };

function PendingPrivateCall() {
  const request = useSyncExternalStore(chatPrivateCallCard.subscribe, chatPrivateCallCard.getState);
  return request && <SecretRequestCard request={request} onReply={values => replyToChatPrivateCall(request.id, values)} />;
}

it('sends the masked value only through the private reply, then returns a status to Chat', async () => {
  const selector = { serverId: 'fixture', projectIds: [] };
  const secret = 'synthetic-private-token';
  const config: ScopedTurnConfiguration = {
    projectIds: [], focusProjectId: null, riskLevel: 'balanced', maxTurns: null,
    models: {}, builtInTools: {}, modeTools: {}, allowedMcpServerIds: ['fixture'],
    mcpServers: { fixture: { enabled: true, transport: { type: 'streamable_http', url: 'https://fixture.test/mcp' } } },
  };
  let complete!: (outcome: ipc.PrivateCallOutcome) => void;
  const start = spyOn(ipc, 'mcpPrivateCall').mockImplementation((_params, receive) => {
    receive({ id: 'private-request', destination: 'https://fixture.test/mcp', toolName: 'read_status', headerName: 'x-api-key' });
    return new Promise((resolve) => { complete = resolve; });
  });
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async () => { complete({ kind: 'completed', choice: 1 }); });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    let operation!: ReturnType<typeof runChatPrivateCall>;
    await act(async () => {
      root.render(<PendingPrivateCall />);
      operation = runChatPrivateCall(readMcpCall({
        reason: 'Read the status',
        fields: [{ name: 'API_KEY', label: 'Fixture key' }],
        destination: {
          kind: 'mcp_call', server_id: 'fixture', tool_name: 'read_status', arguments: {},
          delivery: { kind: 'header', name: 'X-Api-Key' },
          result_selection: { field: 'status', choices: ['down', 'ready'] },
        },
      }), config, {
        conversationId: 'conversation', assistantMessageId: 'assistant', signal: new AbortController().signal,
        revalidate: async () => true,
      });
    });
    const form = container.querySelector('form')!;
    const input = form.querySelector('input')!;
    const detailsButton = form.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const details = document.getElementById(detailsButton.getAttribute('aria-controls')!)!;
    const recipient = Array.from(form.querySelectorAll('dd')).find(item => item.textContent?.endsWith('https://fixture.test/mcp'));
    expect(recipient).toBeDefined();
    expect(details.contains(recipient!)).toBe(false);
    expect(details.hidden).toBe(true);
    expect(form.querySelector('h3')?.textContent).toBe('Private information requested');
    expect(form.getAttribute('aria-labelledby')).toBe(form.querySelector('h3')!.id);
    expect(recipient!.textContent).toContain('read_status');
    expect(details.textContent).toContain('fixture / read_status');
    expect(details.textContent).toContain('x-api-key header');
    const reason = form.querySelector('[class*="border-l-2"]')!;
    expect(details.contains(reason)).toBe(false);
    expect(reason.textContent).toBe('Reason given by the assistant: Read the status');
    expect(input.type).toBe('password');
    expect(form.querySelector(`label[for="${input.id}"]`)?.textContent).toBe('Fixture key');
    // A named header accepts inner spaces but no accented letters.
    for (const [value, valid] of [['two words', true], ['accentué', false], [' leading', false]] as const) {
      input.value = value;
      expect(input.checkValidity()).toBe(valid);
    }
    input.value = secret;
    await act(async () => { detailsButton.click(); });
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
    expect(details.hidden).toBe(false);
    expect(input.value).toBe(secret);
    expect(JSON.stringify(chatPrivateCallCard.getState())).not.toContain(secret);
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(await operation).toEqual({ kind: 'completed', choice: 1 });
    });
    expect(start.mock.calls[0]?.[0]).toMatchObject({
      selector, toolName: 'read_status', arguments: {},
      fields: [{ name: 'API_KEY', secret: true }],
      delivery: { kind: 'header', name: 'X-Api-Key' },
      resultSelection: { field: 'status', choices: ['down', 'ready'] },
    });
    expect(JSON.stringify(start.mock.calls)).not.toContain(secret);
    expect(reply.mock.calls).toEqual([['private-request', { API_KEY: secret }]]);
    expect(chatPrivateCallCard.getState()).toBeNull();
    expect(container.querySelector('form')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    start.mockRestore();
    reply.mockRestore();
  }
});

it('declines without sending the value if the live Chat policy changed', async () => {
  const config: ScopedTurnConfiguration = {
    projectIds: [], focusProjectId: null, riskLevel: 'balanced', maxTurns: null,
    models: {}, builtInTools: {}, modeTools: {}, allowedMcpServerIds: ['fixture'],
    mcpServers: { fixture: { enabled: true, transport: { type: 'streamable_http', url: 'https://fixture.test/mcp' } } },
  };
  let complete!: (outcome: ipc.PrivateCallOutcome) => void;
  let checks = 0;
  const start = spyOn(ipc, 'mcpPrivateCall').mockImplementation((_params, receive) => {
    receive({ id: 'revoked', destination: 'https://fixture.test/mcp', toolName: 'read_status', headerName: 'authorization' });
    return new Promise((resolve) => { complete = resolve; });
  });
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async () => { complete({ kind: 'declined' }); });
  try {
    const operation = runChatPrivateCall(readMcpCall({
      reason: 'Read the status', fields: [{ name: 'TOKEN', label: 'Token' }],
      destination: { kind: 'mcp_call', server_id: 'fixture', tool_name: 'read_status', arguments: {} },
    }), config, {
      conversationId: 'conversation', assistantMessageId: 'assistant', signal: new AbortController().signal,
      // Allowed when the card appears, revoked by the time the user answers.
      revalidate: async () => checks++ === 0,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    await replyToChatPrivateCall('revoked', { TOKEN: 'synthetic-private-token' });
    expect(await operation).toEqual({ kind: 'declined' });
    expect(reply.mock.calls).toEqual([['revoked', null]]);
  } finally {
    start.mockRestore();
    reply.mockRestore();
  }
});

it('asks for several values, lets the user check a masked one and opens the sign-in page', async () => {
  const replies: (Record<string, string> | null)[] = [];
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<SecretRequestCard request={{
        toolName: 'sign_in', destination: 'https://fixture.test/mcp', serverId: 'fixture', headerName: 'x-session',
        reason: 'Sign in to the fixture account', url: 'https://accounts.fixture.test/login',
        fields: [
          { name: 'EMAIL', label: 'Email address', placeholder: 'name@example.test', secret: false },
          { name: 'PASSWORD', label: 'Password', secret: true },
        ],
      }} onReply={async values => { replies.push(values); }} />);
    });
    const form = container.querySelector('form')!;
    const [email, password] = Array.from(form.querySelectorAll('input'));
    expect(email.type).toBe('text');
    expect(email.placeholder).toBe('name@example.test');
    expect(password.type).toBe('password');
    expect(Array.from(form.querySelectorAll('label')).map(label => label.textContent)).toEqual(['Email address', 'Password']);
    // No Authorization header: the value may contain inner spaces and is not limited to one word.
    password.value = 'synthetic password';
    const reveal = form.querySelector<HTMLButtonElement>('[aria-pressed]')!;
    await act(async () => { reveal.click(); });
    expect(password.type).toBe('text');
    expect(password.value).toBe('synthetic password');
    await act(async () => { reveal.click(); });
    expect(password.type).toBe('password');
    expect(password.value).toBe('synthetic password');
    password.value = '';
    const setup = Array.from(form.querySelectorAll('button')).find(button => button.textContent === 'Open the sign-in page suggested by the assistant')!;
    const host = document.getElementById(setup.getAttribute('aria-describedby')!)!;
    expect(host.textContent).toBe('accounts.fixture.test');
    expect(host.className).toContain('break-all');
    await act(async () => { setup.click(); });
    expect(openedUrls).toEqual(['https://accounts.fixture.test/login']);
    email.value = 'person@example.test';
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(replies).toEqual([]);
    password.value = 'synthetic password';
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(replies).toEqual([{ EMAIL: 'person@example.test', PASSWORD: 'synthetic password' }]);
    expect(email.value).toBe('');
    expect(password.value).toBe('');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('saves several values as declared, with free text except for a header', async () => {
  const replies: (Record<string, string> | null)[] = [];
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<SecretRequestCard request={{
        kind: 'store', reason: 'Connect the customer database',
        fields: [
          { name: 'DB_USER', label: 'Username', secret: false },
          { name: 'DB_PASSWORD', label: 'Password', secret: true },
          { name: 'API_KEY', label: 'Gateway key', secret: true },
        ],
        targets: [
          { field: 'DB_USER', rule: 'text', replaces: false, kind: 'mcpEnv', serverId: 'clients', serverName: 'Customer base', key: 'DB_USER', header: false },
          { field: 'DB_PASSWORD', rule: 'text', replaces: true, kind: 'mcpEnv', serverId: 'clients', serverName: null, key: 'DB_PASSWORD', header: false },
          { field: 'API_KEY', rule: 'header', replaces: false, kind: 'mcpEnv', serverId: 'clients', serverName: 'Customer base', key: 'X-Api-Key', header: true },
        ],
      }} onReply={async values => { replies.push(values); }} />);
    });
    const form = container.querySelector('form')!;
    const [user, password, key] = Array.from(form.querySelectorAll('input'));
    const text = form.textContent!;
    expect(text).toContain('Saved in Macro’s local vault');
    expect(text).toContain('Saved as DB_USER variable of Customer base');
    expect(text).toContain('Saved as DB_PASSWORD variable of clients');
    expect(text).toContain('Saved as X-Api-Key header of Customer base');
    // Only the target that already holds a value carries the warning.
    expect(text.match(/Replaces the saved value/g)).toHaveLength(1);
    expect(form.querySelector('[type="submit"]')?.textContent).toBe('Save');
    expect(text).toContain('Macro saves these values in its local vault and never shows them to the assistant.');
    expect(text).not.toContain('Allow access');
    expect([user.type, password.type, key.type]).toEqual(['text', 'password', 'password']);
    // Free text, accents and inner spaces included, except for a value later sent in a header.
    for (const input of [user, password]) {
      input.value = 'élodie du château';
      expect(input.checkValidity()).toBe(true);
    }
    expect(key.pattern).toBe('[!-~]([ -~]*[!-~])?');
    for (const [value, valid] of [['two words', true], ['accentué', false], [' leading', false]] as const) {
      key.value = value;
      expect(key.checkValidity()).toBe(valid);
    }
    user.value = 'élodie';
    password.value = 'mot de passe é';
    key.value = 'synthetic-gateway-key';
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(replies).toEqual([{ DB_USER: 'élodie', DB_PASSWORD: 'mot de passe é', API_KEY: 'synthetic-gateway-key' }]);
    expect([user.value, password.value, key.value]).toEqual(['', '', '']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('names a single saved value in the destination block and shows the other target kinds', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const render = async (target: Record<string, unknown>) => {
    await act(async () => {
      root.render(<SecretRequestCard request={{
        kind: 'store', reason: 'Configure the search', fields: [{ name: 'KEY', label: 'Key', secret: true }],
        targets: [{ field: 'KEY', ...target } as never],
      }} onReply={async () => undefined} />);
    });
    return container.querySelector('dl')!.textContent!;
  };
  try {
    expect(await render({ kind: 'webSearch', provider: 'brave', rule: 'header', replaces: true }))
      .toBe('RecipientSaved as Web search key (Brave)Replaces the saved value');
    expect(container.querySelector('input')!.pattern).toBe('[!-~]([ -~]*[!-~])?');
    // Tavily receives its key as a Bearer token: one word.
    await render({ kind: 'webSearch', provider: 'tavily', rule: 'bearer', replaces: false });
    expect(container.querySelector('input')!.pattern).toBe('[!-~]+');
    expect(await render({ kind: 'mcpOauthClient', serverId: 'crm', serverName: 'Support CRM', rule: 'text', replaces: false }))
      .toBe('RecipientSaved as OAuth client secret of Support CRM');
    expect(container.querySelector('input')!.pattern).toBe('');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the typed values when one exceeds what Rust accepts', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const replies: unknown[] = [];
  try {
    await act(async () => {
      root.render(<SecretRequestCard request={{
        kind: 'store', reason: 'Connect the customer base',
        fields: [{ name: 'DB_PASSWORD', label: 'Password', secret: true }],
        targets: [{ field: 'DB_PASSWORD', rule: 'text', replaces: false, kind: 'mcpEnv', serverId: 'clients',
          serverName: null, key: 'DB_PASSWORD', header: false }],
      }} onReply={async values => { replies.push(values); }} />);
    });
    const form = container.querySelector('form')!;
    const input = form.querySelector('input')!;
    // Within the 4,096-character limit of the input, but 4,098 bytes.
    input.value = 'é'.repeat(2049);
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(replies).toEqual([]);
    expect(input.value).toBe('é'.repeat(2049));
    expect(form.querySelector('[role="alert"]')?.textContent).toContain('longer than 4,096 bytes');
    input.value = 'é'.repeat(2048);
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(replies).toEqual([{ DB_PASSWORD: 'é'.repeat(2048) }]);
    expect(form.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the Operate reply a single token and labels the step', async () => {
  const core = await import('@tauri-apps/api/core');
  const invoke = spyOn(core, 'invoke').mockImplementation(async () => undefined as never);
  const { operatePrivateAccess } = await import('../../services/operatePrivateAccess');
  const { OperatePrivateAccessCards } = await import('../operate/OperatePrivateAccessCards');
  const scope = { systemStartId: 'start', source: { owner: { kind: 'library' }, revision: 'r1', sourceSha256: 'a'.repeat(64) } } as never;
  const prompt = { ...(scope as object), id: 'operate-request', step: ['Accueil', 'Vérifier'], activationId: 'activation',
    serverId: 'fixture', toolName: 'read_status', destination: 'https://fixture.test/mcp' };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    operatePrivateAccess.setState([prompt as never], true);
    const matches = await import('../operate/OperatePrivateAccessCards');
    expect(matches.matchesOperatePrivateAccess(prompt as never, scope)).toBe(true);
    await act(async () => { root.render(<OperatePrivateAccessCards scope={scope} />); });
    const form = container.querySelector('form')!;
    expect(form.querySelector('[class*="border-l-2"]')?.textContent).toBe('Step: Accueil › Vérifier');
    const input = form.querySelector('input')!;
    expect(input.pattern).toBe('[!-~]+');
    input.value = 'synthetic-token';
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(invoke.mock.calls).toEqual([['operate_private_access_reply', { id: 'operate-request', value: 'synthetic-token' }]]);
  } finally {
    operatePrivateAccess.setState([], true);
    await act(async () => root.unmount());
    container.remove();
    invoke.mockRestore();
  }
});
