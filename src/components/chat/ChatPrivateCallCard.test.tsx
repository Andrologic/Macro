import { expect, it, mock, spyOn } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore } from 'zustand';
import * as ipc from '../../services/ipc/mcp';
import { chatPrivateCallCard, runChatPrivateCall } from '../../services/chatPrivateCall';
import type { ScopedTurnConfiguration } from '../../services/configurationClient';

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

const { ChatPrivateCallCard } = await import('./ChatPrivateCallCard');

function PendingPrivateCall() {
  const request = useStore(chatPrivateCallCard);
  return request && <ChatPrivateCallCard request={request} />;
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
    receive({ id: 'private-request', destination: 'https://fixture.test/mcp' });
    return new Promise((resolve) => { complete = resolve; });
  });
  const reply = spyOn(ipc, 'mcpPrivateReply').mockImplementation(async () => { complete('completed'); });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    let operation!: ReturnType<typeof runChatPrivateCall>;
    await act(async () => {
      root.render(<PendingPrivateCall />);
      operation = runChatPrivateCall({
        server_id: 'fixture', tool_name: 'read_status', reason: 'Read the status', arguments: {},
      }, config, {
        conversationId: 'conversation', assistantMessageId: 'assistant', signal: new AbortController().signal,
      });
    });
    const form = container.querySelector('form')!;
    const input = form.querySelector('input')!;
    const detailsButton = form.querySelector<HTMLButtonElement>('[aria-expanded]')!;
    const details = document.getElementById(detailsButton.getAttribute('aria-controls')!)!;
    const recipient = Array.from(form.querySelectorAll('dd')).find(item => item.textContent === 'https://fixture.test/mcp');
    expect(recipient).toBeDefined();
    expect(details.contains(recipient!)).toBe(false);
    expect(details.hidden).toBe(true);
    expect(details.textContent).toContain('fixture / read_status');
    expect(input.type).toBe('password');
    input.value = secret;
    await act(async () => { detailsButton.click(); });
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
    expect(details.hidden).toBe(false);
    expect(input.value).toBe(secret);
    expect(JSON.stringify(chatPrivateCallCard.getState())).not.toContain(secret);
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(await operation).toBe('completed');
    });
    expect(start.mock.calls[0]?.[0]).toMatchObject({ selector, toolName: 'read_status', arguments: {} });
    expect(JSON.stringify(start.mock.calls)).not.toContain(secret);
    expect(reply.mock.calls).toEqual([['private-request', secret]]);
    expect(chatPrivateCallCard.getState()).toBeNull();
    expect(container.querySelector('form')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    start.mockRestore();
    reply.mockRestore();
  }
});
