import { afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createDemoRuntime } from '../../demo/runtime';
import { changeLanguage } from '../../i18n';
import fr from '../../i18n/locales/fr.json';
import { configurationGetSnapshot, loadScopedTurnConfiguration } from '../../services/configurationClient';
import { readConversationPermission, saveConversationPermission } from '../../services/conversationPermission';
import { dbSetAppSetting } from '../../services/tauriIpc';
import type { ToolRiskLevel } from '../../types';
import { useConfigStore } from '../../stores/useConfigStore';
import { installTauriRuntimeMock, removeTauriRuntimeMock } from '../../test-utils/tauriRuntime';
import { ConversationPermissionDropdown } from './ConversationPermissionDropdown';

const labels = fr.tools.security;
const initial = useConfigStore.getState();
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await changeLanguage('fr');
  const demo = createDemoRuntime();
  installTauriRuntimeMock((command, args) => demo.invoke(command, args));
  useConfigStore.setState({ snapshot: await configurationGetSnapshot() });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  useConfigStore.setState(initial, true);
  removeTauriRuntimeMock();
  await changeLanguage('en');
});

const render = (id: string, disabled = false, activeLevel?: ToolRiskLevel) => act(async () => {
  root.render(<ConversationPermissionDropdown key={id} conversationId={id} disabled={disabled} activeLevel={activeLevel}
    onChange={choice => saveConversationPermission(id, choice)} />);
});
const trigger = () => host.querySelector<HTMLButtonElement>('[data-tour-id="conversation-permissions"] > button')!;
const click = (button: HTMLButtonElement) => act(async () => { button.click(); });
const choose = async (label: string) => {
  await click(trigger());
  const options = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  expect(options.map(option => option.textContent)).toEqual([labels.strict, labels.automatic, labels.yolo]);
  expect(options.filter(option => option.getAttribute('aria-selected') === 'true').map(option => option.textContent))
    .toEqual([trigger().textContent]);
  await click(options.find(option => option.textContent === label)!);
};
const respond = (label: string) => click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
  .find(button => button.textContent === label)!);
const risk = async (mode: 'Chat' | 'Architect', conversationId: string) =>
  (await loadScopedTurnConfiguration({ mode, conversationId, projectIds: [] }))?.riskLevel;

test('keeps choices separate across composers and confirms YOLO before applying it to a turn', async () => {
  await render('blueprint');
  await choose(labels.strict);
  expect(await risk('Architect', 'blueprint')).toBe('strict');
  await render('chat');
  expect(trigger().textContent).toBe(labels.automatic);
  await choose(labels.yolo);
  await respond(fr.common.cancel);
  expect(await readConversationPermission('chat')).toBeNull();
  await choose(labels.yolo);
  await respond(labels.yoloConfirmCta);
  expect(await risk('Chat', 'chat')).toBe('yolo');
  await render('blueprint', true);
  expect(trigger().disabled).toBe(true);
  expect(trigger().textContent).toBe(labels.strict);
  await render('blueprint');
  await choose(labels.automatic);
  expect(await risk('Architect', 'blueprint')).toBe('automatic');
  expect(await risk('Chat', 'chat')).toBe('yolo');
});

test('an explicit choice survives a default change and choosing YOLO needs confirmation', async () => {
  await render('chat');
  await choose(labels.automatic);
  const snapshot = await configurationGetSnapshot();
  snapshot.effective.tools = { riskLevel: 'yolo' };
  act(() => useConfigStore.setState({ snapshot }));
  expect(trigger().textContent).toBe(labels.automatic);
  await choose(labels.yolo);
  expect(await readConversationPermission('chat')).toBe('automatic');
  await respond(labels.yoloConfirmCta);
  expect(await readConversationPermission('chat')).toBe('yolo');
  expect(trigger().textContent).toBe(labels.yolo);
});

test('shows the running turn until completion when the default changes', async () => {
  const snapshot = await configurationGetSnapshot();
  snapshot.effective.tools = { riskLevel: 'yolo' };
  useConfigStore.setState({ snapshot });
  await render('chat', true, 'yolo');
  expect(host.querySelector('[role=status]')).toBeNull();
  const updated = await configurationGetSnapshot();
  updated.effective.tools = { riskLevel: 'strict' };
  act(() => useConfigStore.setState({ snapshot: updated }));
  expect(trigger().disabled).toBe(true);
  expect(trigger().textContent).toBe(labels.yolo);
  expect(host.querySelector('[role=status]')?.textContent).toContain(labels.strict);
  await render('chat');
  expect(trigger().textContent).toBe(labels.strict);
  expect(host.querySelector('[role=status]')).toBeNull();
});

test.each(['{broken', '"unknown"'])('repairs invalid setting %s only on explicit reset to Strict', async valueJson => {
  await dbSetAppSetting({ key: 'assistantPermission:chat', valueJson });
  await render('chat');
  expect(trigger().textContent).toBe(labels.resetStrict);
  await expect(readConversationPermission('chat')).rejects.toThrow();
  await click(trigger());
  expect(await risk('Chat', 'chat')).toBe('strict');
  expect(trigger().textContent).toBe(labels.strict);
  await choose(labels.automatic);
  expect(await readConversationPermission('chat')).toBe('automatic');
});

test('a transient read failure only offers retry and preserves the saved choice', async () => {
  let offline = true;
  installTauriRuntimeMock(async command => {
    if (command !== 'db_get_app_setting') throw new Error('unexpected write');
    if (offline) throw new Error('offline');
    return { value_json: '"strict"' };
  });
  await render('chat');
  expect(trigger().textContent).toBe(fr.common.retry);
  offline = false;
  await click(trigger());
  expect(trigger().textContent).toBe(labels.strict);
});

test('legacy choices resolve to automatic and keep their explicit scope', async () => {
  await dbSetAppSetting({ key: 'assistantPermission:blueprint', valueJson: '"balanced"' });
  await render('blueprint');
  expect(await readConversationPermission('blueprint')).toBe('automatic');
  expect(trigger().textContent).toBe(labels.automatic);
  expect(await risk('Architect', 'blueprint')).toBe('automatic');
  expect(await risk('Chat', 'other')).toBe('automatic');
});
