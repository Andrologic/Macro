import i18n from 'i18next';
import { useViewFilterStore } from '../stores/useViewFilterStore';
import { isOperateWorkspace, operateSelectionSnapshot, setOperateGraphOpen } from '../services/operateWorkspace';
import { ContributionRegistry, type Contribution } from '../domains/shell/contributionRegistry';
import { shortcutDefinitions, shortcutDefinitionsById, type ShortcutDefinition, type ShortcutId } from './catalog';
import type { PromptHistoryNavigationMode } from '../stores/useShortcutsStore';
import type { AppMode, ConversationExecutionPhase } from '../types';
import { isStoppableChatPhase } from '../domains/chat/runtimeState';

export const CHAT_INPUT_SELECTOR = '[data-shortcut-chat-input="true"]';

export interface ShortcutAvailabilityContext {
  remote?: boolean;
  editable: boolean;
  isChatInputFocused: boolean;
  isStreaming: boolean;
  isStoppable?: boolean;
  mode: AppMode;
  promptHistoryNavigationMode: PromptHistoryNavigationMode;
  settingsOpen: boolean;
}

export interface ShortcutAppState {
  settingsOpen: boolean;
  mode: AppMode;
  isLeftPanelOpen: boolean;
  isRightPanelOpen: boolean;
  openSettings: () => void;
  closeSettings: () => void;
  setMode: (mode: AppMode) => void;
  setLeftPanelOpen: (open: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
}

export interface ShortcutChatState {
  selectedConversationId: string | null;
  createConversation: (
    title: string,
    taskId: string | null,
    projectId: string | null
  ) => Promise<unknown>;
  stopStreaming: () => void;
  getConversationRuntime: (conversationId: string) => { phase: ConversationExecutionPhase };
}

export const selectedChatPhase = (state: Pick<ShortcutChatState, 'selectedConversationId' | 'getConversationRuntime'>) =>
  state.selectedConversationId ? state.getConversationRuntime(state.selectedConversationId).phase : 'idle';

export const chatShortcutAvailability = (phase: ConversationExecutionPhase) => ({
  isStreaming: phase === 'streaming',
  isStoppable: isStoppableChatPhase(phase),
});

export interface ShortcutProviderState {
  cycleProvider: () => void;
  cycleModel: () => void;
}

export interface ShortcutHandlerContext {
  remote?: { newConversation?: () => void; stop?: () => void } | null;
  appState: ShortcutAppState;
  chatState: ShortcutChatState;
  providerState: ShortcutProviderState;
  document: Document;
  window: Window;
  availability?: ShortcutAvailabilityContext;
  onToggleLeftPanel?: () => void;
  onToggleRightPanel?: () => void;
}

export type ShortcutUnavailableReason =
  | 'unavailableContribution'
  | 'disabledInEditable'
  | 'settingsClosed'
  | 'settingsOpen'
  | 'wrongMode'
  | 'notStreaming'
  | 'promptHistoryContextualMode'
  | 'composerNotFocused';

export type ShortcutAvailabilityReason = 'available' | ShortcutUnavailableReason;

export interface ShortcutAvailabilityResult {
  available: boolean;
  reason: ShortcutAvailabilityReason;
}

export type ShortcutContextHint =
  | 'settingsOpen'
  | 'chatMode'
  | 'outsideSettings'
  | 'streaming'
  | 'composerShortcutMode';

export interface ShortcutActivationConstraints {
  editable?: boolean;
  isChatInputFocused?: boolean;
  isStreaming?: boolean;
  isStoppable?: boolean;
  mode?: AppMode;
  promptHistoryNavigationMode?: PromptHistoryNavigationMode;
  settingsOpen?: boolean;
}

type ShortcutHandler = (context: ShortcutHandlerContext) => boolean;

export interface ShortcutRuntimeDefinition extends Pick<Contribution<ShortcutAvailabilityContext>, 'available'> {
  definition: ShortcutDefinition;
  constraints: ShortcutActivationConstraints;
  contextHints: ShortcutContextHint[];
  handler: ShortcutHandler;
}

const unavailableResult = (reason: ShortcutUnavailableReason): ShortcutAvailabilityResult => ({
  available: false,
  reason,
});

const availableResult: ShortcutAvailabilityResult = {
  available: true,
  reason: 'available',
};

const createRuntimeDefinition = (
  id: ShortcutId,
  runtime: Omit<ShortcutRuntimeDefinition, 'definition'>
): ShortcutRuntimeDefinition => ({
  definition: shortcutDefinitionsById[id],
  ...runtime,
});

const localOnly = (context: ShortcutAvailabilityContext) => !context.remote;

const builtinShortcutRuntimeDefinitions: Record<ShortcutId, ShortcutRuntimeDefinition> = {
  'app.openSettings': createRuntimeDefinition('app.openSettings', {
    constraints: { settingsOpen: false },
    contextHints: ['outsideSettings'],
    handler: ({ appState }) => {
      appState.openSettings();
      return true;
    },
  }),
  'app.closeSettings': createRuntimeDefinition('app.closeSettings', {
    constraints: { settingsOpen: true },
    contextHints: ['settingsOpen'],
    handler: ({ appState }) => {
      if (!appState.settingsOpen) return false;
      appState.closeSettings();
      return true;
    },
  }),
  'chat.newConversation': createRuntimeDefinition('chat.newConversation', {
    constraints: { mode: 'Chat' },
    contextHints: ['chatMode'],
    handler: ({ chatState, remote }) => {
      if (remote) {
        if (!remote.newConversation) return false;
        remote.newConversation();
        return true;
      }
      const filters = useViewFilterStore.getState();
      if (filters.chat.showArchived) filters.setChatShowArchived(false);
      void chatState.createConversation(i18n.t('chat.newConversation', 'New Conversation'), null, null);
      return true;
    },
  }),
  'app.switchMode.architect': createRuntimeDefinition('app.switchMode.architect', {
    constraints: { settingsOpen: false },
    contextHints: ['outsideSettings'],
    handler: ({ appState }) => {
      appState.setMode('Architect');
      return true;
    },
  }),
  'app.switchMode.implement': createRuntimeDefinition('app.switchMode.implement', {
    constraints: { settingsOpen: false },
    contextHints: ['outsideSettings'],
    handler: ({ appState }) => {
      appState.setMode('Implement');
      return true;
    },
  }),
  'app.switchMode.chat': createRuntimeDefinition('app.switchMode.chat', {
    constraints: { settingsOpen: false },
    contextHints: ['outsideSettings'],
    handler: ({ appState }) => {
      appState.setMode('Chat');
      return true;
    },
  }),
  'app.toggleLeftPanel': createRuntimeDefinition('app.toggleLeftPanel', {
    constraints: {},
    contextHints: [],
    handler: ({ appState, onToggleLeftPanel }) => {
      if (onToggleLeftPanel) onToggleLeftPanel();
      else appState.setLeftPanelOpen(!appState.isLeftPanelOpen);
      return true;
    },
  }),
  'app.toggleRightPanel': createRuntimeDefinition('app.toggleRightPanel', {
    available: localOnly,
    constraints: {},
    contextHints: [],
    handler: ({ appState, onToggleRightPanel }) => {
      if (isOperateWorkspace(appState.mode)) {
        const selection = operateSelectionSnapshot();
        if (!selection.target) return false;
        setOperateGraphOpen(!selection.graphOpen);
      } else if (onToggleRightPanel) {
        onToggleRightPanel();
      } else {
        appState.setRightPanelOpen(!appState.isRightPanelOpen);
      }
      return true;
    },
  }),
  'ai.cycleProvider': createRuntimeDefinition('ai.cycleProvider', {
    available: localOnly,
    constraints: {},
    contextHints: [],
    handler: ({ providerState }) => {
      providerState.cycleProvider();
      return true;
    },
  }),
  'ai.cycleModel': createRuntimeDefinition('ai.cycleModel', {
    available: localOnly,
    constraints: {},
    contextHints: [],
    handler: ({ providerState }) => {
      providerState.cycleModel();
      return true;
    },
  }),
  'chat.stopStreaming': createRuntimeDefinition('chat.stopStreaming', {
    constraints: { isStoppable: true },
    contextHints: ['streaming'],
    handler: ({ chatState, remote }) => {
      if (remote) {
        if (!remote.stop) return false;
        remote.stop();
        return true;
      }
      if (!chatState.selectedConversationId) return false;
      if (!isStoppableChatPhase(chatState.getConversationRuntime(chatState.selectedConversationId).phase)) {
        return false;
      }
      chatState.stopStreaming();
      return true;
    },
  }),
  'chat.focusInput': createRuntimeDefinition('chat.focusInput', {
    constraints: {},
    contextHints: [],
    handler: ({ document }) => {
      const element = document.querySelector<HTMLElement>(CHAT_INPUT_SELECTOR);
      if (!element) return false;
      element.focus();
      return true;
    },
  }),
  'chat.secondarySend': createRuntimeDefinition('chat.secondarySend', {
    available: localOnly,
    constraints: { isChatInputFocused: true, isStreaming: true },
    contextHints: ['streaming'],
    handler: ({ window }) => {
      window.dispatchEvent(new CustomEvent('macro:composer-secondary-send'));
      return true;
    },
  }),
  'chat.historyPrevious': createRuntimeDefinition('chat.historyPrevious', {
    available: localOnly,
    constraints: { isChatInputFocused: true, promptHistoryNavigationMode: 'shortcut_only' },
    contextHints: ['composerShortcutMode'],
    handler: ({ window }) => {
      window.dispatchEvent(
        new CustomEvent('macro:prompt-history', { detail: { direction: 'up' } })
      );
      return true;
    },
  }),
  'chat.historyNext': createRuntimeDefinition('chat.historyNext', {
    available: localOnly,
    constraints: { isChatInputFocused: true, promptHistoryNavigationMode: 'shortcut_only' },
    contextHints: ['composerShortcutMode'],
    handler: ({ window }) => {
      window.dispatchEvent(
        new CustomEvent('macro:prompt-history', { detail: { direction: 'down' } })
      );
      return true;
    },
  }),
};

export interface CommandContribution extends Contribution<ShortcutAvailabilityContext>, Omit<ShortcutRuntimeDefinition, 'definition'> {
  readonly definition: Omit<ShortcutDefinition, 'id'>;
}

export const commandRegistry = new ContributionRegistry<CommandContribution, ShortcutAvailabilityContext>();
for (const [order, definition] of shortcutDefinitions.entries()) {
  const { id, ...metadata } = definition;
  commandRegistry.register({
    id,
    owner: 'shell.shortcuts',
    order,
    ...builtinShortcutRuntimeDefinitions[id],
    definition: metadata,
  });
}

// Legacy metadata exports remain compatible; execution always consults the registry.
export const shortcutRuntimeDefinitions: Record<ShortcutId, ShortcutRuntimeDefinition> = Object.fromEntries(
  Object.entries(builtinShortcutRuntimeDefinitions).map(([id, runtime]) => [id, {
    ...runtime,
    handler: (context: ShortcutHandlerContext) => executeShortcut(id, context),
  }])
) as Record<ShortcutId, ShortcutRuntimeDefinition>;

export const shortcutHandlers: Record<ShortcutId, ShortcutHandler> = Object.fromEntries(
  Object.entries(shortcutRuntimeDefinitions).map(([id, runtime]) => [id, runtime.handler])
) as Record<ShortcutId, ShortcutHandler>;

const getEffectiveShortcutConstraints = (
  runtime: Pick<CommandContribution, 'definition' | 'constraints'>,
  options: { includeImpliedEditable?: boolean; isChatInputFocused?: boolean } = {}
): ShortcutActivationConstraints => {
  const constraints = { ...runtime.constraints };
  const { allowInEditable } = runtime.definition;
  if (!allowInEditable || (allowInEditable === 'chatInput' && options.isChatInputFocused === false)) {
    constraints.editable = false;
  } else if (options.includeImpliedEditable && constraints.isChatInputFocused === true) {
    constraints.editable = true;
  }
  return constraints;
};

const getConstraintMismatchReason = (
  key: keyof ShortcutActivationConstraints,
  expected: ShortcutActivationConstraints[keyof ShortcutActivationConstraints],
  actual: ShortcutActivationConstraints[keyof ShortcutActivationConstraints]
): ShortcutUnavailableReason | null => {
  if (expected === undefined || expected === actual) return null;

  switch (key) {
    case 'editable':
      return 'disabledInEditable';
    case 'settingsOpen':
      return expected ? 'settingsClosed' : 'settingsOpen';
    case 'mode':
      return 'wrongMode';
    case 'isStreaming':
    case 'isStoppable':
      return 'notStreaming';
    case 'promptHistoryNavigationMode':
      return 'promptHistoryContextualMode';
    case 'isChatInputFocused':
      return 'composerNotFocused';
    default:
      return null;
  }
};

const availabilityConstraintOrder: Array<keyof ShortcutActivationConstraints> = [
  'editable',
  'settingsOpen',
  'mode',
  'isStreaming',
  'isStoppable',
  'promptHistoryNavigationMode',
  'isChatInputFocused',
];

export const getShortcutAvailability = (
  shortcutId: ShortcutId,
  context: ShortcutAvailabilityContext
): ShortcutAvailabilityResult => {
  const runtime = commandRegistry.get(shortcutId, context);
  if (!runtime) return unavailableResult('unavailableContribution');
  const constraints = getEffectiveShortcutConstraints(runtime, { isChatInputFocused: context.isChatInputFocused });

  for (const key of availabilityConstraintOrder) {
    const actual = key === 'isStoppable' ? context.isStoppable ?? context.isStreaming : context[key];
    const reason = getConstraintMismatchReason(key, constraints[key], actual);
    if (reason) return unavailableResult(reason);
  }

  return availableResult;
};

export const isShortcutAvailable = (
  definition: ShortcutDefinition,
  context: ShortcutAvailabilityContext
): boolean => getShortcutAvailability(definition.id, context).available;

export const shortcutsCanConflict = (leftId: ShortcutId, rightId: ShortcutId): boolean => {
  const left = commandRegistry.all().find((entry) => entry.id === leftId);
  const right = commandRegistry.all().find((entry) => entry.id === rightId);
  if (!left || !right) return false;
  const leftConstraints = getEffectiveShortcutConstraints(left, {
    includeImpliedEditable: true,
  });
  const rightConstraints = getEffectiveShortcutConstraints(right, {
    includeImpliedEditable: true,
  });

  for (const key of availabilityConstraintOrder) {
    const left = leftConstraints[key];
    const right = rightConstraints[key];
    if (left !== undefined && right !== undefined && left !== right) {
      return false;
    }
  }

  return true;
};

export const executeShortcut = (
  shortcutId: ShortcutId,
  context: ShortcutHandlerContext
): boolean => {
  const focused = context.document.activeElement;
  const availability: ShortcutAvailabilityContext = context.availability ? { ...context.availability, remote: Boolean(context.remote) } : {
    remote: Boolean(context.remote),
    editable: focused instanceof HTMLElement && (focused.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName)),
    isChatInputFocused: focused instanceof HTMLElement && focused.matches(CHAT_INPUT_SELECTOR),
    ...chatShortcutAvailability(context.remote ? (context.remote.stop ? 'streaming' : 'idle') : selectedChatPhase(context.chatState)),
    mode: context.appState.mode,
    settingsOpen: context.appState.settingsOpen,
    promptHistoryNavigationMode: 'contextual_arrows',
  };
  if (!getShortcutAvailability(shortcutId, availability).available) return false;
  return commandRegistry.get(shortcutId, availability)?.handler(context) ?? false;
};
