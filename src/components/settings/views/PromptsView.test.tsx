import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installReactI18nextMock } from '../../../test-utils/reactI18nextMock';
import type { PromptPreferenceKey } from '../../../services/preferences';

installReactI18nextMock();
const preferences = await import('../../../services/preferences');
const { getDefaultPromptForPreferenceKey, PROMPT_PREFERENCE_KEYS } = preferences;
const stored: Partial<Record<PromptPreferenceKey, string>> = {
  promptChat: 'Saved chat prompt',
  promptPlanExplorer: 'Saved planning prompt',
};
const savePrompts = mock(async (_changes: Partial<Record<PromptPreferenceKey, string>>) => {});
mock.module('../../../services/preferences', () => ({
  ...preferences,
  loadPersistedPreference: async (key: PromptPreferenceKey) => stored[key],
  savePromptPreferences: savePrompts,
}));
const { PromptsView } = await import('./PromptsView');

describe('PromptsView', () => {
  let container: HTMLDivElement;
  let root: Root;
  const field = (key: PromptPreferenceKey) => container.querySelector<HTMLTextAreaElement>(`#${key}`)!;
  const button = (label: string) => [...container.querySelectorAll('button')].find(el => el.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const edit = (key: PromptPreferenceKey, value: string) => act(async () => {
    const input = field(key);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  beforeEach(async () => {
    savePrompts.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<PromptsView />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('groups the real prompt editors by mode and shows both Architect fields immediately', async () => {
    const editorKeys = () => [...container.querySelectorAll('textarea')].map(field => field.id);
    expect(editorKeys()).toEqual(['promptArchitect', 'promptPlanExplorer']);
    expect(field('promptArchitect').value).toBe(getDefaultPromptForPreferenceKey('promptArchitect'));
    expect(field('promptPlanExplorer').value).toBe(stored.promptPlanExplorer!);
    expect(field('promptPlanExplorer').closest('details')).toBeNull();
    const architect = editorKeys();
    await click('Chat');
    expect(editorKeys()).toEqual(['promptChat']);
    expect(field('promptChat').value).toBe(stored.promptChat!);
    expect([...architect, ...editorKeys()].sort()).toEqual([...PROMPT_PREFERENCE_KEYS].sort());
  });

  it('restores a single prompt without overwriting the other stored prompts', async () => {
    expect(button('Save Changes').disabled).toBe(true);
    await click('Restore');
    const original = getDefaultPromptForPreferenceKey('promptPlanExplorer');
    expect(field('promptPlanExplorer').value).toBe(original);
    expect(savePrompts).not.toHaveBeenCalled();
    await click('Save Changes');
    expect(savePrompts).toHaveBeenCalledWith({ promptPlanExplorer: original });
    expect(button('Saved').disabled).toBe(true);
  });

  it('keeps unsaved changes visible across tabs and saves both modes together, including empty prompts', async () => {
    await edit('promptArchitect', 'Custom instructions');
    await click('Chat');
    expect(button('Architect').querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
    await edit('promptChat', '');
    await click('Architect');
    expect(field('promptArchitect').value).toBe('Custom instructions');
    expect(button('Chat').querySelector('[aria-label="Unsaved changes"]')).not.toBeNull();
    await click('Save Changes');
    expect(savePrompts).toHaveBeenCalledTimes(1);
    expect(savePrompts).toHaveBeenCalledWith({ promptArchitect: 'Custom instructions', promptChat: '' });
    expect(container.querySelector('[aria-label="Unsaved changes"]')).toBeNull();
  });

  it('can cancel a global restore and recover the saved values of both modes', async () => {
    await click('Restore all prompts');
    expect(field('promptPlanExplorer').value).toBe(getDefaultPromptForPreferenceKey('promptPlanExplorer'));
    await click('Chat');
    expect(field('promptChat').value).toBe(getDefaultPromptForPreferenceKey('promptChat'));
    await click('Cancel');
    expect(field('promptChat').value).toBe(stored.promptChat!);
    await click('Architect');
    expect(field('promptPlanExplorer').value).toBe(stored.promptPlanExplorer!);
    expect(button('Save Changes').disabled).toBe(true);
    expect(savePrompts).not.toHaveBeenCalled();
  });
});
