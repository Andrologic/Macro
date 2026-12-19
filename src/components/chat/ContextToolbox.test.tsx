import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import React from 'react';
import fr from '../../i18n/locales/fr.json';
import { createInstance } from 'i18next';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const frenchI18n = createInstance();
await frenchI18n.init({ lng: 'fr', resources: { fr: { translation: fr } }, interpolation: { escapeValue: false } });
let frenchToolDescriptions = false;

type MockCitation = {
  id: string;
  type: 'web' | 'file' | 'document' | 'source_passage';
  scope: 'context' | 'source';
  source: string;
  title: string;
  snippet?: string;
  content?: string;
  messageId: string;
  conversationId: string;
  timestamp: string;
  url?: string;
  favicon?: string;
  path?: string;
  sizeBytes?: number;
  kind?: 'interesting' | 'used';
  reason?: string;
};

const chatTools = [
  {
    id: 'web_fetch',
    name: 'Web Fetch',
    description: 'Fetch a URL',
    category: 'web',
    icon: 'globe',
    status: 'enabled',
  },
  {
    id: 'question',
    name: 'Question',
    description: 'Ask a structured question',
    category: 'ai',
    icon: 'message-circle-question',
    status: 'enabled',
  },
  {
    id: 'read_file',
    name: 'Read File',
    description: 'Read attached files',
    category: 'filesystem',
    icon: 'file-text',
    status: 'enabled',
  },
  {
    id: 'terminal_create_session',
    name: 'Terminal',
    description: 'Run individually approved commands',
    category: 'terminal',
    icon: 'terminal',
    status: 'enabled',
  },
];

const createInitialContextCitations = (): MockCitation[] => [
  {
    id: 'file-1',
    type: 'file',
    scope: 'context',
    source: 'notes.md',
    title: 'notes.md',
    snippet: 'Attached notes',
    content: 'Attached notes with full body',
    path: 'notes.md',
    sizeBytes: 24,
    messageId: 'manual-file',
    conversationId: 'chat-conv',
    timestamp: '2026-03-19T00:00:00.000Z',
  },
];

const createInitialSourceCitations = (): MockCitation[] => [
  {
    id: 'source-interesting',
    type: 'source_passage',
    scope: 'source',
    source: 'notes.md',
    title: 'Interesting source',
    snippet: 'Macro stores source passages.',
    content: 'Macro stores source passages.',
    messageId: 'assistant-1',
    conversationId: 'chat-conv',
    timestamp: '2026-03-19T00:03:00.000Z',
    kind: 'interesting',
    reason: 'Useful context',
  },
  {
    id: 'source-used',
    type: 'source_passage',
    scope: 'source',
    source: 'https://example.com/source',
    title: 'Used source',
    snippet: 'Macro uses saved citations in answers.',
    content: 'Macro uses saved citations in answers.',
    messageId: 'assistant-2',
    conversationId: 'chat-conv',
    timestamp: '2026-03-19T00:02:00.000Z',
    url: 'https://example.com/source',
    kind: 'used',
  },
];

let globalFetchEnabled = true;
const enabledToolIds = new Set(chatTools.map((tool) => tool.id));
let contextCitations: MockCitation[] = createInitialContextCitations();
let sourceCitations: MockCitation[] = createInitialSourceCitations();
let selectedConversationIdMock: string | null = 'chat-conv';
let conversationRuntimeByIdMock: Record<string, { phase: 'streaming' }> = {};
let conversationsMock: Array<{ id: string; title: string; project_id: string | null; updated_at: string }> = [];
let composerContextRefs: Array<{
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  data: MockCitation | { conversationId: string };
}> = [];
let citationCounter = 0;
let citationVersion = 0;
const citationSubscribers = new Set<() => void>();

const emitCitationChange = () => {
  citationVersion += 1;
  citationSubscribers.forEach((listener) => listener());
};

const addCitationMock = mock((citation: Omit<MockCitation, 'id' | 'timestamp'>) => {
  const existing = contextCitations.find((candidate) => {
    if (candidate.conversationId !== citation.conversationId) return false;
    if (candidate.scope !== citation.scope || candidate.type !== citation.type) return false;
    if (citation.type === 'web') return (candidate.url || candidate.source) === (citation.url || citation.source);
    if (citation.type === 'file') return (candidate.path || candidate.source) === (citation.path || citation.source);
    return false;
  });
  if (existing) {
    contextCitations = contextCitations.map((candidate) =>
      candidate.id === existing.id
        ? {
            ...candidate,
            ...citation,
            id: candidate.id,
            timestamp: new Date().toISOString(),
          }
        : candidate,
    );
    emitCitationChange();
    return existing.id;
  }
  const id = `citation-new-${++citationCounter}`;
  contextCitations = [
    ...contextCitations,
    {
      ...citation,
      id,
      timestamp: new Date().toISOString(),
    },
  ];
  emitCitationChange();
  return id;
});
const removeCitationMock = mock((id: string) => {
  contextCitations = contextCitations.filter((citation) => citation.id !== id);
  sourceCitations = sourceCitations.filter((citation) => citation.id !== id);
  emitCitationChange();
});
const getConversationContextCitationsMock = (conversationId: string) =>
  contextCitations.filter((citation) => citation.conversationId === conversationId);
