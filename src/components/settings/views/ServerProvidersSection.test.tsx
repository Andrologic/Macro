import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import fr from '../../../i18n/locales/fr.json';
import { ServerProviders } from '../../../services/macroPilot/serverProviders';
import { syntheticProviders } from '../../../services/macroPilot/serverProviders.testSupport';
import { byText, click, createHost, fillField, flush } from '../../architect/architectLibrary.testSupport';
import { ServerProvidersSection } from './ServerProvidersSection';

const KEY = 'synthetic-key-first-0001';
let view: ReturnType<typeof createHost> | undefined;
afterEach(() => { view?.unmount(); view = undefined; });

async function open(change: (server: ReturnType<typeof syntheticProviders>) => void = () => {}) {
  const server = syntheticProviders();
  change(server);
  const service = new ServerProviders(server.port, () => server.test.now);
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  const current = view = createHost();
  await current.render(<I18nextProvider i18n={i18n}><ServerProvidersSection service={service} /></I18nextProvider>);
  await flush();
  const { host } = current;
  const field = (label: string) => [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!.querySelector('input, textarea')!;
  const press = async (label: string, scope: ParentNode = host) => { await click(byText('button', label, scope)); await flush(); };
  const add = async (alias: string, key: string) => {
    await press('Ajouter un fournisseur');
    await fillField(field('Nom court'), alias);
    await fillField(field('Adresse HTTPS'), `https://${alias}.example.test/v1`);
    await fillField(field('Identifiants des modèles'), 'model-a\nmodel-b');
    await fillField(field('Clé d’API'), key);
    await press('Enregistrer');
  };
  return { ...server, service, host, field, press, add };
}

it('configures two providers and the default model, without keeping a key on the page', async () => {
  const { host, add, vault, settings } = await open();
  expect(host.textContent).toContain('Aucun fournisseur');
  await add('first', KEY);
  await add('second', 'synthetic-key-second-0002');
  expect(host.textContent).toContain(fr.settings.server.providers.configured);
  expect([...vault.values()]).toEqual([KEY, 'synthetic-key-second-0002']);
  expect(host.querySelector('form')).toBeNull();
  expect(host.innerHTML).not.toContain('synthetic-key');
  const select = host.querySelector('select')!;
  expect([...select.options].map(option => option.value)).toEqual(['first/model-a', 'first/model-b', 'second/model-a', 'second/model-b']);
  await act(async () => {
    select.value = 'second/model-b';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
  expect(settings.default_model).toBe('second/model-b');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Modifications enregistrées sur le serveur.');
});

it('empties the key field even when the outcome is unknown, and keeps the rest of the form', async () => {
  const { host, add, field, test } = await open();
  test.before = ({ operation }) => { if (operation === 'providers.configure') throw new Error(KEY); };
  await add('first', KEY);
  const key = field('Clé d’API') as HTMLInputElement;
  expect([key.type, key.value]).toEqual(['password', '']);
  expect((field('Nom court') as HTMLInputElement).value).toBe('first');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Le résultat est inconnu');
  expect(host.innerHTML).not.toContain('synthetic-key');
});

it('replaces a key, then disables the provider after a confirmation', async () => {
  const { host, add, field, press, vault, writes } = await open();
  await add('first', KEY);
  await press('Remplacer la clé');
  await fillField(field('Nouvelle clé'), 'clé invalide');
  await press('Enregistrer dans le coffre');
  expect(host.textContent).toContain('Saisissez une clé sans espace');
  await fillField(field('Nouvelle clé'), 'synthetic-key-renewed-0003');
  await press('Enregistrer dans le coffre');
  expect([...vault.values()]).toEqual(['synthetic-key-renewed-0003']);
  const count = writes().length;
  await press('Désactiver');
  expect(writes()).toHaveLength(count);
  await press('Confirmer · Désactiver');
  expect(vault.size).toBe(0);
  expect(host.textContent).toContain('first · Désactivé');
  expect(host.textContent).toContain('Le fournisseur du modèle par défaut est désactivé');
  expect(byText('button', 'Reconnecter', host)).toBeDefined();
});

it('explains why a server or a device cannot manage providers', async () => {
  const { host, sent } = await open(({ port }) => { port.permissions = ['server.read']; });
  expect(host.textContent).toContain('Cet appareil n’est pas autorisé');
  expect(host.querySelector('button')).toBeNull();
  expect(sent).toHaveLength(0);
});

it('suggests editable provider defaults without moving a key to another destination', async () => {
  const { host, field, press, writes } = await open();
  await press('Ajouter un fournisseur');
  const protocol = host.querySelector('select')!;
  const select = (value: string) => act(async () => {
    protocol.value = value;
    protocol.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const value = (label: string) => (field(label) as HTMLInputElement).value;
  expect(value('Nom court')).toBe('openai');
  expect(value('Adresse HTTPS')).toBe('https://api.openai.com/v1');
  await fillField(field('Clé d’API'), KEY);
  await select('anthropic-messages');
  expect(value('Nom court')).toBe('anthropic');
  expect(value('Adresse HTTPS')).toBe('https://api.anthropic.com');
  expect(value('Clé d’API')).toBe('');
  await fillField(field('Nom court'), 'local');
  await fillField(field('Adresse HTTPS'), 'https://custom.example.test/v1');
  await select('chat-completions');
  expect(value('Nom court')).toBe('local');
  expect(value('Adresse HTTPS')).toBe('https://custom.example.test/v1');
  expect(writes()).toHaveLength(0);
});
