import { expect, it, mock } from 'bun:test';
import { act, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import type {
  AppStoreState,
  MockChatState,
  MockMessage,
} from '../ChatZone.test';

export type ArchitectScenarioContext = {
  appState: AppStoreState;
  chatState: MockChatState;
  composerEditorValue: string;
  readonly composerEditorSetTextCalls: string[];
  readonly composerEditorFocusCalls: number;
  readonly latestComposerProps: Record<string, unknown> | null;
  readonly notifyInfoMock: ReturnType<typeof mock>;
  renderChatZone: () => ReactElement;
  buildMessage: (overrides: Partial<MockMessage>) => MockMessage;
  requireContainer: () => HTMLDivElement;
  requireRoot: () => Root;
  emitAppStore: () => void;
  emitChatStore: () => void;
};

export const registerArchitectScenarios = (context: ArchitectScenarioContext) => {
  const {
    buildMessage,
    renderChatZone,
    requireContainer,
    requireRoot,
  } = context;

  it('does not create or send an Architect message when no blueprint is open', async () => {
    context.appState = {
      ...context.appState,
      mode: 'Architect',
    };
    context.chatState = {
      ...context.chatState,
      selectedConversationId: null,
      ensureConversationForCurrentMode: mock(async () => 'conv-1'),
    };

    await act(async () => {
      requireRoot().render(renderChatZone());
    });

    context.composerEditorValue = 'Peux-tu préparer le plan ?';
    await act(async () => {
      await (context.latestComposerProps?.onSend as (() => Promise<void>) | undefined)?.();
    });

    expect(context.chatState.ensureConversationForCurrentMode).not.toHaveBeenCalled();
    expect(context.chatState.createConversation).not.toHaveBeenCalled();
    expect(context.chatState.sendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps Architect chat free of legacy strategy actions (has history: %s)', async hasHistory => {
    context.appState.mode = 'Architect';
    context.chatState.messages = hasHistory
      ? [buildMessage({ id: 'msg-user-1', role: 'user', content: 'Build the system together.' })]
      : [];
    context.composerEditorValue = 'Existing user draft';
    await act(async () => { requireRoot().render(renderChatZone()); });
    expect(requireContainer().textContent).not.toContain('Generate Strategy');
    expect(requireContainer().textContent).not.toContain('Regenerate Strategy');
    expect(context.composerEditorValue).toBe('Existing user draft');
    expect(context.chatState.sendMessage).not.toHaveBeenCalled();
  });

  it('keeps normal user messages in the standard user bubble', async () => {
    context.chatState.messages = [
      buildMessage({
        id: 'msg-user-normal',
        role: 'user',
        content: 'I want to rebuild the onboarding flow.',
      }),
    ];

    await act(async () => {
      requireRoot().render(renderChatZone());
    });

    const row = requireContainer().querySelector('#chat-message-msg-user-normal');
    expect(row).not.toBeNull();
    expect(row?.querySelector('[data-testid="architect-action-message"]')).toBeNull();
    expect(row?.querySelector('[data-user-message-content="true"]')).not.toBeNull();
    expect(row?.textContent).toContain('I want to rebuild the onboarding flow.');
  });

};