const getConversationInterestingSourceCitationsMock = (conversationId: string) =>
  sourceCitations.filter(
    (citation) =>
      citation.conversationId === conversationId &&
      citation.kind === 'interesting',
  );
const getConversationUsedSourceCitationsMock = (conversationId: string) =>
  sourceCitations.filter(
    (citation) =>
      citation.conversationId === conversationId &&
      citation.kind !== 'interesting',
  );
const getMockCitationState = () => ({
  draftFiles: [],
  citations: [...contextCitations, ...sourceCitations],
  getConversationContextCitations: getConversationContextCitationsMock,
  getConversationInterestingSourceCitations: getConversationInterestingSourceCitationsMock,
  getConversationUsedSourceCitations: getConversationUsedSourceCitationsMock,
  addCitation: addCitationMock,
  addCitationAndPersist: async (citation: Parameters<typeof addCitationMock>[0]) => addCitationMock(citation),
  removeCitation: removeCitationMock,
});
const toggleChatToolMock = mock((_toolId: string, _conversationId: string) => undefined);
const createConversationMock = mock(async () => {
  selectedConversationIdMock = 'chat-conv';
  emitCitationChange();
  return { id: 'chat-conv' };
});
const addComposerContextRefMock = mock((ref: {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  data: MockCitation | { conversationId: string };
}) => {
  if (!composerContextRefs.some((candidate) => candidate.id === ref.id && candidate.kind === ref.kind)) {
    composerContextRefs = [...composerContextRefs, ref];
  }
});
const removeComposerContextRefMock = mock((id: string, kind: string) => {
  composerContextRefs = composerContextRefs.filter(
    (ref) => ref.id !== id || ref.kind !== kind,
  );
});
const clipboardWriteTextMock = mock(async (_text: string) => undefined);
const notifyErrorMock = mock((_title: string, _options?: unknown) => undefined);
let clipboardReadTextMock = mock(async () => 'clipboard text');
let fetchWebPageShouldFail = false;
let fetchWebPageFailure: unknown = null;
const fetchWebPageMock = mock(async (url: string) => {
  if (fetchWebPageShouldFail) {
    throw fetchWebPageFailure ?? new Error('preview failed');
  }
  const isSecond = url.includes('second');
  const favicon = isSecond
    ? 'data:image/png;base64,c2Vjb25kLWljb24='
    : 'data:image/png;base64,aWNvbg==';
  return {
    url,
    title: isSecond ? 'Second fetched page' : 'Fetched page',
    snippet: isSecond ? 'Second fetched snippet' : 'Fetched snippet',
    content: isSecond ? 'Second fetched full content' : 'Fetched full content',
    favicon,
  };
});
const focusEvents: unknown[] = [];
const inputChangeHandlers = new Map<string, (event: React.ChangeEvent<HTMLInputElement>) => void>();

let importCounter = 0;

const textIncludes = (node: Element, text: string) => node.textContent?.includes(text) ?? false;

const findButtonByText = (container: HTMLElement, text: string): HTMLButtonElement => {
  const button = Array.from(container.querySelectorAll('button')).find((candidate) =>
    textIncludes(candidate, text),
  );
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
};

const findButtonByExactText = (container: HTMLElement, text: string): HTMLButtonElement => {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  expect(button).toBeTruthy();
  return button as HTMLButtonElement;
};

const changeInputByPlaceholder = async (placeholder: string, value: string) => {
  const handler = inputChangeHandlers.get(placeholder);
  expect(handler).toBeTruthy();
  await act(async () => {
    handler?.({
      target: { value },
    } as React.ChangeEvent<HTMLInputElement>);
    await Promise.resolve();
  });
};

