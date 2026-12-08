import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { modePanelLoaders } from '../../composition/workspaceViews';
import { createDemoRuntime } from '../../demo/runtime';
import { demoProjects } from '../../demo/fixtures';
import { useAppStore } from '../../stores/useAppStore';
import { useChatStore } from '../../stores/useChatStore';
import { useTaskStore } from '../../stores/useTaskStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import type { ImplementTaskCatalog } from '../../services/implementTaskCatalog';
import ImplementCenter from './ImplementCenter';
import TaskQueue from '../tasks/TaskQueue';

it('loads the normal workspace and reopens the existing chat when switching tasks', async () => {
  const panel = modePanelLoaders.Implement;
  expect(await panel.center?.load()).toBe(ImplementCenter);
  expect(await panel.left?.load()).toBe(TaskQueue);
  expect(panel.right).toBeUndefined();

  const { invoke } = createDemoRuntime(undefined, { architect: true });
  const catalog = await invoke('workspace_list_tasks') as ImplementTaskCatalog;
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const tasks = useTaskStore.getState();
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
    await act(async () => root.render(<ImplementCenter />));

    const conversation = host.querySelector('[data-chat-conversation-panel]')!;
    expect(conversation).not.toBeNull();
    expect(conversation.textContent).toContain('Revue produit Luma');
    expect(conversation.querySelector('[data-tour-id="chat-footer"]')?.textContent).toContain('Anna');
    expect(conversation.querySelector('[data-tour-id="implement-terminal-toggle"]')).not.toBeNull();
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-audio' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(host.querySelector('[data-chat-conversation-panel]')).toBe(conversation);
    expect(conversation.textContent).toContain('La lecture audio doit reprendre à la dernière position.');
    expect(useChatStore.getState().selectedConversationId).toBe('demo-task-chat');

    await act(async () => {
      useAppStore.setState({ selectedTaskId: 'demo-transcript' });
      await useChatStore.getState().ensureConversationForCurrentMode();
    });
    expect(useChatStore.getState().selectedConversationId).toBe('demo-transcript-chat');
    expect(conversation.textContent).toContain('Revue produit Luma');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useChatStore.getState().stopSubscriptions();
    await useChatStore.getState().drainSubscriptions();
    useChatStore.setState(chat);
    useAppStore.setState(app);
    useTaskStore.setState(tasks);
    removeTauriRuntimeMock();
  }
});
