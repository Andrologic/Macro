import { createConnectConsumerFixture } from '../../../dev/fixtures/connectConsumer';
import { WorkspaceCenter, RemoteWorkspaceProvider } from '../connect/ConnectedWorkspace';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import en from '../../i18n/locales/en.json';
import fr from '../../i18n/locales/fr.json';
import { notify } from '../ui/toastService';
import { act, Profiler, useState } from 'react';
import { SettingsModal } from '../settings/SettingsModal';
import { Dialog } from '../ui/Dialog';
import { useAppStore } from '../../stores/useAppStore';
import { settingsRegistry } from '../../composition/settings/registry';
import { useGlobalShortcuts } from '../../hooks/useGlobalShortcuts';
import { createDeferred } from '../../test-utils/deferred';
import { createRoot, type Root } from 'react-dom/client';
import { useChatStore } from '../../stores/useChatStore';
import {
  applyArchiveViewSelection,
  ConversationArchive,
  ConversationItem,
  resolveArchiveViewSelection,
} from './ConversationArchive';
import { useConversationArchiveStore } from '../../stores/useConversationArchiveStore';
import {
  DEFAULT_CHAT_VIEW_FILTERS,
} from '../../services/viewFilterPreferences';
import { useViewFilterStore } from '../../stores/useViewFilterStore';
import { PREF_KEYS, savePreference } from '../../services/preferences';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';

const flushRender = async () => {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
  await Promise.resolve();
};

