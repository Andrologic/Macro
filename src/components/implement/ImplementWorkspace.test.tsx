import { expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { modePanelLoaders } from '../../composition/workspaceViews';
import { createDemoRuntime } from '../../demo/runtime';
import { demoProjects } from '../../demo/fixtures';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { ImplementTaskCatalog } from '../../services/implementTaskCatalog';
import ImplementCenter from './ImplementCenter';
import TaskQueue from '../tasks/TaskQueue';
import OperateDetailsPanel from './OperateDetailsPanel';

it('loads the normal workspace and reopens the existing chat when switching tasks', async () => {
  const panel = modePanelLoaders.Implement;
  expect(await panel.center?.load()).toBe(ImplementCenter);
  expect(await panel.left?.load()).toBe(TaskQueue);
  expect(await panel.right?.load()).toBe(OperateDetailsPanel);

  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const catalog = await invoke('workspace_list_tasks') as ImplementTaskCatalog;
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const tasks = useTaskStore.getState();
  const terminal = useTerminalStore.getState();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  installTauriRuntimeMock(invoke);

  try {
    useTaskStore.setState({ tasks: catalog.tasks });
    useAppStore.setState({ mode: 'Implement', standaloneProjects: demoProjects, projectGroups: [],
      selectedGroupId: null, selectedProjectId: 'demo-luma', selectedTaskId: 'demo-transcript' });
    await act(async () => useChatStore.getState().initialize());
    expect(useChatStore.getState().hydrationStatus).toBe('ready');
    await act(async () => root.render(<><ImplementCenter /><OperateDetailsPanel /></>));

    const conversation = host.querySelector('[data-chat-conversation-panel]')!;
    expect(conversation).not.toBeNull();
    expect(conversation.textContent).toContain('Revue produit Luma');
    expect(conversation.querySelector('[data-tour-id="chat-footer"]')?.textContent).toContain('Anna');
    expect(conversation.querySelector('[data-tour-id="implement-terminal-toggle"]')).toBeNull();
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-audio' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(host.querySelector('[data-chat-conversation-panel]')).toBe(conversation);
    expect(conversation.textContent).toContain('La lecture audio doit reprendre à la dernière position.');
    expect(useChatStore.getState().selectedConversationId).toBe('demo-task-chat');
    const details = host.querySelector('aside')!;
    const clickDetails = async (label: string) => {
      const button = [...details.querySelectorAll('button')].find(item => item.textContent?.trim() === label);
      expect(button).toBeDefined();
      await act(async () => { button!.click(); });
    };
    expect(details.textContent).toContain('src/audio/player.ts');
    await clickDetails('src/audio/player.ts+1−0');
    expect(details.textContent).toContain('await player.seek(position)');
    expect(host.querySelector('[data-chat-conversation-panel]')).toBe(conversation);
    const tabs = details.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(4);
    await act(async () => { tabs[1].click(); });
    await clickDetails('src');
    await clickDetails('audio');
    expect(details.textContent).toContain('player.ts');

    await act(async () => {
      tabs[3].click();
      await import('./OperateBrowserPanel');
    });
    const address = details.querySelector<HTMLInputElement>('input[inputmode="url"]')!;
    const submitAddress = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(address, value);
        address.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
      await act(async () => {
        address.form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
    };
    await submitAddress('javascript:alert(1)');
    expect(details.querySelector('iframe')).toBeNull();
    await submitAddress('localhost:4173');
    const frame = details.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('http://localhost:4173/');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    mock.module('../../services/terminalRuntime', () => ({
      default: { focusTab: () => undefined, resizeTab: () => undefined, clearSearch: () => undefined },
    }));
    await act(async () => {
      useAppStore.getState().setRightPanelOpen(false);
      useTerminalStore.getState().setPanelOpen(true);
      await import('../terminal/TerminalPanel');
    });
    expect(useAppStore.getState().isRightPanelOpen).toBe(true);
    expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    expect(details.querySelector('[data-tour-id="terminal-panel"]')).not.toBeNull();
    expect(conversation.querySelector('[data-tour-id="terminal-panel"]')).toBeNull();
    await act(async () => { tabs[1].click(); });
    expect(useTerminalStore.getState().panelOpen).toBe(false);
    expect(details.querySelector('iframe')).toBe(frame);
    expect(details.textContent).toContain('player.ts');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-transcript' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');
    expect(conversation.textContent).toContain('Revue produit Luma');
    expect(details.textContent).not.toContain('player.ts');
    expect(details.textContent).toContain('Clarifier les passages ambigus');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useChatStore.getState().stopSubscriptions();
    await useChatStore.getState().drainSubscriptions();
    useChatStore.setState(chat);
    useAppStore.setState(app);
    useTaskStore.setState(tasks);
    useTerminalStore.setState(terminal);
    mock.restore();
    removeTauriRuntimeMock();
  }
});
