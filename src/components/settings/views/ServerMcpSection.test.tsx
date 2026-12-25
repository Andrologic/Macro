import { expect, it } from 'bun:test';
import { act } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import fr from '../../../i18n/locales/fr.json';
import { ServerMcp } from '../../../services/macroPilot/serverMcp';
import { declaration, syntheticMcpServer } from '../../../services/macroPilot/serverMcp.testSupport';
import type { McpConnection, McpPublicationSource } from '../../../services/macroPilot/serverMcpDeclarations';
import { byText, click, createHost, flush } from '../../architect/architectLibrary.testSupport';
import { ServerMcpSection } from './ServerMcpSection';

const SECRET = 'private-test-value';
const service = { server: 'orders', destination: declaration.destination, issue: null, declaration };
const publications: McpPublicationSource = {
  systems: async () => [{ name: 'Rapports', version: { blueprintId: 'system-test', number: 2 } }],
  services: async () => [service, { server: 'crm', destination: 'https://crm.example.com/mcp', issue: 'tools', declaration: null }],
};

async function setup(initial: McpConnection[] = [], source = publications) {
  const server = syntheticMcpServer(initial);
  const mcp = new ServerMcp(server.port, source, () => server.test.now, async () => {});
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  const view = createHost();
  const render = () => view.render(<I18nextProvider i18n={i18n}><ServerMcpSection service={mcp} /></I18nextProvider>);
  return { ...server, ...view, mcp, show: async () => { await render(); await flush(); } };
}
const pick = async (host: HTMLElement, index: number, value: string) => {
  const select = host.querySelectorAll('select')[index];
  await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await flush();
};
const secretField = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type=password]')!;

it('connects a service of a saved version with only a check and its secret', async () => {
  const view = await setup();
  try {
    await view.show();
    expect(view.host.textContent).toContain('Aucun service MCP n’est connecté.');
    await click(byText('button', 'Connecter un service'));
    await flush();
    await pick(view.host, 0, 'system-test@2');
    await pick(view.host, 1, 'crm');
    expect(view.host.textContent).toContain('nommer exactement chaque outil');
    await pick(view.host, 1, 'orders');
    expect(view.host.textContent).toContain(declaration.destination);
    expect(view.host.textContent).toContain('read-orders');
    secretField(view.host).value = SECRET;
    await click(byText('button', 'Enregistrer dans le coffre'));
    expect(view.host.textContent).toContain('Vérifiez ces outils et confirmez');
    expect(view.changes()).toEqual([]);
    await click(view.host.querySelector('input[type=checkbox]'));
    await click(byText('button', 'Enregistrer dans le coffre'));
    await flush();
    expect(view.changes()[0].body).toMatchObject({ expected_generation: 0, declaration, secret: SECRET });
    expect(view.host.textContent).toContain('orders · Accès actif');
    expect(view.host.textContent).toContain('Modification confirmée par le serveur.');
    expect(view.host.innerHTML + JSON.stringify(view.mcp.snapshot())).not.toContain(SECRET);
    expect(view.host.querySelector('form')).toBeNull();
  } finally { view.unmount(); }
});

it('clears the secret even if the outcome is unknown, and confirms before revoking', async () => {
  const view = await setup([{ connection_id: 'mcp_orders-1', generation: 3, state: 'active', declaration }]);
  try {
    await view.show();
    await click(byText('button', 'Renouveler'));
    const field = secretField(view.host);
    field.value = SECRET;
    view.test.before = ({ operation }) => { if (operation !== 'connections.read') throw new Error(SECRET); return undefined; };
    await click(byText('button', 'Enregistrer dans le coffre'));
    await flush();
    expect(field.value).toBe('');
    expect(view.host.textContent).toContain('réessayez avec le même secret');
    expect(view.host.innerHTML).not.toContain(SECRET);
    view.test.before = undefined;
    await click(byText('button', 'Annuler'));
    const count = view.changes().length;
    await click(byText('button', 'Révoquer'));
    expect(view.changes()).toHaveLength(count);
    await click(byText('button', 'Confirmer · Révoquer'));
    await flush();
    expect(view.host.textContent).toContain('Accès révoqué');
    expect(byText('button', 'Révoquer')).toBeUndefined();
  } finally { view.unmount(); }
});

it('sends nothing without the right to manage connections', async () => {
  const view = await setup();
  view.test.permissions = ['server.read'];
  try {
    await view.show();
    expect(view.host.textContent).toContain('n’a pas le droit de gérer les connexions');
    expect(view.sent).toEqual([]);
  } finally { view.unmount(); }
});

it('offers no secret field for a service without a key', async () => {
  const keyless = { ...declaration, secret_name: null, delivery: { kind: 'none' as const } };
  const view = await setup([{ connection_id: 'mcp_public-1', generation: 1, state: 'revoked', declaration: keyless }]);
  try {
    await view.show();
    await click(byText('button', 'Connecter'));
    await flush();
    expect(view.changes()[0].body).toMatchObject({ expected_generation: 1, declaration: keyless, secret: null });
    expect(view.host.textContent).toContain('Accès actif');
    expect(byText('button', 'Renouveler')).toBeUndefined();
    expect(byText('button', 'Révoquer')).toBeDefined();
  } finally { view.unmount(); }
});
