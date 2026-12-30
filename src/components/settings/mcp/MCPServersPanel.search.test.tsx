import { afterEach, describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { MCPServer } from '../../../types';
import { installReactI18nextMock } from '../../../test-utils/reactI18nextMock';
import { fillField } from '../../architect/architectLibrary.testSupport';
import { SettingsSearchProvider } from '../search/SettingsSearch';

installReactI18nextMock();
const { MCPServersPanel } = await import('./MCPServersPanel');

const server: MCPServer = {
  id: 'notes', name: 'Notebook', category: 'other', status: 'online', icon: 'server', description: '',
  tools: [
    { id: 'read', serverId: 'notes', name: 'read_note', description: 'Retrieve a résumé' },
    { id: 'write', serverId: 'notes', name: 'write_note' },
  ],
};
const noop = async () => {};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function openCatalog(searchQuery: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(
    <SettingsSearchProvider>
      <MCPServersPanel
        servers={[server, { ...server, id: 'other', name: 'Other', tools: [] }]}
        onToggleServer={noop} onUpsertServer={noop} onRemoveServer={noop}
        onRefreshServerTools={noop} onAuthorizeServer={noop} onLogoutServer={noop}
        onStoreOAuthClientSecret={async () => ''} onDeleteOAuthClientSecret={noop} />
    </SettingsSearchProvider>
  ));
  await fillField(container.querySelector<HTMLInputElement>('input')!, searchQuery);
  expect(container.querySelector('li[aria-label="Other"]')).toBeNull();
  const button = container.querySelector<HTMLButtonElement>('li[aria-label="Notebook"] button[aria-haspopup="dialog"]')!;
  await act(async () => button.click());
  return document.querySelector<HTMLElement>('[role="dialog"]')!;
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('MCP catalog search', () => {
  it.each(['resume', 'read_note'])('carries a matching tool query into a small catalog and allows clearing it (%s)', async query => {
    const dialog = await openCatalog(query);
    expect(dialog.querySelector('input')?.value).toBe(query);
    expect(dialog.textContent).toContain('read_note');
    expect(dialog.textContent).not.toContain('write_note');
    await act(async () => dialog.querySelector<HTMLButtonElement>('input + button')!.click());
    expect(dialog.textContent).toContain('write_note');
  });

  it('shows all tools for a server-only match', async () => {
    const dialog = await openCatalog('Notebook');
    expect(dialog.textContent).toContain('read_note');
    expect(dialog.textContent).toContain('write_note');
  });
});