describe('ConversationArchive', () => {
  const initialChatState = useChatStore.getState();
  const initialAppState = useAppStore.getState();
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  let stateValues: Record<string, unknown> = {};
  let restoreSettingsContribution: (() => void) | undefined;
  let invokeMock = mock(async (
    _command?: string,
    _payload?: Record<string, unknown>,
  ): Promise<unknown> => undefined);

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() { return this.hasAttribute('data-conversation-actions-menu') ? 208 : this.classList.contains('overflow-y-auto') ? 600 : 80; },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return 280; } });
    useAppStore.setState({ settingsOpen: false, mode: 'Chat' });
    stateValues = {};
    invokeMock = mock(async (
      command?: string,
      payload?: Record<string, unknown>,
    ): Promise<unknown> => {
      // A host search can also reach the debounced local message index.
      if (command === 'db_search_messages') return { results: [], nextOffset: null };
      if (command === 'db_conversation_import_archives') return;
      if (command === 'db_conversation_metadata') return (stateValues.chatArchivedConversationIds as string[] ?? []).map(id => ({ conversation_id: id, archived: true }));
      if (command === 'state_get_snapshot') {
        return { schemaVersion: 1, values: structuredClone(stateValues) };
      }
      if (command === 'state_set_value') {
        stateValues[String(payload?.key)] = structuredClone(payload?.value);
        return {
          schemaVersion: 1,
          values: structuredClone(stateValues),
        };
      }
      return undefined;
    });
    let nativeArchiveQueue: Promise<unknown> = Promise.resolve();
    // Keep the existing delayed/failing persistence controls, while exercising
    // the native archive command and metadata refresh used by the component.
    installTauriRuntimeMock((async (command: string, payload?: Record<string, unknown>) => {
      if (command === 'db_list_conversations') return structuredClone(useChatStore.getState().conversations);
      if (command === 'db_conversation_metadata') return (stateValues[PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS] as string[] ?? []).map(id => ({ conversation_id: id, archived: true, response_revision: 0, read_revision: 0 }));
      if (command === 'db_conversation_set_archives') {
        const operation = nativeArchiveQueue.then(async () => {
          const current = new Set(stateValues[PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS] as string[] ?? []);
          for (const id of payload?.ids as string[]) {
            if (payload?.archived) current.add(id); else current.delete(id);
          }
          return invokeMock('state_set_value', { key: PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, value: [...current] });
        });
        nativeArchiveQueue = operation.catch(() => undefined);
        return operation;
      }
      return invokeMock(command, payload);
    }) as never);
    useViewFilterStore.setState({
      chat: { ...DEFAULT_CHAT_VIEW_FILTERS },
      isHydrated: true,
    });
    window.localStorage.setItem('macro_chatArchivedConversationIds', '[]');
    useChatStore.setState({
      ...useChatStore.getState(),
      conversations: [
        {
          id: 'conversation-1',
          title: 'Conversation active',
          scope_mode: 'Chat',
          task_id: null,
          project_id: 'project-1',
          last_message: 'Dernier message',
          message_count: 1,
          updated_at: '2026-08-16T10:00:00.000Z',
          is_unread: false,
        },
      ],
      selectedConversationId: 'conversation-1',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushRender();
    });
    restoreSettingsContribution?.();
    restoreSettingsContribution = undefined;
    container?.remove();
    container = null;
    root = null;
    useChatStore.setState(initialChatState, true);
    useAppStore.setState(initialAppState, true);
    useConversationArchiveStore.setState({ archivedConversationIds: new Set() });
    removeTauriRuntimeMock();
    if (heightDescriptor) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', heightDescriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
    if (widthDescriptor) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', widthDescriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'offsetWidth');
  });

  it.each([false, true])('cleans committed overlapping archives and preserves drafts on failure: %s', async (failSecondWrite) => {
    const active = useChatStore.getState().conversations[0];
    const first = { ...active, id: 'audit-a', title: 'Audit A' };
    const second = { ...active, id: 'audit-b', title: 'Audit B' };
    const writing = createDeferred<void>();
    const release = createDeferred<void>();
    const discard = mock((id: string) => initialChatState.discardComposerDraftForConversation(id));
    useChatStore.setState({
      conversations: [first, second, active],
      discardComposerDraftForConversation: discard,
      composerDraftsByContextKey: {
        'conversation:audit-a': { text: 'Brouillon A', images: [], contextRefs: [] },
        'conversation:audit-b': { text: 'Brouillon B', images: [], contextRefs: [] },
      },
    });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    let archiveWrites = 0;
    invokeMock.mockImplementation(async (command, payload) => {
      if (command === 'state_set_value') {
        if (payload?.key === PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS && ++archiveWrites === 1) {
          writing.resolve(); await release.promise;
        }
        if (payload?.key === PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS && archiveWrites === 2 && failSecondWrite) {
          throw new Error('second archive write failed');
        }
        stateValues[String(payload?.key)] = structuredClone(payload?.value);
      }
      return { schemaVersion: 1, values: structuredClone(stateValues) };
    });
    const archive = async (name: string) => {
      const row = Array.from(container!.querySelectorAll('[data-index]')).find((row) => row.textContent?.includes(name));
      expect(row).toBeDefined();
      await act(async () => {
        row?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')?.click();
        await flushRender();
      });
      const command = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-conversation-actions-menu] button'))
        .find((button) => button.textContent?.trim() === 'Archive');
      expect(command).toBeDefined();
      await act(async () => { command?.click(); await flushRender(); });
    };
    await archive('Audit A'); await writing.promise;
    await archive('Audit B');
    await act(async () => { release.resolve(); await flushRender(); });
    const expectedArchivedIds = failSecondWrite ? ['audit-a'] : ['audit-a', 'audit-b'];
    expect(stateValues[PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS]).toEqual(expectedArchivedIds);
    expect(Array.from(useConversationArchiveStore.getState().archivedConversationIds)).toEqual(expectedArchivedIds);
    expect(useChatStore.getState().getComposerDraftForContext('conversation:audit-a')).toBeNull();
    if (failSecondWrite) {
      expect(useChatStore.getState().getComposerDraftForContext('conversation:audit-b')?.text).toBe('Brouillon B');
    } else {
      expect(useChatStore.getState().getComposerDraftForContext('conversation:audit-b')).toBeNull();
    }
    expect(discard.mock.calls.map(([id]) => id)).toEqual(expectedArchivedIds);
    expect(useChatStore.getState().selectedConversationId).toBe(active.id);
  });

  it('keeps old Operate conversations readable, outside the Chat list and without writing', async () => {
    const [chat] = useChatStore.getState().conversations;
    const old = { ...chat, id: 'old-task', title: 'Corriger le lecteur', scope_mode: 'Implement' as const, task_id: 'missing-task' };
    const unbound = { ...old, id: 'old-unbound', title: 'Sans tâche', task_id: null, updated_at: '2026-08-15T10:00:00.000Z' };
    const selectConversation = mock(async () => true);
    useChatStore.setState({ conversations: [chat, unbound, old], selectConversation });
    invokeMock.mockImplementation(async (command, payload) => command === 'db_list_messages' && payload?.conversationId === 'old-task' ? [
      { id: 'm1', role: 'user', content: 'La lecture repart de zéro.' },
      { id: 'm2', role: 'tool', content: 'sortie interne' },
      { id: 'm3', role: 'assistant', content: 'La position est conservée.' },
    ] : undefined);
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    expect(container!.textContent).not.toContain('Corriger le lecteur');
    expect(document.querySelector('[data-open-old-conversations]')).toBeNull();
    await act(async () => { useViewFilterStore.setState({ chat: { ...DEFAULT_CHAT_VIEW_FILTERS, showArchived: true } }); await flushRender(); });
    await act(async () => { await import('./OldConversationsDialog'); document.querySelector<HTMLButtonElement>('[data-open-old-conversations]')!.click(); await flushRender(); });
    expect([...document.querySelectorAll('[data-old-conversation]')].map(item => item.getAttribute('data-old-conversation'))).toEqual(['old-task', 'old-unbound']);
    invokeMock.mockClear();
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-old-conversation="old-task"]')!.click(); await flushRender(); });
    expect([...document.querySelectorAll('[data-old-message]')].map(item => item.textContent)).toEqual(['La lecture repart de zéro.', 'La position est conservée.']);
    expect(invokeMock.mock.calls.map(([command]) => command)).toEqual(['db_list_messages']);
    expect(selectConversation).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"] textarea')).toBeNull();
  });

  it('uses separate native buttons for keyboard activation and the actions menu', async () => {
    const selectConversation = mock(async () => true);
    useChatStore.setState({ selectConversation });
    await act(async () => {
      root?.render(<ConversationItem conversation={useChatStore.getState().conversations[0]}
        isCurrentConversation={false} isRunning={false} isPinned={false}
        isArchivedView={false}
        onActivate={() => { void selectConversation(); }}
        onPin={() => {}} onArchiveToggle={() => {}} onDeleteComplete={async () => {}} />);
      await flushRender();
    });
    const row = container?.querySelector<HTMLElement>('button[data-conversation-row="local"]');
    const menuButton = container?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]');
    expect(row).not.toBeNull();
    expect(menuButton).not.toBeNull();
    expect(row?.contains(menuButton!)).toBe(false);
    for (const key of ['Enter', ' ']) {
      const nestedEvent = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => { menuButton?.dispatchEvent(nestedEvent); });
      expect(nestedEvent.defaultPrevented).toBe(false);
      expect(selectConversation).not.toHaveBeenCalled();
    }
    for (const key of ['Enter', ' ']) {
      const rowEvent = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => { row?.dispatchEvent(rowEvent); });
      expect(rowEvent.defaultPrevented).toBe(false);
      // The test DOM does not synthesize the native keyboard click.
      await act(async () => { row?.click(); });
    }
    expect(selectConversation).toHaveBeenCalledTimes(2);
    menuButton!.getBoundingClientRect = () => ({
      top: 30, bottom: 50, left: 180, right: 200, width: 20, height: 20,
      x: 180, y: 30, toJSON: () => ({}),
    });
    await act(async () => { menuButton?.click(); });
    expect(selectConversation).toHaveBeenCalledTimes(2);
    const exportButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-conversation-actions-menu] button'))
      .find((button) => button.textContent?.trim() === 'Export JSON');
    expect(exportButton).toBeDefined();
    await act(async () => { row?.click(); });
    expect(selectConversation).toHaveBeenCalledTimes(3);
  });

  it('offers no multi-select, in the header or in the panel menu', async () => {
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    expect(document.body.querySelector('[data-tour-id="chat-new-conversation"]')?.getAttribute('aria-label')).toBe('New Chat');
    expect(document.body.querySelector('[aria-label="Multi-select"]')).toBeNull();
    await act(async () => {
      document.body.querySelector('[data-tour-id="chat-conversations-panel"]')
        ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await flushRender();
    });
    expect([...document.body.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(['New Chat', 'Archives']);
  });

  it('shows the archive toggle in the header and switches to the archived view', async () => {
    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });

    const archiveToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="chat-archive-toggle"]'
    );
    const header = archiveToggle?.closest('.h-12.border-b');

    expect(archiveToggle).not.toBeNull();
    expect(header).not.toBeNull();
    expect(archiveToggle?.getAttribute('aria-label')).toBe('Archives');
    expect(archiveToggle?.getAttribute('aria-pressed')).toBe('false');
    expect(document.body.querySelector('.border-t [data-tour-id="chat-archive-toggle"]')).toBeNull();

    await act(async () => {
      archiveToggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    expect(archiveToggle?.getAttribute('aria-pressed')).toBe('true');
    expect(document.body.textContent).toContain('No archived conversations');
  });

  it('aligns the selected conversation with a restored archived view', async () => {
    const selectConversation = mock(async (conversationId: string) => {
      useChatStore.setState({ selectedConversationId: conversationId });
      return true;
    });
    useChatStore.setState({
      conversations: [
        ...useChatStore.getState().conversations,
        {
          id: 'conversation-2',
          title: 'Conversation archivée',
          scope_mode: 'Chat',
          task_id: null,
          project_id: 'project-1',
          last_message: 'Ancien message',
          message_count: 1,
          updated_at: '2026-08-15T10:00:00.000Z',
          is_unread: false,
        },
      ],
      selectedConversationId: 'conversation-1',
      selectConversation: selectConversation as never,
    });
    await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, ['conversation-2']);
    useConversationArchiveStore.getState().replaceArchivedConversationIds(['conversation-2']);
    useViewFilterStore.setState({
      chat: { version: 1, showArchived: true },
      isHydrated: true,
    });

    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });

    expect(selectConversation).toHaveBeenCalledWith('conversation-2');
    expect(useChatStore.getState().selectedConversationId).toBe('conversation-2');
    expect(
      document.body.querySelector('[data-tour-id="chat-archive-toggle"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    await act(async () => {
      root?.render(<></>);
      useChatStore.setState({ selectedConversationId: 'conversation-1' });
      await flushRender();
    });
    selectConversation.mockClear();
    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });

    expect(selectConversation).toHaveBeenCalledWith('conversation-2');
    expect(useChatStore.getState().selectedConversationId).toBe('conversation-2');
  });

  it('keeps Archives open through asynchronous selection and restores the selected archive', async () => {
    const loading = createDeferred<void>();
    const active = useChatStore.getState().conversations[0];
    const archived = { ...active, id: 'conversation-2', title: 'Conversation archivée' };
    const selectConversation = mock(async (id: string) => {
      useChatStore.setState({ selectedConversationId: id });
      if (id === archived.id) await loading.promise;
      return useChatStore.getState().selectedConversationId === id;
    });
    useChatStore.setState({ conversations: [active, archived], selectConversation });
    await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, [archived.id]);
    useConversationArchiveStore.getState().replaceArchivedConversationIds([archived.id]);
    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-tour-id="chat-archive-toggle"]')?.click();
      await flushRender();
    });
    expect(selectConversation.mock.calls.map(([id]) => id)).toEqual([archived.id]);
    await act(async () => {
      loading.resolve();
      await flushRender();
    });
    expect(document.body.querySelector('[data-tour-id="chat-archive-toggle"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container?.textContent).toContain(archived.title);
    expect(container?.textContent).not.toContain(active.title);

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')?.click();
      await flushRender();
    });
    const restore = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Restore');
    expect(restore).toBeDefined();
    await act(async () => {
      restore?.click();
      await flushRender();
    });
    expect(useConversationArchiveStore.getState().archivedConversationIds.has(archived.id)).toBe(false);
    expect(useChatStore.getState().selectedConversationId).toBe(archived.id);
    expect(document.body.querySelector('[data-tour-id="chat-archive-toggle"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(stateValues[PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS]).toEqual([]);
  });

  it('opens actions on the right-clicked conversation without selecting it', async () => {
    const active = useChatStore.getState().conversations[0];
    const pin = mock(async () => true);
    const select = mock(async () => true);
    useChatStore.setState({ conversations: [active, { ...active, id: 'other', title: 'Other conversation' }], selectedConversationId: active.id, togglePinConversation: pin, selectConversation: select as never });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    const row = [...container!.querySelectorAll<HTMLElement>('button[data-conversation-row="local"]')].find(item => item.textContent?.includes('Other conversation'))!;
    const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 });
    await act(async () => { row.dispatchEvent(event); await flushRender(); });
    expect(event.defaultPrevented).toBe(true);
    expect(select).not.toHaveBeenCalled();
    expect(useChatStore.getState().selectedConversationId).toBe(active.id);
    const pinButton = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === 'Pin')!;
    await act(async () => { pinButton.click(); await flushRender(); });
    expect(pin).toHaveBeenCalledWith('other');
    await act(async () => { container!.querySelector('aside')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); await flushRender(); });
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('New Chat');
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('Export JSON');
  });

  it('renders conversation actions outside virtual rows and invokes Pin with a mouse click', async () => {
    const active = useChatStore.getState().conversations[0];
    const togglePinConversation = mock(async () => true);
    useChatStore.setState({
      conversations: [active, { ...active, id: 'conversation-2', title: 'Deuxième' }, { ...active, id: 'conversation-3', title: 'Troisième' }],
      togglePinConversation,
    });
    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')?.click();
      await flushRender();
    });
    const pin = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Pin');
    expect(pin).toBeDefined();
    expect(pin?.closest('[data-index]')).toBeNull();
    expect(container?.contains(pin!)).toBe(false);
    await act(async () => { pin?.click(); await flushRender(); });
    expect(togglePinConversation).toHaveBeenCalledWith(active.id);
    expect(document.body.querySelector('[data-conversation-actions-menu]')).toBeNull();
  });

  it.each([false, true])('closes the portal for Mod+, Settings and restores keyboard focus, menu focused: %s', async (focusMenu) => {
    removeTauriRuntimeMock();
    // Exercise the real Settings shell and Dialog without loading unrelated settings services.
    const general = settingsRegistry.get('general', { settingsOpen: true })!;
    settingsRegistry.setActive('general', false);
    const unregister = settingsRegistry.register({
      ...general, id: 'history-test', owner: 'test.history', order: -1, load: undefined,
      component: () => <button>Settings control</button>,
    });
    restoreSettingsContribution = () => { unregister(); settingsRegistry.setActive('general', true); };
    const Scene = () => {
      useGlobalShortcuts();
      return <><ConversationArchive /><SettingsModal /></>;
    };
    await act(async () => { root?.render(<Scene />); await flushRender(); });
    const trigger = container!.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')!;
    await act(async () => { trigger.focus(); trigger.click(); await flushRender(); });
    const menu = document.body.querySelector<HTMLElement>('[data-conversation-actions-menu]')!;
    expect(menu.parentElement).toBe(document.body);
    expect(menu.className).toContain('z-[80]');
    if (focusMenu) menu.querySelector<HTMLButtonElement>('button')!.focus();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
        key: ',', bubbles: true, cancelable: true,
        metaKey: navigator.platform.toLowerCase().includes('mac'),
        ctrlKey: !navigator.platform.toLowerCase().includes('mac'),
      }));
      await flushRender();
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(dialog).not.toBeNull();
    expect(menu.isConnected).toBe(false);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushRender();
    });
    await act(async () => { await flushRender(); });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    await act(async () => { trigger.click(); await flushRender(); });
    document.body.querySelector<HTMLButtonElement>('[data-conversation-actions-menu] button')!.focus();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushRender();
    });
    expect(document.body.querySelector('[data-conversation-actions-menu]')).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
  });

  const renderLocalizedArchive = async (lng: 'en' | 'fr') => {
    const i18n = createInstance();
    await i18n.init({ lng, resources: { en: { translation: en }, fr: { translation: fr } } });
    await act(async () => {
      root?.render(<I18nextProvider i18n={i18n}><ConversationArchive /></I18nextProvider>);
      await flushRender();
    });
  };

  const openAction = async (label: string) => {
    const trigger = container!.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => { trigger.focus(); trigger.click(); await flushRender(); });
    const action = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(button => button.textContent?.trim() === label)!;
    await act(async () => { action.focus(); action.click(); await flushRender(); });
    return trigger;
  };

  const changeInput = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };

  it('prevents duplicate renames and keeps the draft for retry after a localized error', async () => {
    const pending = createDeferred();
    const renameConversation = mock(async () => {}).mockImplementationOnce(async () => {
      await pending.promise;
      throw new Error('write failed');
    });
    useChatStore.setState({ renameConversation });
    const i18n = createInstance();
    const error = 'Impossible de renommer la conversation.';
    await i18n.init({ lng: 'fr', resources: { fr: { translation: { chat: { renameConversationFailed: error } } } } });
    await act(async () => {
      root?.render(<I18nextProvider i18n={i18n}><ConversationArchive /></I18nextProvider>);
      await flushRender();
    });
    await openAction('Rename');
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const input = dialog.querySelector('input')!;
    const confirm = Array.from(dialog.querySelectorAll('button')).find(button => button.textContent === 'Rename')!;
    await changeInput(input, 'New title');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      confirm.click();
    });
    expect(renameConversation).toHaveBeenCalledTimes(1);
    expect(confirm.disabled).toBe(true);
    expect(input.readOnly).toBe(true);

    await act(async () => { pending.resolve(); await flushRender(); });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(error);
    expect(input.value).toBe('New title');
    expect(input.readOnly).toBe(false);
    await act(async () => { confirm.click(); await flushRender(); });
    expect(renameConversation).toHaveBeenCalledTimes(2);
    expect(renameConversation).toHaveBeenLastCalledWith('conversation-1', 'New title');
    expect(dialog.isConnected).toBe(false);
  });

  it.each(['cancel', 'confirm', 'another dialog'])('restores focus after rename with %s', async (scenario) => {
    const pending = createDeferred();
    const renameConversation = mock(async () => pending.promise);
    useChatStore.setState({ renameConversation });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    const trigger = await openAction('Rename');
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    if (scenario !== 'cancel') await changeInput(input, 'New title');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: scenario === 'cancel' ? 'Escape' : 'Enter', bubbles: true }));
    });
    if (scenario === 'another dialog') {
      await act(async () => {
        root?.render(<><ConversationArchive /><Dialog title="Other" onClose={() => {}}><button>Other action</button></Dialog></>);
        await flushRender();
      });
    }
    await act(async () => { pending.resolve(); await flushRender(); });
    expect(document.querySelector('[role="dialog"] input')).toBeNull();
    if (scenario !== 'cancel') expect(renameConversation).toHaveBeenCalledWith('conversation-1', 'New title');
    if (scenario === 'another dialog') expect(document.activeElement?.textContent).toBe('Other action');
    else expect(document.activeElement === trigger).toBe(true);
  });

  it.each(['en', 'fr'] as const)('reports failed archive cleanup after the deleted row disappears (%s)', async (lng) => {
    const locale = lng === 'fr' ? fr : en;
    const pending = createDeferred();
    const warning = spyOn(notify, 'warning').mockReturnValue('warning');
    try {
      await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, ['conversation-1']);
      useConversationArchiveStore.getState().replaceArchivedConversationIds(['conversation-1']);
      useViewFilterStore.setState({ chat: { version: 1, showArchived: true } });
      useChatStore.setState({ deleteConversation: async () => { useChatStore.setState({ conversations: [] }); } });
      await renderLocalizedArchive(lng);
      invokeMock.mockImplementation(async (command, payload) => {
        if (command === 'state_set_value' && payload?.key === PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS) {
          await pending.promise;
          throw new Error('write failed');
        }
        return { schemaVersion: 1, values: structuredClone(stateValues) };
      });
      const trigger = await openAction(locale.common.delete);
      const confirm = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
        .find(button => button.textContent === locale.common.delete)!;
      await act(async () => { confirm.click(); await flushRender(); });
      expect(trigger.isConnected).toBe(false);
      expect(warning).not.toHaveBeenCalled();
      await act(async () => { pending.resolve(); await flushRender(); });
      expect(warning).toHaveBeenCalledWith(locale.chat.archiveCleanupFailed, { duration: Infinity });
    } finally {
      pending.resolve();
      warning.mockRestore();
    }
  });

  it('restores a closed menu trigger after the application background stops being inert', async () => {
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    const trigger = container!.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')!;
    await act(async () => { trigger.focus(); trigger.click(); await flushRender(); });
    document.body.querySelector<HTMLButtonElement>('[data-conversation-actions-menu] button')!.focus();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
    const control = document.createElement('button'); dialog.appendChild(control);
    await act(async () => {
      container!.setAttribute('inert', ''); document.body.appendChild(dialog); control.focus();
      await flushRender();
    });
    expect(document.body.querySelector('[data-conversation-actions-menu]')).toBeNull();
    await act(async () => { dialog.remove(); await flushRender(); });
    expect(container!.hasAttribute('inert')).toBe(true);
    expect(document.activeElement === trigger).toBe(false);
    await act(async () => { container!.removeAttribute('inert'); await flushRender(); });
    expect(document.activeElement === trigger).toBe(true);
  });

  it('closes actions for any Dialog without stealing its initial or restored focus', async () => {
    const Scene = () => {
      const [open, setOpen] = useState(false);
      return <><ConversationArchive /><button onClick={() => setOpen(true)}>Open dialog</button>
        {open && <Dialog title="Other dialog" onClose={() => setOpen(false)}><button>Dialog action</button></Dialog>}
      </>;
    };
    await act(async () => { root?.render(<Scene />); await flushRender(); });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')!.click();
      await flushRender();
    });
    const opener = Array.from(container!.querySelectorAll('button')).find((button) => button.textContent === 'Open dialog')!;
    await act(async () => { opener.focus(); opener.click(); await flushRender(); });
    expect(document.body.querySelector('[data-conversation-actions-menu]')).toBeNull();
    expect(document.activeElement?.textContent).toBe('Dialog action');
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushRender();
    });
    expect(document.activeElement === opener).toBe(true);
  });

  it('returns from Archives to the previous active conversation without a competing selection', async () => {
    const active = useChatStore.getState().conversations[0];
    const archived = { ...active, id: 'conversation-2', title: 'Archive' };
    const loading = createDeferred<void>();
    const selectConversation = mock(async (id: string) => {
      useChatStore.setState({ selectedConversationId: id });
      if (id === active.id) await loading.promise;
      return useChatStore.getState().selectedConversationId === id;
    });
    useChatStore.setState({ conversations: [active, archived], selectConversation });
    await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, [archived.id]);
    useConversationArchiveStore.getState().replaceArchivedConversationIds([archived.id]);
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    const toggle = container?.querySelector<HTMLButtonElement>('[data-tour-id="chat-archive-toggle"]');
    await act(async () => { toggle?.click(); await flushRender(); });
    expect(toggle?.getAttribute('aria-pressed')).toBe('true');
    selectConversation.mockClear();
    await act(async () => { toggle?.click(); await flushRender(); });
    expect(selectConversation.mock.calls.map(([id]) => id)).toEqual([active.id]);
    await act(async () => { loading.resolve(); await flushRender(); });
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(useChatStore.getState().selectedConversationId).toBe(active.id);
  });

  it.each([true, false])('keeps the confirmed archive state and retries only metadata when archived=%s', async (archived) => {
    const conversation = useChatStore.getState().conversations[0];
    const initialIds = archived ? [] : [conversation.id];
    const key = PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS;
    stateValues[key] = initialIds;
    useConversationArchiveStore.getState().replaceArchivedConversationIds(initialIds);
    useViewFilterStore.setState({ chat: { version: 1, showArchived: !archived } });
    const refresh = mock(async () => {}).mockRejectedValueOnce(new Error('metadata unavailable'));
    const discard = mock(() => {});
    useChatStore.setState({ refreshConversationMetadata: refresh, discardComposerDraftForConversation: discard });
    const prompt = spyOn(notify, 'actionRequired').mockReturnValue('refresh');
    try {
      await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')!.click();
        await flushRender();
      });
      const action = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-conversation-actions-menu] button'))
        .find((button) => button.textContent?.trim() === (archived ? 'Archive' : 'Restore'));
      await act(async () => { action!.click(); await flushRender(); });

      expect(useConversationArchiveStore.getState().archivedConversationIds.has(conversation.id)).toBe(archived);
      expect(useViewFilterStore.getState().chat.showArchived).toBe(false);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
      const { actions } = prompt.mock.calls[0][1];
      expect(actions.map(({ label }) => label)).toEqual([en.common.refresh]);
      await act(async () => { await actions[0].onClick(); await flushRender(); });
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(discard).toHaveBeenCalledTimes(archived ? 1 : 0);
      expect(invokeMock.mock.calls.filter(([command, payload]) =>
        command === 'state_set_value' && payload?.key === key)).toHaveLength(1);
      expect(stateValues[key]).toEqual(archived ? [conversation.id] : []);
    } finally {
      prompt.mockRestore();
    }
  });

  it('keeps a restored conversation archived when preference persistence fails', async () => {
    const active = useChatStore.getState().conversations[0];
    const archived = { ...active, id: 'conversation-2', title: 'Archive' };
    useChatStore.setState({
      conversations: [active, archived],
      selectedConversationId: archived.id,
      selectConversation: mock(async (id: string) => { useChatStore.setState({ selectedConversationId: id }); return true; }),
    });
    await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, [archived.id]);
    useConversationArchiveStore.getState().replaceArchivedConversationIds([archived.id]);
    useViewFilterStore.setState({ chat: { version: 1, showArchived: true } });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    invokeMock.mockImplementation(async (command, payload) => {
      if (command === 'state_set_value' && payload?.key === PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS) throw new Error('write failed');
      return { schemaVersion: 1, values: structuredClone(stateValues) };
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')?.click();
      await flushRender();
    });
    const restore = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.trim() === 'Restore');
    await act(async () => { restore?.click(); await flushRender(); });
    expect(useConversationArchiveStore.getState().archivedConversationIds.has(archived.id)).toBe(true);
    expect(useChatStore.getState().selectedConversationId).toBe(archived.id);
    expect(useViewFilterStore.getState().chat.showArchived).toBe(true);
    expect(stateValues[PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS]).toEqual([archived.id]);
  });

  it('preserves a newer archive selection while a restoration write is pending', async () => {
    const active = useChatStore.getState().conversations[0];
    const archived = { ...active, id: 'conversation-2', title: 'Archive A' };
    const other = { ...active, id: 'conversation-3', title: 'Archive B' };
    const writing = createDeferred<void>();
    const release = createDeferred<void>();
    useChatStore.setState({
      conversations: [active, archived, other],
      selectedConversationId: archived.id,
      selectConversation: mock(async (id: string) => { useChatStore.setState({ selectedConversationId: id }); return true; }),
    });
    await savePreference(PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS, [archived.id, other.id]);
    useConversationArchiveStore.getState().replaceArchivedConversationIds([archived.id, other.id]);
    useViewFilterStore.setState({ chat: { version: 1, showArchived: true } });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    invokeMock.mockImplementation(async (command, payload) => {
      if (command === 'state_set_value') {
        if (payload?.key === PREF_KEYS.CHAT_ARCHIVED_CONVERSATION_IDS) {
          writing.resolve();
          await release.promise;
        }
        stateValues[String(payload?.key)] = structuredClone(payload?.value);
      }
      return { schemaVersion: 1, values: structuredClone(stateValues) };
    });
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[aria-label="Conversation actions"]')?.click();
      await flushRender();
    });
    const restore = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.trim() === 'Restore');
    await act(async () => { restore?.click(); await writing.promise; await flushRender(); });
    await act(async () => { await useChatStore.getState().selectConversation(other.id); await flushRender(); });
    await act(async () => { release.resolve(); await flushRender(); });
    expect(useChatStore.getState().selectedConversationId).toBe(other.id);
    expect(useViewFilterStore.getState().chat.showArchived).toBe(true);
    expect(Array.from(useConversationArchiveStore.getState().archivedConversationIds)).toEqual([other.id]);
  });

  it('keeps the reading position when a batch pushes the visible chat beyond overscan', async () => {
    const sample = useChatStore.getState().conversations[0];
    const rows = Array.from({ length: 60 }, (_, i) => ({
      ...sample, id: 'chat-' + i, title: 'Topic ' + i,
      updated_at: new Date(Date.UTC(2026, 0, 1, 0, 60 - i)).toISOString(),
    }));
    useChatStore.setState({ conversations: rows.slice(20) });
    await act(async () => { root?.render(<ConversationArchive />); await flushRender(); });
    const list = container!.querySelector<HTMLElement>('aside .overflow-y-auto')!;
    const step = container!.querySelector<HTMLElement>('[data-index]')!.offsetHeight + 8;
    const move = async (top: number) => act(async () => {
      list.scrollTop = top;
      list.dispatchEvent(new Event('scroll'));
      await flushRender();
    });
    const position = (title: string) => {
      const row = [...list.querySelectorAll<HTMLElement>('[data-index]')].find(el => el.querySelector('[data-conversation-title]')?.textContent === title)!;
      return Number(row.style.transform.match(/translateY\((.+)px\)/)?.[1]) - list.scrollTop;
    };
    await move(5 * step + 14);
    expect(position('Topic 25')).toBe(-14);
    await act(async () => { useChatStore.setState({ conversations: rows }); await flushRender(); });
    // The test DOM does not emit scroll events for scrollTop assignments.
    await move(list.scrollTop);
    expect(position('Topic 25')).toBe(-14);
    await move(0);
    await act(async () => { useChatStore.setState({ conversations: rows.slice(20) }); await flushRender(); });
    expect(list.scrollTop).toBe(0);
  });

  it('keeps the measured spacing when remote chats arrive on both sides of a local row', async () => {
    const fixture = createConnectConsumerFixture();
    fixture.read(async (id, dispatch) => {
      const result = fixture.terminal(id, dispatch);
      if (result.operation === 'conversations.catalog') {
        result.result.items.length = 1;
        result.result.items[0].updated_at = id === 'instance:alpha' ? '2026-08-17T10:00:00Z' : '2026-08-15T10:00:00Z';
        Object.assign(result.result.page, { total: 1, next_cursor: null });
      }
      return result;
    });
    const render = (connected: boolean) => act(async () => {
      root?.render(<RemoteWorkspaceProvider ports={connected ? fixture.ports : null}>
        <ConversationArchive />
      </RemoteWorkspaceProvider>);
      await flushRender();
    });
    await render(false);
    await render(true);
    const rows = [...container!.querySelectorAll<HTMLElement>('[data-index]')];
    expect(rows).toHaveLength(3);
    expect(rows[1].textContent).toContain('Conversation active');
    const step = rows[0].offsetHeight + 8;
    expect(rows[2].style.transform).toBe(`translateY(${2 * step}px)`);
  });

  it('keeps pins, activity and date order across sources when filtering without the message index', async () => {
    removeTauriRuntimeMock();
    const fixture = createConnectConsumerFixture();
    fixture.read(async (id, dispatch) => {
      const result = fixture.terminal(id, dispatch);
      if (result.operation === 'conversations.catalog') {
        result.result.items.length = 1;
        const alpha = id === 'instance:alpha';
        Object.assign(result.result.items[0], {
          pinned: alpha, description: 'Révision du projet',
          updated_at: alpha ? '2026-08-14T10:00:00Z' : '2026-08-17T10:00:00Z',
          attention: alpha ? 'generating' : 'tool_approval',
        });
        Object.assign(result.result.page, { total: 1, next_cursor: null });
      }
      return result;
    });
    const local = { ...useChatStore.getState().conversations[0], title: 'Révision locale' };
    useChatStore.setState({ conversations: [local] });
    await act(async () => {
      root?.render(<RemoteWorkspaceProvider ports={fixture.ports}><ConversationArchive /></RemoteWorkspaceProvider>);
      await flushRender();
    });
    const titles = () => [...container!.querySelectorAll('[data-conversation-title]')].map(item => item.textContent);
    expect(titles()).toEqual(['Alpha Chat 1', 'Beta Chat 1', local.title]);
    await act(async () => { container!.querySelector<HTMLButtonElement>('[data-tour-id="chat-search-toggle"]')!.click(); });
    const input = container!.querySelector<HTMLInputElement>('[data-tour-id="chat-conversation-search"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'revision');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await flushRender();
    });
    expect(titles()).toEqual(['Alpha Chat 1', 'Beta Chat 1', local.title]);
    expect(container!.querySelectorAll('mark')).toHaveLength(3);
    expect(container!.querySelectorAll('[data-task-status-indicator-state="running"]')).toHaveLength(1);
    expect(container!.querySelectorAll('[data-task-status-indicator-state="blocked"]')).toHaveLength(1);
    expect(container!.querySelectorAll('[aria-label="Conversation actions"]')).toHaveLength(1);
  });

  it('mixes local and remote chats, searches by host and never selects a remote ID locally', async () => {
    const fixture = createConnectConsumerFixture();
    // Keep both machines in the virtual viewport regardless of response order.
    fixture.read(async (id, dispatch) => {
      const result = fixture.terminal(id, dispatch);
      if (result.operation === 'conversations.catalog') {
        result.result.items.length = 1;
        Object.assign(result.result.page, { total: 1, next_cursor: null });
      }
      return result;
    });
    const local = { ...useChatStore.getState().conversations[0], id: 'conversation:same', updated_at: new Date(Date.now() + 60000).toISOString() };
    const selectConversation = mock(async (_id: string) => true);
    useChatStore.setState({ conversations: [local], selectedConversationId: local.id, selectConversation });
    await act(async () => {
      root?.render(<RemoteWorkspaceProvider ports={fixture.ports}>
        <ConversationArchive />
        <WorkspaceCenter>Local composer</WorkspaceCenter>
      </RemoteWorkspaceProvider>);
      await flushRender();
    });
    const button = (label: string) => Array.from(container!.querySelectorAll<HTMLButtonElement>('button'))
      .find(b => b.textContent?.includes(label))!;
    expect(container?.textContent).toContain('Conversation active');
    const current = () => container!.querySelectorAll('aside [data-conversation-row][aria-current=true]');
    expect(current()).toHaveLength(1);
    expect(current()[0]).toBe(button('Conversation active'));
    await act(async () => {
      button('Alpha Chat 1').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await flushRender();
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => { button('Alpha Chat 1').click(); await flushRender(); });
    expect(current()).toHaveLength(1);
    expect(current()[0]).toBe(button('Alpha Chat 1'));
    expect(container?.textContent).toContain('instance:alpha message');
    expect(container?.textContent).not.toContain('Local composer');
    expect(selectConversation).not.toHaveBeenCalled();
    expect(useChatStore.getState().conversations).toEqual([local]);
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-tour-id="chat-search-toggle"]')!.click();
      await flushRender();
    });
    const input = container!.querySelector<HTMLInputElement>('[data-tour-id="chat-conversation-search"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'beta pc');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await flushRender();
    });
    const results = container!.querySelector('[data-tour-id="chat-message-search-results"]')!;
    expect(results.textContent).toContain('Beta Chat 1');
    expect(results.querySelector('mark')?.textContent).toBe('Beta');
    expect(results.querySelectorAll('[data-conversation-row]')).toHaveLength(1);
    expect(results.querySelector('[aria-label="Conversation actions"]')).toBeNull();
    expect(results.textContent).not.toContain('Alpha Chat 1');
    await act(async () => { button('Beta Chat 1').click(); await flushRender(); });
    expect(container?.textContent).toContain('instance:beta message');
    expect(selectConversation).not.toHaveBeenCalled();
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-tour-id="chat-search-toggle"]')!.click();
      await flushRender();
    });
    await act(async () => {
      container!.querySelector<HTMLElement>('button[data-conversation-row="local"]')!.click();
      await flushRender();
    });
    expect(container?.textContent).toContain('Local composer');
    expect(selectConversation).toHaveBeenCalledWith(local.id);
  });

  it('opens and closes search inside the existing compact header', async () => {
    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });

    expect(document.body.querySelector('[data-tour-id="chat-conversation-search"]')).toBeNull();
    const searchToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="chat-search-toggle"]'
    );
    const header = searchToggle?.closest('.h-12');
    expect(searchToggle?.className).toContain('h-7 w-7');

    await act(async () => {
      searchToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });

    const searchInput = document.body.querySelector<HTMLInputElement>(
      '[data-tour-id="chat-conversation-search"] input'
    );
    const openSearchToggle = document.body.querySelector<HTMLButtonElement>(
      '[data-tour-id="chat-search-toggle"]'
    );
    const searchBar = document.body.querySelector<HTMLElement>(
      '[data-tour-id="chat-conversation-search"]'
    );
    expect(searchInput?.closest('.h-12')).toBe(header ?? null);
    expect(document.activeElement).toBe(searchInput ?? null);
    expect(header?.className).toContain('gap-2');
    expect(openSearchToggle?.className).toContain('h-8 w-8');
    expect(searchBar?.className).toContain('focus-within:border-border');
    expect(searchBar?.className).toContain('focus-within:ring-0');

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-tour-id="chat-search-toggle"]')
        ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await flushRender();
    });
    expect(document.body.querySelector('[data-tour-id="chat-conversation-search"]')).toBeNull();
    expect(header?.className).toContain('h-12');
  });

  it('selects the first archived conversation and restores the previous active selection', () => {
    const conversations = [{ id: 'conversation-1' }, { id: 'conversation-2' }];
    const archivedIds = new Set(['conversation-2']);
    expect(resolveArchiveViewSelection({
      enteringArchive: true,
      conversations,
      archivedIds,
      previousActiveConversationId: 'conversation-1',
    })).toBe('conversation-2');
    expect(resolveArchiveViewSelection({
      enteringArchive: false,
      conversations,
      archivedIds,
      previousActiveConversationId: 'conversation-1',
    })).toBe('conversation-1');
  });

  it('does not validate an archive view switch when conversation selection fails', async () => {
    let cleared = false;
    const selected = await applyArchiveViewSelection(
      'conversation-2',
      async () => false,
      () => {
        cleared = true;
      }
    );

    expect(selected).toBe(false);
    expect(cleared).toBe(false);
  });

  it('selects a conversation search result with the existing list action', async () => {
    const selectConversation = mock(async () => true);
    const selected = await applyArchiveViewSelection(
      'conversation-1',
      selectConversation,
      () => undefined,
    );

    expect(selected).toBe(true);
    expect(selectConversation).toHaveBeenCalledWith('conversation-1');
  });

  const openSearch = async () => {
    await act(async () => { container!.querySelector<HTMLButtonElement>('[data-tour-id="chat-search-toggle"]')!.click(); });
    return container!.querySelector<HTMLInputElement>('[data-tour-id="chat-conversation-search"] input')!;
  };

  const waitForSearch = async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); await flushRender(); });
  };

  it('waits for the empty response and cancels pending searches below two characters', async () => {
    await renderLocalizedArchive('en');
    const input = await openSearch();
    invokeMock.mockImplementation(async () => ({ results: [], nextOffset: null }));
    await changeInput(input, 'zz');
    expect(container!.textContent).toContain(en.common.loading);
    expect(container!.textContent).not.toContain(en.chat.noMessageResults);
    await waitForSearch();
    expect(container!.textContent).toContain(en.chat.noMessageResults);
    await changeInput(input, 'zzz');
    expect(container!.textContent).toContain(en.common.loading);
    await changeInput(input, 'z');
    await waitForSearch();
    expect(container!.querySelector('[data-tour-id="chat-message-search-results"]')).toBeNull();
    expect(invokeMock.mock.calls.filter(([command]) => command === 'db_search_messages')).toHaveLength(1);
  });

  it.each(['en', 'fr'] as const)('keeps matches and retries the same offset with localized counts (%s)', async (lng) => {
    const locale = lng === 'fr' ? fr : en;
    await renderLocalizedArchive(lng);
    const input = await openSearch();
    const offsets: unknown[] = [];
    invokeMock.mockImplementation(async (command, payload) => {
      if (command !== 'db_search_messages') return;
      offsets.push(payload?.offset);
      if (offsets.length === 2) throw new Error('offline');
      return {
        results: [{
          conversationId: 'conversation-1', conversationTitle: 'Conversation active',
          messageId: offsets.length === 1 ? 'first' : 'second', snippet: 'needle',
          role: 'user', createdAt: '2026-08-16T10:00:00.000Z',
        }],
        nextOffset: offsets.length === 1 ? 25 : null,
      };
    });
    await changeInput(input, 'needle');
    expect(container!.textContent).toContain(locale.common.loading);
    expect(container!.textContent).not.toContain(locale.chat.noMessageResults);
    await waitForSearch();
    const countLabel = () => container!.querySelector('[data-search-conversation] span[aria-label]')?.getAttribute('aria-label');
    expect(countLabel()).toBe(lng === 'fr' ? '1 message correspondant' : '1 matching message');
    const loadMore = async () => {
      const button = Array.from(container!.querySelectorAll('button')).find(b => b.textContent === locale.chat.loadMoreMessageResults)!;
      await act(async () => { button.click(); await flushRender(); });
    };
    await loadMore();
    expect(container!.textContent).toContain(locale.chat.messageSearchFailed);
    expect(container!.querySelector('[data-message-search-result="first"]')).not.toBeNull();
    await loadMore();
    expect(offsets).toEqual([0, 25, 25]);
    expect(container!.textContent).not.toContain(locale.chat.messageSearchFailed);
    expect(Array.from(container!.querySelectorAll('[data-message-search-result]'), el => el.getAttribute('data-message-search-result')))
      .toEqual(['first', 'second']);
    expect(countLabel()).toBe(lng === 'fr' ? '2 messages correspondants' : '2 matching messages');
  });

  it.each(['loading', 'first frame', 'second frame'])('drops stale message focus when search is cleared during %s', async (stage) => {
    const selection = createDeferred<boolean>();
    const selectConversation = mock(() => selection.promise);
    useChatStore.setState({ selectConversation });
    await renderLocalizedArchive('en');
    const input = await openSearch();
    invokeMock.mockImplementation(async () => ({
      results: [{
        conversationId: 'conversation-1', conversationTitle: 'Conversation active',
        messageId: 'match', snippet: 'needle', role: 'user', createdAt: '2026-08-16T10:00:00.000Z',
      }],
      nextOffset: null,
    }));
    await changeInput(input, 'needle');
    await waitForSearch();
    const focus = mock(() => {});
    window.addEventListener('macro:focus-message', focus);
    const frames: FrameRequestCallback[] = [];
    const raf = spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    try {
      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-message-search-result="match"]')!.click();
      });
      expect(selectConversation).toHaveBeenCalledWith('conversation-1');
      if (stage !== 'loading') {
        await act(async () => { selection.resolve(true); });
        if (stage === 'second frame') frames.shift()!(0);
        expect(frames).toHaveLength(1);
      }
      await changeInput(input, '');
      if (stage === 'loading') await act(async () => { selection.resolve(true); });
      else frames.shift()!(0);
      expect(frames).toHaveLength(0);
      expect(focus).not.toHaveBeenCalled();
    } finally {
      raf.mockRestore();
      window.removeEventListener('macro:focus-message', focus);
    }
  });

  it('opens an indexed message result and focuses the message after loading its conversation', async () => {
    invokeMock = mock(async (
      command?: string,
      payload?: Record<string, unknown>,
    ): Promise<unknown> => {
      if (command === 'db_conversation_import_archives') return;
      if (command === 'db_conversation_metadata') return (stateValues.chatArchivedConversationIds as string[] ?? []).map(id => ({ conversation_id: id, archived: true }));
      if (command === 'state_get_snapshot') {
        return { schemaVersion: 1, values: structuredClone(stateValues) };
      }
      if (command === 'state_set_value') {
        stateValues[String(payload?.key)] = structuredClone(payload?.value);
        return {
          schemaVersion: 1,
          values: structuredClone(stateValues),
        };
      }
      if (command === 'db_search_messages') {
        return {
          results: [{
            messageId: 'message-not-loaded',
            conversationId: 'conversation-1',
            conversationTitle: 'Conversation active',
            conversationDescription: null,
            role: 'user',
            snippet: 'Indexed needle in the transcript',
            createdAt: '2026-08-16T10:00:00.000Z',
          }, {
            messageId: 'assistant-match',
            conversationId: 'conversation-1',
            conversationTitle: 'Conversation active',
            conversationDescription: null,
            role: 'assistant',
            snippet: 'The NEEDLE answer',
            createdAt: '2026-08-16T10:01:00.000Z',
          }],
          nextOffset: null,
        };
      }
      return undefined;
    });
    installTauriRuntimeMock(invokeMock as never);
    const selectConversation = mock(async () => true);
    useChatStore.setState({ selectConversation: selectConversation as never });
    const focusedMessages: string[] = [];
    const focusListener = (event: Event) => {
      focusedMessages.push((event as CustomEvent<{ messageId: string }>).detail.messageId);
    };
    window.addEventListener('macro:focus-message', focusListener);

    await act(async () => {
      root?.render(<ConversationArchive />);
      await flushRender();
    });
    const input = await openSearch();
    await changeInput(input, 'needle');
    await waitForSearch();

    const result = document.body.querySelector<HTMLButtonElement>(
      '[data-message-search-result="message-not-loaded"]',
    );
    expect(invokeMock.mock.calls.some((call) => call[0] === 'db_search_messages')).toBe(true);
    expect(invokeMock.mock.calls.find((call) => call[0] === 'db_search_messages')?.[1]).toMatchObject({
      conversationIds: ['conversation-1'],
      query: 'needle',
      limit: 25,
      offset: 0,
    });
    expect(result?.textContent).toContain('Indexed needle');
    const groups = document.body.querySelectorAll('[data-search-conversation]');
    expect(groups.length).toBe(1);
    expect(groups[0]?.querySelectorAll('[data-message-search-result]').length).toBe(2);
    expect(groups[0]?.textContent?.match(/Conversation active/g)?.length).toBe(1);
    expect(result?.querySelector('mark')?.textContent).toBe('needle');
    expect(document.body.querySelector('[data-message-search-result="assistant-match"] mark')?.textContent).toBe('NEEDLE');
    await act(async () => {
      result?.click();
      await flushRender();
    });
    expect(selectConversation).toHaveBeenCalledWith('conversation-1');
    expect(focusedMessages).toEqual(['message-not-loaded']);
    expect(result?.getAttribute('aria-current')).toBe('true');
    const searchCalls = () => invokeMock.mock.calls.filter(([command]) => command === 'db_search_messages').length;
    const callsBeforeRename = searchCalls();
    await act(async () => {
      useChatStore.setState(state => ({
        conversations: state.conversations.map(conversation =>
          ({ ...conversation, title: `${conversation.title} renamed` })),
      }));
      await new Promise(resolve => setTimeout(resolve, 220));
    });
    expect(searchCalls()).toBe(callsBeforeRename);
    expect(result?.isConnected).toBe(true);
    expect(result?.getAttribute('aria-current')).toBe('true');
    expect(groups[0]?.textContent).toContain('Conversation active renamed');
    window.removeEventListener('macro:focus-message', focusListener);
  });

  it('skips conversation row renders during ten composer draft updates', async () => {
    const onRender = mock(() => {});
    const conversation = useChatStore.getState().conversations[0];
    await act(async () => {
      root?.render(
        <Profiler id="conversation-row" onRender={onRender}>
          <ConversationItem
            conversation={conversation}
            isCurrentConversation={false}
            isRunning={false}
            isPinned={false}
            isArchivedView={false}
            onActivate={() => {}}
            onPin={() => {}}
            onArchiveToggle={() => {}}
            onDeleteComplete={async () => {}}
          />
        </Profiler>,
      );
    });
    expect(onRender).toHaveBeenCalled();
    onRender.mockClear();

    for (let i = 1; i <= 10; i++) {
      await act(async () => {
        useChatStore.setState({
          composerDraftsByContextKey: {
            [`conversation:${conversation.id}`]: { text: 'a'.repeat(i), images: [], contextRefs: [] },
          },
        });
      });
    }
    expect(onRender).toHaveBeenCalledTimes(0);
  });
});
