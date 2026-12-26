import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { validUserSkillFolder } from './skillFolders';

let persisted: unknown;
const onChanged = mock(async () => undefined);
const patchConfigTopLevelMock = mock(async (
  _kind: string,
  _scope: unknown,
  key: string,
  update: unknown,
) => {
  persisted = typeof update === 'function'
    ? update(key === 'conventionalRoots' ? { agents: true } : {})
    : update;
  return {};
});

mock.module('../../../stores/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector({
    snapshot: {
      effective: {
        skills: {
          roots: { team: { path: '${home}/team', enabled: false, priority: 12 } },
          installDestinations: {
            'global-default': { scope: 'user', path: '${home}/.agents/skills' },
            'project-default': { scope: 'project', path: '.agents/skills' },
            archive: { scope: 'user', path: '${home}/archive' },
            shared: { scope: 'user', path: '${home}/team' },
          },
          defaultGlobalDestination: 'global-default',
          defaultProjectDestination: 'project-default',
          conventionalRoots: {
            agents: true,
            codex: false,
            opencode: true,
            claude: true,
          },
        },
      },
      projectEffective: {},
    },
  }),
}));

mock.module('../../../services/configDocuments', () => ({
  patchConfigTopLevel: patchConfigTopLevelMock,
}));

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}));

mock.module('../../ui/toastService', () => ({
  notify: { error: mock(() => undefined) },
}));

let importCounter = 0;

const enterText = async (input: HTMLInputElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('SkillSourcesPanel', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    container?.remove();
    mock.restore();
  });

  beforeEach(async () => {
    persisted = undefined;
    onChanged.mockClear();
    patchConfigTopLevelMock.mockClear();
    importCounter += 1;
    const { SkillSourcesPanel } = await import(
      `./SkillSourcesPanel.tsx?inherited-sources=${importCounter}`
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<SkillSourcesPanel onChanged={onChanged} />);
    });
  });

  it('preserves inherited source choices when writing the first sparse override', async () => {
    const source = container!.querySelector<HTMLButtonElement>('[role=switch][aria-label=OpenCode]')!;

    await act(async () => {
      source.click();
      await Promise.resolve();
    });

    expect(persisted).toEqual({
      agents: true,
      codex: false,
      opencode: false,
      claude: true,
    });
  });

  it('saves an edited path only on submit, preserving priority and activation', async () => {
    const edit = container!.querySelector<HTMLButtonElement>('[role=group][aria-label=team] button[title=Edit]')!;
    await act(async () => edit.click());
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    const path = dialog.querySelector<HTMLInputElement>('#skill-folder-path')!;
    expect(path.value).toBe('~/team');
    await enterText(path, '~/new');
    await act(async () => { path.dispatchEvent(new Event('focusout', { bubbles: true })); });
    expect(patchConfigTopLevelMock).not.toHaveBeenCalled();
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
    expect(persisted).toMatchObject({ team: { path: '${home}/new', enabled: false, priority: 12 } });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it('allows correcting a duplicate name without changing the existing destination', async () => {
    const add = container!.querySelector<HTMLButtonElement>('[aria-label="Add an installation folder"]')!;
    await act(async () => add.click());
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    const name = dialog.querySelector<HTMLInputElement>('input')!;
    await enterText(name, 'global-default');
    await enterText(dialog.querySelector<HTMLInputElement>('#skill-folder-path')!, '~/new');
    const submit = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('already in use');
    expect(submit.disabled).toBe(true);
    await enterText(name, 'personal');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(persisted).toMatchObject({
      'global-default': { path: '${home}/.agents/skills' },
      'project-default': { scope: 'project', path: '.agents/skills' },
      personal: { path: '${home}/new', scope: 'user' },
    });
  });

  it('hides project settings and protects the default installation folder', async () => {
    const [user] = container!.querySelectorAll('select');
    expect(container!.querySelectorAll('select')).toHaveLength(1);
    expect([...user.options].map(option => option.value)).toEqual(['', 'global-default', 'archive', 'shared']);
    expect(container!.querySelector('[aria-label="project-default"]')).toBeNull();
    const edit = container!.querySelector<HTMLButtonElement>('[aria-label="global-default"] button[title=Edit]')!;
    await act(async () => edit.click());
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.querySelector('select')).toBeNull();
    expect(dialog.textContent).not.toContain('Remove folder');
    for (const invalid of ['skills', '~', '../outside', '${projectRoot}/skills', '${unknown}/skills']) {
      await enterText(dialog.querySelector<HTMLInputElement>('#skill-folder-path')!, invalid);
      expect(dialog.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    }
    expect(patchConfigTopLevelMock).not.toHaveBeenCalled();
  });

  it('offers to add an unlinked folder but requires a non-reserved source name', async () => {
    const link = container!.querySelector<HTMLButtonElement>('[aria-label=archive] button')!;
    expect(link.textContent).toContain('Add to sources');
    await act(async () => link.click());
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.querySelector<HTMLInputElement>('#skill-folder-path')!.value).toBe('~/archive');
    const name = dialog.querySelector<HTMLInputElement>('input')!;
    expect(name.value).toBe('archive');
    expect(name.disabled).toBe(false);
    const submit = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
    for (const reserved of ['agents', 'codex', 'claude', 'opencode', 'opencode-config-skill', 'opencode-skills']) {
      await enterText(name, reserved);
      expect(submit.disabled).toBe(true);
    }
    await enterText(name, 'archive');
    expect(patchConfigTopLevelMock).not.toHaveBeenCalled();
    await act(async () => submit.click());
    expect(persisted).toMatchObject({ archive: { path: '${home}/archive', enabled: true } });
  });

  it('re-enables the existing source instead of duplicating its path', async () => {
    const enable = container!.querySelector<HTMLButtonElement>('[aria-label=shared] button')!;
    expect(enable.textContent).toContain('Enable source');
    await act(async () => enable.click());
    expect(persisted).toEqual({ team: { path: '${home}/team', enabled: true, priority: 12 } });
  });

  it('accepts only user paths that resolve on the selected platform', () => {
    expect(validUserSkillFolder('~/skills', false)).toBe(true);
    expect(validUserSkillFolder('${configDir}/skills', true)).toBe(true);
    expect(validUserSkillFolder('/opt/skills', false)).toBe(true);
    expect(validUserSkillFolder('C:\\skills', true)).toBe(true);
    expect(validUserSkillFolder('C:relative', true)).toBe(false);
    expect(validUserSkillFolder('C:\\skills', false)).toBe(false);
    expect(validUserSkillFolder('\\\\server\\shared\\skills', true)).toBe(true);
  });
});
