import { expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as ipc from '../../services/ipc/mcp';
import { chatPrivateCallCard, runChatPrivateCall } from '../../services/chatPrivateCall';
import type { ScopedTurnConfiguration } from '../../services/configurationClient';

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const { ChatPrivateCallCard } = await import('./ChatPrivateCallCard');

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
    receive({ id: 'private-request', destination: 'https://fixture.test/mcp' });
    return new Promise((resolve) => { complete = resolve; });
  });
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async () => { complete('completed'); });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    let operation!: ReturnType<typeof runChatPrivateCall>;
    await act(async () => {
      root.render(<ChatPrivateCallCard />);
      operation = runChatPrivateCall({
        server_id: 'fixture', tool_name: 'read_status', reason: 'Read the status', arguments: {},
      }, config, new AbortController().signal);
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    const input = dialog.querySelector('input')!;
    expect(dialog.textContent).toContain('https://fixture.test/mcp');
    expect(input.type).toBe('password');
    input.value = secret;
    expect(JSON.stringify(chatPrivateCallCard.getState())).not.toContain(secret);
    await act(async () => {
      dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(await operation).toBe('completed');
    });
    expect(start.mock.calls[0]?.[0]).toMatchObject({ selector, toolName: 'read_status', arguments: {} });
    expect(JSON.stringify(start.mock.calls)).not.toContain(secret);
    expect(reply.mock.calls).toEqual([['private-request', secret]]);
    expect(chatPrivateCallCard.getState()).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    start.mockRestore();
    reply.mockRestore();
  }
});