const uploadFile = async (container: HTMLElement, fileOrFiles: File | File[]) => {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(input).toBeTruthy();
  const reactPropsKey = Object.keys(input).find((key) => key.startsWith('__reactProps$'));
  expect(reactPropsKey).toBeTruthy();
  const onChange = (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[
    reactPropsKey!
  ]?.onChange;
  expect(onChange).toBeTruthy();
  const files = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
  await act(async () => {
    onChange?.({ target: { files } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const clickActionForText = async (
  container: HTMLElement,
  text: string,
  iconName: string,
) => {
  const button = Array.from(container.querySelectorAll(`[data-icon="${iconName}"]`))
    .map((icon) => icon.closest('button'))
    .find((candidate) => {
      let node: Element | null | undefined = candidate?.parentElement;
      while (node && node !== container) {
        const className = typeof node.className === 'string' ? node.className : '';
        if (
          className.includes('rounded') &&
          className.includes('border') &&
          node.textContent?.includes(text)
        ) return true;
        node = node?.parentElement;
      }
      return false;
    });
  expect(button).toBeTruthy();
  await act(async () => {
    (button as HTMLButtonElement | null)?.click();
    await Promise.resolve();
  });
};

const findCardForText = (container: HTMLElement, text: string): HTMLElement => {
  const match = Array.from(container.querySelectorAll('p, h3, span')).find(
    (node) => node.textContent?.trim() === text,
  );
  expect(match).toBeTruthy();
  let node: Element | null | undefined = match;
  while (node && node !== container) {
    const className = typeof node.className === 'string' ? node.className : '';
    if (className.includes('rounded') && className.includes('hover:bg-accent')) {
      return node as HTMLElement;
    }
    node = node.parentElement;
  }
  throw new Error(`Card not found for ${text}`);
};

const findImageBySrc = (container: HTMLElement, src: string): HTMLImageElement | null =>
  Array.from(container.querySelectorAll('img')).find(
    (image) => image.getAttribute('src') === src,
  ) ?? null;

const loadContextToolbox = async () => {
  mock.restore();

  mock.module('react-i18next', () => ({
    useTranslation: () => ({
      i18n: { language: 'en', resolvedLanguage: 'en' },
      t: (
        _key: string,
        fallbackOrOptions?: string | { defaultValue?: string },
        maybeOptions?: { defaultValue?: string },
      ) => {
        if (frenchToolDescriptions && (_key.startsWith('chat.contextToolbox.toolDescriptions.') || _key === 'chat.newConversation')) {
          const values = typeof fallbackOrOptions === 'object' ? fallbackOrOptions : maybeOptions;
          return frenchI18n.t(_key, { ...values });
        }
        if (typeof fallbackOrOptions === 'string') return fallbackOrOptions;
        return maybeOptions?.defaultValue ?? fallbackOrOptions?.defaultValue ?? _key;
      },
    }),
  }));

  mock.module('../../stores/useChatStore', () => ({
    useChatStore: () => ({
      selectedConversationId: selectedConversationIdMock,
      conversations: conversationsMock,
      conversationRuntimeById: conversationRuntimeByIdMock,
      createConversation: createConversationMock,
      composerContextRefs,
      addComposerContextRef: addComposerContextRefMock,
      removeComposerContextRef: removeComposerContextRefMock,
    }),
  }));

  mock.module('../../stores/useCitationsStore', () => ({
    useCitationsStore: (selector?: (state: ReturnType<typeof getMockCitationState>) => unknown) => {
      React.useSyncExternalStore(
        (listener) => {
          citationSubscribers.add(listener);
          return () => {
            citationSubscribers.delete(listener);
          };
        },
        () => citationVersion,
        () => citationVersion,
      );
      const state = getMockCitationState();
      return selector ? selector(state) : state;
    },
  }));

  mock.module('../../stores/useProviderStore', () => ({
    useProviderStore: (selector?: (state: { selectedSupportsNativeToolCalling: () => boolean }) => unknown) => {
      const state = { selectedSupportsNativeToolCalling: () => true };
      return selector ? selector(state) : state;
    },
  }));

  mock.module('../../stores/useToolsStore', () => ({
    useToolsStore: () => ({
      getChatModeTools: () => chatTools,
      isToolEnabled: () => globalFetchEnabled,
      isChatToolEnabled: (toolId: string) => enabledToolIds.has(toolId),
      toggleChatTool: toggleChatToolMock,
    }),
  }));

  mock.module('../../services/webFetch', () => ({
    extractDomain: (url: string) => new URL(url).hostname,
    fetchWebPage: fetchWebPageMock,
  }));

  mock.module('../../i18n/format', () => ({
    compareLocalized: (left: string, right: string) => left.localeCompare(right),
    formatRelativeTimeShort: () => 'just now',
  }));

  mock.module('../../utils/cn', () => ({
    cn: (...values: Array<string | false | null | undefined>) =>
      values.filter(Boolean).join(' '),
  }));

  mock.module('../ui/Icon', () => ({
    Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  }));

  mock.module('../ui/Input', () => ({
    Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement> & { error?: boolean }>(
      ({ onChange, error: _error, ...props }, ref) => (
        (() => {
          if (typeof props.placeholder === 'string' && onChange) {
            inputChangeHandlers.set(props.placeholder, onChange);
          }
          return (
            <input
              ref={ref}
              {...props}
              onChange={onChange}
              onInput={(event) => onChange?.(event as unknown as React.ChangeEvent<HTMLInputElement>)}
            />
          );
        })()
      ),
    ),
  }));

  mock.module('../ui/toastService', () => ({
    notify: {
      error: notifyErrorMock,
    },
  }));

  importCounter += 1;
  return import(`./ContextToolbox.tsx?context-toolbox-test=${importCounter}`);
};

describe('ContextToolbox', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  const openAddPanel = async () => {
    if (!container!.querySelector('button[aria-expanded=true]')) {
      await act(async () => findButtonByExactText(container!, 'Add').click());
    }
  };

  const openLinkPicker = async () => {
    await openAddPanel();
    await act(async () => findButtonByExactText(container!, 'Link').click());
  };

  beforeEach(() => {
    frenchToolDescriptions = false;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    contextCitations = createInitialContextCitations();
    sourceCitations = createInitialSourceCitations();
    selectedConversationIdMock = 'chat-conv';
    conversationsMock = [];
    conversationRuntimeByIdMock = {};
    composerContextRefs = [];
    citationCounter = 0;
    citationVersion = 0;
    citationSubscribers.clear();
    fetchWebPageShouldFail = false;
    fetchWebPageFailure = null;
    focusEvents.length = 0;
    inputChangeHandlers.clear();
    clipboardReadTextMock = mock(async () => 'clipboard text');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: clipboardReadTextMock,
        writeText: clipboardWriteTextMock,
      },
    });
    class TestFileReader {
      result: string | null = null;
      error: Error | null = null;
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      onerror: ((event: ProgressEvent<FileReader>) => void) | null = null;

      readAsText(file: File) {
        file.text()
          .then((text) => {
            this.result = text;
            this.onload?.({ target: this } as unknown as ProgressEvent<FileReader>);
          })
          .catch((error: Error) => {
            this.error = error;
            this.onerror?.({ target: this } as unknown as ProgressEvent<FileReader>);
          });
      }
    }
    Object.defineProperty(globalThis, 'FileReader', {
      configurable: true,
      value: TestFileReader,
    });
    window.addEventListener('macro:focus-message', (event) => {
      focusEvents.push((event as CustomEvent).detail);
    });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    container?.remove();
    container = null;
    root = null;
    clipboardWriteTextMock.mockClear();
    clipboardReadTextMock.mockClear();
    fetchWebPageMock.mockClear();
    notifyErrorMock.mockClear();
    addCitationMock.mockClear();
    removeCitationMock.mockClear();
    addComposerContextRefMock.mockClear();
    removeComposerContextRefMock.mockClear();
    toggleChatToolMock.mockClear();
    mock.restore();
  });

  it('keeps Context and Tools usable without Sources, dead Screenshot or MCP entries', async () => {
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    expect(container?.textContent).toContain('Context');
    expect(container?.textContent).toContain('Tools');
    expect(container?.textContent).not.toContain('Sources');
    expect(container?.textContent).not.toContain('Interesting source');
    expect(container?.textContent).not.toContain('Excerpt available');
    expect(container?.querySelector('[title="Excerpt available"]')).toBeTruthy();
    expect(container?.querySelector('[data-tour-id=chat-context-upload]')).toBeNull();
    await openAddPanel();
    expect(container?.querySelector('[data-tour-id=chat-context-upload]')?.getAttribute('title')).toContain('Only selected files are attached.');
    for (const label of ['File', 'Folder', 'Project', 'Link', 'Conversation', 'Clipboard']) {
      expect(findButtonByExactText(container!, label)).toBeTruthy();
    }
    await act(async () => findButtonByExactText(container!, 'Link').click());
    expect(container?.textContent).toContain('Add URL');
    expect(container?.querySelector('input[placeholder="https://example.com/article"]')).toBeTruthy();
    expect(container?.textContent).not.toContain('Screenshot');
    expect(container?.textContent).not.toContain('MCP Servers');
    expect(container?.textContent).not.toContain('No MCP servers connected');

    await act(async () => {
      findButtonByText(container!, 'Tools').click();
      await Promise.resolve();
    });

    expect(container?.textContent).toContain('This conversation');
    expect(container?.textContent).not.toContain('Built-in Tools');
    expect(container?.querySelector('select[aria-label="Agent workspace"]')).toBeNull();
    for (const label of ['Web Fetch', 'Question', 'Read File', 'Terminal']) {
      expect(container?.textContent).toContain(label);
    }
    for (const label of ['Sources', 'List Files', 'Need', 'Plan']) {
      expect(container?.textContent).not.toContain(label);
    }
    expect(container?.querySelectorAll('[role="switch"]').length).toBe(4);
    expect(
      findCardForText(container!, 'Terminal').querySelector('[role="switch"]')
        ?.hasAttribute('disabled'),
    ).toBe(false);
  });

  it('opens one picker at a time and returns to the menu then the add button on Escape', async () => {
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => root?.render(<ContextToolbox />));
    await openLinkPicker();
    const input = container!.querySelector('input[placeholder="https://example.com/article"]');
    expect(document.activeElement).toBe(input);
    expect(container?.querySelector('[data-action=folder]')).toBeNull();
    const escape = async (target: Element) => {
      await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    };
    await escape(input!);
    expect(container?.contains(input)).toBe(false);
    expect(document.activeElement).toBe(findButtonByExactText(container!, 'Link'));
    await escape(findButtonByExactText(container!, 'Folder'));
    expect(document.activeElement).toBe(findButtonByExactText(container!, 'Add'));
    expect(container?.textContent).toContain('notes.md');
  });

  it('clears the previous conversation context when the selection is cleared', async () => {
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => {
      root?.render(<ContextToolbox />);
    });
    expect(container?.textContent).toContain('notes.md');

    await act(async () => {
      selectedConversationIdMock = null;
      root?.render(<ContextToolbox />);
    });
    expect(container?.textContent).not.toContain('notes.md');
  });

  it('keeps a delayed paste in its original conversation after navigation', async () => {
    let resolveClipboard!: (text: string) => void;
    clipboardReadTextMock = mock(() => new Promise<string>((resolve) => {
      resolveClipboard = resolve;
    }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: clipboardReadTextMock },
    });
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => {
      root?.render(<ContextToolbox />);
    });
    await openAddPanel();
    await act(async () => {
      findButtonByExactText(container!, 'Clipboard').click();
    });
    await act(async () => {
      selectedConversationIdMock = null;
      root?.render(<ContextToolbox />);
    });
    await act(async () => {
      resolveClipboard('Original conversation only');
      await Promise.resolve();
    });
    expect(addCitationMock).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'chat-conv', content: 'Original conversation only',
    }));
    expect(container?.textContent).not.toContain('Clipboard text');
    expect(container?.textContent).not.toContain('notes.md');
  });

  it('keeps a delayed URL preview in its original conversation after navigation', async () => {
    let resolvePreview!: (preview: Awaited<ReturnType<typeof fetchWebPageMock>>) => void;
    fetchWebPageMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolvePreview = resolve;
    }));
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => { root?.render(<ContextToolbox />); });
    await openLinkPicker();
    await changeInputByPlaceholder('https://example.com/article', 'example.com/delayed');
    await act(async () => { findButtonByExactText(container!, 'Add URL').click(); });
    await act(async () => {
      selectedConversationIdMock = null;
      root?.render(<ContextToolbox />);
    });
    await act(async () => {
      expect(container?.querySelector('input[placeholder="https://example.com/article"]')).toBeNull();
      resolvePreview({ url: 'https://example.com/delayed', title: 'Delayed preview',
        snippet: 'Original URL only', content: 'Original URL only', favicon: '' });
      await Promise.resolve();
    });
    expect(addCitationMock).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'chat-conv', content: 'Original URL only',
    }));
    expect(container?.textContent).not.toContain('Delayed preview');
  });

  it('keeps a delayed file import in its original conversation after navigation', async () => {
    let resolveFile!: (bytes: ArrayBuffer) => void;
    const file = new File(['Original file only'], 'delayed.md', { type: 'text/markdown' });
    file.arrayBuffer = () => new Promise((resolve) => { resolveFile = resolve; });
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => { root?.render(<ContextToolbox />); });
    await uploadFile(container!, file);
    expect(container?.querySelector('[role=status]')?.textContent).toBe('Reading files…');
    await act(async () => {
      selectedConversationIdMock = null;
      root?.render(<ContextToolbox />);
    });
    await act(async () => {
      expect(container?.querySelector('[role=status]')).toBeNull();
      resolveFile(new TextEncoder().encode('Original file only').buffer);
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(addCitationMock).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'chat-conv', content: 'Original file only',
    }));
    expect(container?.textContent).not.toContain('delayed.md');
  });

  it('names all four tool switches and preserves their activation state', async () => {
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => { root?.render(<ContextToolbox />); });
    await act(async () => { findButtonByText(container!, 'Tools').click(); });
    const switches = container!.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    expect(switches).toHaveLength(4);
    for (const [index, control] of Array.from(switches).entries()) {
      expect(control.getAttribute('aria-label')).toBe(chatTools[index].name);
      expect(control.getAttribute('aria-checked')).toBe('true');
    }
    const enabled = Array.from(switches).find((control) => !control.disabled)!;
    const index = Array.from(switches).indexOf(enabled);
    await act(async () => { enabled.click(); });
    expect(toggleChatToolMock).toHaveBeenCalledWith(chatTools[index].id, 'chat-conv');
    const label = container!.querySelector<HTMLLabelElement>(`label[for="${enabled.id}"]`)!;
    expect(label.textContent).toBe(chatTools[index].name);
    await act(async () => label.click());
    expect(toggleChatToolMock).toHaveBeenCalledTimes(2);
    selectedConversationIdMock = 'other-chat';
    await act(async () => root?.render(<ContextToolbox />));
    await act(async () => enabled.click());
    expect(toggleChatToolMock).toHaveBeenLastCalledWith(chatTools[index].id, 'other-chat');
    selectedConversationIdMock = null;
    await act(async () => root?.render(<ContextToolbox />));
    expect(enabled.disabled).toBe(true);
    expect(container?.textContent).toContain('Open a conversation to configure tools.');
  });

  it('offers only conversations in the current project as explicit sources', async () => {
    conversationsMock = [
      { id: 'chat-conv', title: 'Current work', project_id: 'project-1', updated_at: '2026-09-28T12:00:00Z' },
      { id: 'source-conv', title: 'Prior decision', project_id: 'project-1', updated_at: '2026-09-27T12:00:00Z' },
      { id: 'another', title: 'Other topic', project_id: 'project-1', updated_at: '2026-09-27T11:00:00Z' },
      { id: 'other-conv', title: 'Private other project', project_id: 'project-2', updated_at: '2026-09-28T11:00:00Z' },
      { id: 'active-conv', title: 'Running source', project_id: 'project-1', updated_at: '2026-09-28T11:30:00Z' },
    ];
    conversationRuntimeByIdMock = { 'active-conv': { phase: 'streaming' } };
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });
    expect(container?.textContent).not.toContain('Prior decision');
    expect(container?.textContent).not.toContain('Next message');
    await openAddPanel();
    await act(async () => findButtonByExactText(container!, 'Conversation').click());
    expect(container?.textContent).toContain('Prior decision');
    expect(container?.textContent).not.toContain('Private other project');
    expect(container?.textContent).not.toContain('Running source');
    await act(async () => {
      findButtonByText(container!, 'Prior decision').click();
      await Promise.resolve();
    });
    await act(async () => { root?.render(<ContextToolbox />); });
    expect(container?.textContent).toContain('Next message');
    expect(findButtonByText(container!, 'Context').textContent).toContain('2');
    expect(container?.textContent).not.toContain('Other topic');
    expect(container?.textContent?.match(/Prior decision/g)).toHaveLength(1);
    expect(container?.querySelector('input[placeholder="Find a conversation"]')).toBeNull();
    expect(addComposerContextRefMock).toHaveBeenCalledWith({
      id: 'source-conv', kind: 'conversation', title: 'Prior decision',
      data: { conversationId: 'source-conv' },
    });
    await clickActionForText(container!, 'Prior decision', 'x');
    expect(removeComposerContextRefMock).toHaveBeenCalledWith('source-conv', 'conversation');
    expect(removeCitationMock).not.toHaveBeenCalled();
  });

  it('keeps search available when more than six conversations qualify', async () => {
    conversationsMock = ['chat-conv', ...Array.from({ length: 7 }, (_, index) => String(index))].map(id => ({
      id, title: 'Topic ' + id, project_id: 'project-1', updated_at: '2026-09-28T12:00:00Z',
    }));
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => { root?.render(<ContextToolbox />); });
    expect(container?.textContent).not.toContain('Next message');
    await openAddPanel();
    await act(async () => findButtonByExactText(container!, 'Conversation').click());
    expect(container?.querySelector('input[placeholder="Find a conversation"]')).toBeTruthy();
  });

  it('keeps French tool descriptions in tooltips and out of the list', async () => {
    frenchToolDescriptions = true;
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => root?.render(<ContextToolbox />));
    await act(async () => { findButtonByText(container!, 'Tools').click(); });
    for (const tool of chatTools) {
      expect(container?.textContent).toContain(tool.name);
      const description = fr.chat.contextToolbox.toolDescriptions[tool.id as keyof typeof fr.chat.contextToolbox.toolDescriptions];
      expect(findCardForText(container!, tool.name).title).toBe(description);
      expect(container?.textContent).not.toContain(description);
      expect(container?.textContent).not.toContain(tool.description);
    }
  });

  it('keeps uploaded files visible when the toolbox creates the chat conversation', async () => {
    frenchToolDescriptions = true;
    selectedConversationIdMock = null;
    contextCitations = [];
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    expect(container?.textContent).toContain('This conversation');
    expect(container?.textContent).not.toContain('upload-from-empty.md');

    await uploadFile(
      container!,
      new File(['Visible after conversation creation.'], 'upload-from-empty.md', {
        type: 'text/markdown',
      }),
    );

    expect(createConversationMock).toHaveBeenCalledWith(frenchI18n.t('chat.newConversation'), null, null);
    expect(container?.textContent).toContain('upload-from-empty.md');
    expect(container?.textContent).not.toContain('Visible after conversation creation.');
    expect(container?.textContent).not.toContain('Delete');
  });

  it('shows multiple uploaded files as separate attached-file rows and removes only the selected one', async () => {
    contextCitations = [];
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    await uploadFile(container!, [
      new File(['First body'], 'first.md', { type: 'text/markdown' }),
      new File(['Second body'], 'second.md', { type: 'text/markdown' }),
    ]);

    expect(container?.textContent).toContain('first.md');
    expect(container?.textContent).not.toContain('First body');
    expect(container?.textContent).toContain('second.md');
    expect(container?.textContent).not.toContain('Second body');

    await clickActionForText(container!, 'first.md', 'x');

    expect(removeCitationMock).toHaveBeenCalledWith('citation-new-1');
    expect(container?.textContent).not.toContain('first.md');
    expect(container?.textContent).toContain('second.md');
  });

  it('only imports confirmed project files and skips dependency directories', async () => {
    const { ContextToolbox } = await loadContextToolbox();
    await act(async () => root?.render(<ContextToolbox />));
    await openAddPanel();
    await act(async () => findButtonByExactText(container!, 'Project').click());
    const input = container!.querySelector<HTMLInputElement>('input[webkitdirectory]')!;
    const files = ['src/guide.md', 'private.md', 'node_modules/vendor.md'].map(path =>
      Object.defineProperty(new File([path], path.split('/').pop()!), 'webkitRelativePath', { value: 'Demo/' + path }));
    Object.defineProperty(input, 'files', { value: files });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(container?.querySelector('[title="Demo/src/guide.md"]')).toBeTruthy();
    expect(container?.textContent).not.toContain('vendor.md');
    expect(findButtonByExactText(container!, 'Upload (0)').disabled).toBe(true);
    expect(addCitationMock).not.toHaveBeenCalled();
    await act(async () => container!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await act(async () => {
      findButtonByExactText(container!, 'Upload (1)').click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(addCitationMock).toHaveBeenCalledTimes(1);
    expect(addCitationMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Demo/src/guide.md' }));
    expect(container?.textContent).not.toContain('private.md');
  });

  it('rejects non-text uploads with an error toast', async () => {
    contextCitations = [];
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    await uploadFile(
      container!,
      new File(['%PDF-1.7'], 'contract.pdf', { type: 'application/pdf' }),
    );

    expect(addCitationMock).not.toHaveBeenCalled();
    expect(container?.querySelector('[role=alert]')?.textContent).toContain('Only UTF-8');
    expect(container?.textContent).not.toContain('contract.pdf');
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Could not attach files',
      expect.objectContaining({
        description: expect.stringContaining('Only UTF-8 text and code files are supported'),
      }),
    );
  });

  it('does not persist any file when one item in the batch is binary', async () => {
    contextCitations = [];
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    await uploadFile(container!, [
      new File(['Valid text'], 'valid.md', { type: 'text/markdown' }),
      new File(['prefix\0binary'], 'disguised.txt', { type: 'text/plain' }),
    ]);

    expect(addCitationMock).not.toHaveBeenCalled();
    expect(container?.textContent).not.toContain('valid.md');
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Could not attach files',
      expect.objectContaining({
        description: expect.stringContaining('binary or invalid UTF-8'),
      }),
    );
  });

  it('shows uploaded files, URL additions, paste content, and delete actions immediately', async () => {
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    await uploadFile(
      container!,
      new File(['Uploaded file full body for context visibility.'], 'upload.md', {
        type: 'text/markdown',
      }),
    );
    expect(addCitationMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'file',
        title: 'upload.md',
        content: 'Uploaded file full body for context visibility.',
        sizeBytes: 47,
      }),
    );
    expect(container?.textContent).not.toContain('File added to context.');
    expect(container?.textContent).toContain('upload.md');
    expect(container?.textContent).toContain('47 B');
    expect(container?.textContent).not.toContain('Uploaded file full body');

    await openLinkPicker();
    await changeInputByPlaceholder('https://example.com/article', 'example.com/article');
    await act(async () => {
      findButtonByExactText(container!, 'Add URL').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchWebPageMock).toHaveBeenCalledWith('https://example.com/article');
    expect(addCitationMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'web',
        title: 'Fetched page',
        favicon: 'data:image/png;base64,aWNvbg==',
      }),
    );
    expect(container?.textContent).not.toContain('URL added to context.');
    expect(container?.textContent).toContain('Fetched page');
    expect(container?.textContent).toContain('example.com');
    expect(container?.textContent).not.toContain('Fetched snippet');
    expect(findImageBySrc(container!, 'data:image/png;base64,aWNvbg==')).toBeTruthy();

    await act(async () => {
      findImageBySrc(container!, 'data:image/png;base64,aWNvbg==')?.dispatchEvent(new Event('error'));
      await Promise.resolve();
    });
    expect(findImageBySrc(container!, 'data:image/png;base64,aWNvbg==')).toBeNull();
    expect(findCardForText(container!, 'Fetched page').querySelector('[data-icon="globe"]')).toBeTruthy();

    await openLinkPicker();
    await changeInputByPlaceholder('https://example.com/article', 'example.com/second');
    await act(async () => {
      findButtonByExactText(container!, 'Add URL').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchWebPageMock).toHaveBeenCalledWith('https://example.com/second');
    expect(container?.textContent).toContain('Fetched page');
    expect(container?.textContent).toContain('Second fetched page');

    await openAddPanel();
    await act(async () => {
      findButtonByExactText(container!, 'Clipboard').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(clipboardReadTextMock).toHaveBeenCalled();
    expect(container?.textContent).not.toContain('Clipboard text added to context.');
    expect(container?.textContent).toContain('Clipboard text');
    expect(container?.textContent).not.toContain('clipboard text');

    await clickActionForText(container!, 'upload.md', 'x');
    expect(removeCitationMock).toHaveBeenCalledWith('citation-new-1');
    expect(container?.textContent).not.toContain('upload.md');

    await clickActionForText(container!, 'Fetched page', 'x');
    expect(removeCitationMock).toHaveBeenCalledWith('citation-new-2');
    expect(container?.textContent).not.toContain('Fetched page');
    expect(container?.textContent).toContain('Second fetched page');

    await clickActionForText(container!, 'Second fetched page', 'x');
    expect(removeCitationMock).toHaveBeenCalledWith('citation-new-3');
    expect(container?.textContent).not.toContain('Second fetched page');

    await clickActionForText(container!, 'Clipboard text', 'x');
    expect(removeCitationMock).toHaveBeenCalledWith('citation-new-4');
    expect(container?.textContent).not.toContain('Clipboard text');
    expect(container?.textContent).not.toContain('No pasted text added');
    expect(container?.textContent).not.toContain('No links added');
    expect(container?.querySelector('[data-tour-id="chat-context-paste"]')).toBeNull();
  });

  it('renders only inline favicons without contacting a third-party image host', async () => {
    contextCitations = [
      {
        id: 'web-no-icon', type: 'web', scope: 'context', source: 'https://first.example',
        title: 'No icon', url: 'https://first.example/article',
        messageId: 'manual-no-icon', conversationId: 'chat-conv', timestamp: '2026-03-19T00:00:00.000Z',
      },
      {
        id: 'web-remote-icon', type: 'web', scope: 'context', source: 'https://second.example',
        title: 'Remote icon', url: 'https://second.example/article',
        favicon: 'https://images.example/favicon.ico',
        messageId: 'manual-remote-icon', conversationId: 'chat-conv', timestamp: '2026-03-19T00:00:00.000Z',
      },
      {
        id: 'web-inline-icon', type: 'web', scope: 'context', source: 'https://third.example',
        title: 'Inline icon', url: 'https://third.example/article',
        favicon: 'data:image/png;base64,AQIDBA==',
        messageId: 'manual-inline-icon', conversationId: 'chat-conv', timestamp: '2026-03-19T00:00:00.000Z',
      },
    ];
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => { root?.render(<ContextToolbox />); });

    expect(findCardForText(container!, 'No icon').querySelector('[data-icon="globe"]')).toBeTruthy();
    expect(findCardForText(container!, 'Remote icon').querySelector('[data-icon="globe"]')).toBeTruthy();
    expect(findImageBySrc(container!, 'data:image/png;base64,AQIDBA==')).toBeTruthy();
    expect(container?.querySelector('img[src^="https://"]')).toBeNull();
  });

  it('keeps only the link when URL reading is globally disabled', async () => {
    globalFetchEnabled = false;
    try {
      const { ContextToolbox } = await loadContextToolbox();
      await act(async () => { root?.render(<ContextToolbox />); });
      await openLinkPicker();
      await changeInputByPlaceholder('https://example.com/article', 'example.org/guide');
      await act(async () => { findButtonByExactText(container!, 'Add URL').click(); });
      expect(fetchWebPageMock).not.toHaveBeenCalled();
      expect(container?.textContent).toContain('example.org');
      expect(notifyErrorMock).not.toHaveBeenCalled();
    } finally {
      globalFetchEnabled = true;
    }
  });

  it('reads a URL the user adds even when the model may not use Web Fetch', async () => {
    // The switch governs the model's tool; adding a URL is the user's own request.
    enabledToolIds.delete('web_fetch');
    const { ContextToolbox } = await loadContextToolbox();
    try {
      await act(async () => {
        root?.render(<ContextToolbox />);
        await Promise.resolve();
      });
      await openLinkPicker();
      await changeInputByPlaceholder('https://example.com/article', 'example.org/guide');
      await act(async () => {
        findButtonByExactText(container!, 'Add URL').click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchWebPageMock).toHaveBeenCalledWith('https://example.org/guide');
    } finally {
      enabledToolIds.add('web_fetch');
    }
  });

  it('shows a visible URL fallback when preview fetching fails', async () => {
    fetchWebPageShouldFail = true;
    const originalConsoleError = console.error;
    console.error = mock(() => undefined) as never;
    const { ContextToolbox } = await loadContextToolbox();

    try {
      await act(async () => {
        root?.render(<ContextToolbox />);
        await Promise.resolve();
      });

      await openLinkPicker();
      await changeInputByPlaceholder('https://example.com/article', 'example.net/story');
      await act(async () => {
        findButtonByExactText(container!, 'Add URL').click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(fetchWebPageMock).toHaveBeenCalledWith('https://example.net/story');
      expect(container?.textContent).not.toContain('URL added without preview.');
      expect(container?.textContent).toContain('example.net');
      expect(container?.textContent).toContain('Page unavailable · URL only');
      expect(notifyErrorMock).toHaveBeenCalledWith(
        'Could not fetch URL preview',
        expect.objectContaining({ description: 'https://example.net/story' }),
      );
    } finally {
      console.error = originalConsoleError;
    }
  });

  it('explains a native network policy refusal while keeping the URL citation', async () => {
    fetchWebPageShouldFail = true;
    fetchWebPageFailure = {
      code: 'WEB_FETCH_DESTINATION_BLOCKED',
      message: 'Web fetch destination blocked: local network address',
    };
    const originalConsoleError = console.error;
    console.error = mock(() => undefined) as never;
    const { ContextToolbox } = await loadContextToolbox();
    try {
      await act(async () => {
        root?.render(<ContextToolbox />);
        await Promise.resolve();
      });
      await openLinkPicker();
      await changeInputByPlaceholder('https://example.com/article', 'http://127.0.0.1:54579/accentuee');
      await act(async () => {
        findButtonByExactText(container!, 'Add URL').click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchWebPageMock).toHaveBeenCalledWith('http://127.0.0.1:54579/accentuee');
      expect(container?.textContent).toContain('127.0.0.1');
      expect(notifyErrorMock).toHaveBeenCalledWith(
        'Could not fetch URL preview',
        expect.objectContaining({ description: 'For security, previews cannot access local, private, reserved or link-local network addresses. Use a public URL.' }),
      );
    } finally {
      console.error = originalConsoleError;
    }
  });

  it('shows an error toast when clipboard paste has no text', async () => {
    clipboardReadTextMock = mock(async () => '');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: clipboardReadTextMock,
        writeText: clipboardWriteTextMock,
      },
    });
    const { ContextToolbox } = await loadContextToolbox();

    await act(async () => {
      root?.render(<ContextToolbox />);
      await Promise.resolve();
    });

    await openAddPanel();
    await act(async () => {
      findButtonByExactText(container!, 'Clipboard').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(addCitationMock).not.toHaveBeenCalled();
    expect(notifyErrorMock).toHaveBeenCalledWith('Clipboard is empty');
  });
});
