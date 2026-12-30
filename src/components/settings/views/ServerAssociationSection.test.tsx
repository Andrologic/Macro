import { describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import fr from '../../../i18n/locales/fr.json';
import type { GuestAccess, McpConnection, ServerAccessPort } from '../../../services/macroPilot/serverAccess';
import { byText, click, createHost, fillField } from '../../architect/architectLibrary.testSupport';
import { ServerAssociation, type ServerAssociationPort } from '../../../services/macroPilot/serverAssociation';
import { ServerAssociationSection } from './ServerAssociationSection';
import { macroServerContract } from '../../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import offer from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-read.json';
import confirmation from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-association-confirm.json';
import applied from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json';
import expired from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/error-association-expired.json';
import rights from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-rights-read.json';
import capabilities from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json';
import invited from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-invited.json';

function setup(...responses: (Wire | null)[]) {
  let now = Date.parse('2026-01-10T07:01:00Z');
  const scope = { ...applied.result.receipt.actor, relayOrigin: 'https://relay.example' };
  const link = { association_id: offer.result.offer.association_id, offer_sha256: offer.result.offer_sha256 };
  const prepareConfirmation = mock(async () => confirmation);
  const exchange = mock(async (request: Wire) => {
    const next = responses.shift();
    if (!next) throw new Error('disconnected');
    return { ...next, request_id: request.request_id };
  });
  const port: ServerAssociationPort = { scope, link, contract: macroServerContract, prepareConfirmation, exchange };
  const service = new ServerAssociation(port, () => now);
  return { service, port, scope, link, exchange, prepareConfirmation, expire: () => { now = Date.parse(offer.result.offer.expires_at); } };
}

describe('Macro Server association', () => {
  it('shows how to get a new link after expiry without confirming the old one', async () => {
    const { service, exchange, expire } = setup(offer);
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
    const view = createHost();
    try {
      await service.open();
      await view.render(<I18nextProvider i18n={i18n}><ServerAssociationSection service={service} /></I18nextProvider>);
      expire();
      await act(async () => service.expire());
      expect(view.host.textContent).toContain('sudo macro-server-setup start');
      expect(view.host.textContent).not.toContain(offer.result.offer_sha256);
      expect(exchange).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); }
  });

  it('reviews the machine before sending the confirmation and refreshes current rights', async () => {
    const { service, exchange, expire } = setup(offer, applied, rights, capabilities, null);
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
    const node = document.createElement('div');
    const root = createRoot(node);
    const click = async (label: string) => {
      const button = Array.from(node.querySelectorAll('button')).find(item => item.textContent === label);
      await act(async () => button!.click());
    };
    try {
      await act(async () => root.render(<I18nextProvider i18n={i18n}><ServerAssociationSection service={service} /></I18nextProvider>));
      await click('Vérifier le serveur');
      expect(node.textContent).toContain('Serveur atelier');
      expect(node.textContent).toContain(offer.result.offer_sha256);
      expect(exchange).toHaveBeenCalledTimes(1);
      await click('Associer ce serveur');
      const details = node.querySelector('details')!;
      expect(details.open).toBe(false);
      expect(details.textContent).toContain('instance-alice-01');
      expect(details.textContent).toContain('macro-server-publication-1');
      expect(node.textContent).not.toContain(confirmation.body.confirmation_hmac);
      expect(exchange.mock.calls.map(([r]) => r.operation)).toEqual(['association.read', 'association.confirm', 'rights.read', 'capabilities.read']);
      expire();
      await act(async () => service.expire());
      expect(node.textContent).not.toContain('macro-server-publication-1');
      await click('Actualiser');
      expect(node.textContent).toContain('Serveur injoignable');
      expect(node.textContent).toContain(fr.settings.server.lastRead);
      expect(node.textContent).toContain(new Date(capabilities.result.observed_at).toLocaleString(i18n.language));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('explains restricted access and keeps the technical permission in the server details', async () => {
    const { service } = setup(offer, applied, { ...rights, result: { ...rights.result, permissions: ['runs.read'] } });
    const i18n = createInstance();
    await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
    const view = createHost();
    try {
      await service.open();
      await service.confirm();
      await view.render(<I18nextProvider i18n={i18n}><ServerAssociationSection service={service} /></I18nextProvider>);
      expect(view.host.querySelector('[role="status"]')?.textContent).toBe(fr.settings.server.restricted);
      expect(view.host.querySelector('details code')?.textContent).toBe('server.read');
      expect(view.host.querySelector('details')?.open).toBe(false);
    } finally { view.unmount(); }
  });

  it('replays the exact confirmation after loss and expiry without trusting the original rights', async () => {
    const revoked = { ...rights, result: { ...rights.result, generation: 2, state: 'revoked', permissions: [] } };
    const { service, expire, prepareConfirmation, exchange } = setup(offer, null, { ...applied, result: { ...applied.result, replayed: true } }, revoked);
    await service.open();
    await service.confirm();
    expect(service.snapshot().phase).toBe('recover');
    expire();
    await service.confirm();
    expect(prepareConfirmation).toHaveBeenCalledTimes(1);
    expect(exchange.mock.calls[2][0]).toBe(exchange.mock.calls[1][0]);
    expect(service.snapshot().phase).toBe('denied');
    expect(exchange).toHaveBeenCalledTimes(4);
  });

  it('blocks a first confirmation at expiry and handles relay expiry', async () => {
    const local = setup(offer);
    await local.service.open();
    local.expire();
    await local.service.confirm();
    expect(local.service.snapshot().phase).toBe('expired');
    expect(local.prepareConfirmation).not.toHaveBeenCalled();
    const remote = setup(offer, expired);
    await remote.service.open();
    await remote.service.confirm();
    expect(remote.service.snapshot().phase).toBe('expired');
  });

  it('recovers after a malformed reply or an ahead-of-clock receipt without rebuilding the confirmation', async () => {
    const ahead = structuredClone(applied);
    ahead.result.receipt.recorded_at = '2026-01-10T07:01:01Z';
    ahead.result.receipt.completed_at = '2026-01-10T07:01:02Z';
    const { service, prepareConfirmation } = setup(offer, {}, ahead, applied, rights, capabilities);
    await service.open();
    for (let attempt = 0; attempt < 2; attempt++) {
      await service.confirm();
      expect(service.snapshot().phase).toBe('recover');
    }
    await service.confirm();
    expect(service.snapshot().phase).toBe('online');
    expect(prepareConfirmation).toHaveBeenCalledTimes(1);
  });

  it('does not present a permanent refusal as an outage', async () => {
    const { service } = setup({ ...expired, operation: 'association.read', code: 'not_found' });
    await service.open();
    expect(service.snapshot().phase).toBe('invalid');
  });

  it('rejects a receipt bound to another machine before reading rights', async () => {
    const other = structuredClone(applied);
    other.result.receipt.result.binding.machine_id = 'machine-other';
    const { service, exchange } = setup(offer, other);
    await service.open();
    await service.confirm();
    expect(service.snapshot().phase).toBe('invalid');
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  it('rejects a different fingerprint, device or relay', async () => {
    const { service, scope, link } = setup(offer);
    expect(service.matches({ ...scope, relayOrigin: 'https://other.example' })).toBe(false);
    expect(service.matches({ ...scope, device_id: 'other' })).toBe(false);
    link.offer_sha256 = '0'.repeat(64);
    await service.open();
    expect(service.snapshot().phase).toBe('invalid');
  });
});

async function accessView(access: Partial<ServerAccessPort>, admin = false, report = capabilities) {
  const grant = structuredClone(rights);
  if (admin) grant.result.permissions.push('invitations.manage');
  const { port, service, scope, expire } = setup(offer, applied, grant, report);
  port.access = {
    scope: { ...scope, instance_id: rights.instance_id, space_id: offer.result.offer.space.space_id, rights_generation: 1 },
    isCurrent: () => true, ...access,
  };
  await service.open();
  await service.confirm();
  const view = createHost();
  const i18n = createInstance();
  await i18n.init({ lng: 'fr', resources: { fr: { translation: fr } } });
  await view.render(<I18nextProvider i18n={i18n}><ServerAssociationSection service={service} /></I18nextProvider>);
  return { ...view, service, expire };
}

const connection: McpConnection = {
  connection_id: 'catalogue', binding_sha256: 'c'.repeat(64), destination: 'https://catalogue.example/mcp',
  permissions: ['catalogue.read'], generation: 3, state: 'active', pending: false, authentication: 'secret', secret_names: ['API_KEY', 'TENANT'],
};

it('submits the secret only to the scoped vault, clears it on failure and never replays it on refresh', async () => {
  const connect = mock(async () => { throw new Error('private-test-value'); });
  const revoke = mock(async () => {});
  const mcp = { list: async () => [connection], connect, revoke };
  const view = await accessView({ mcp });
  const refresh = () => click(byText('button', 'Connexions MCP HTTP · Actualiser'));
  try {
    await refresh();
    expect(view.host.textContent).toContain(connection.destination);
    expect(view.host.textContent).toContain('catalogue.read');
    await click(byText('button', 'Renouveler'));
    const field = view.host.querySelector<HTMLInputElement>('input[type=password]')!;
    field.value = 'private-test-value';
    await click(byText('button', 'Enregistrer dans le coffre'));
    expect(connect).not.toHaveBeenCalled();
    const tenant = view.host.querySelectorAll<HTMLInputElement>('input[type=password]')[1];
    tenant.value = 'private-tenant';
    await click(byText('button', 'Enregistrer dans le coffre'));
    expect(field.value).toBe('');
    expect(tenant.value).toBe('');
    expect(connect).toHaveBeenCalledWith(connection, { API_KEY: 'private-test-value', TENANT: 'private-tenant' });
    expect(view.host.textContent).toContain('État non vérifié');
    expect(view.host.innerHTML + JSON.stringify(view.service.snapshot())).not.toContain('private-test-value');
    await refresh();
    expect(connect).toHaveBeenCalledTimes(1);
    await click(byText('button', 'Révoquer'));
    await click(byText('button', 'Confirmer · Révoquer'));
    expect(revoke).toHaveBeenCalledWith(connection);
    view.expire();
    await refresh();
    expect(view.host.textContent).not.toContain(connection.destination);
  } finally { view.unmount(); }
});

it('only exposes administration with both the machine adapter and current permission', async () => {
  const invitations = { canManage: () => true, list: mock(async () => []), invite: mock(async () => {}) };
  const view = await accessView({ invitations });
  try {
    expect(view.host.textContent).not.toContain('Accès invités');
    expect(invitations.list).not.toHaveBeenCalled();
  } finally { view.unmount(); }
});

it('invites by account, cancels and waits for target confirmation of individual removal', async () => {
  let state: GuestAccess['state'] = 'active';
  const remove = mock(async () => { state = 'removing'; });
  const cancel = mock(async () => {});
  const invite = mock(async () => {});
  const list = async (): Promise<GuestAccess[]> => [
    { account_id: 'account-b', state: 'invited', cancel },
    { account_id: 'account-c', state, remove },
    { account_id: 'account-d', state: 'expired', cancel },
  ];
  const view = await accessView({ invitations: { canManage: () => true, list, invite } }, true);
  try {
    await click(byText('button', 'Accès invités · Actualiser'));
    await fillField(view.host.querySelector('input')!, ' account-b ');
    await click(byText('button', 'Autoriser un compte'));
    expect(invite).toHaveBeenCalledWith('account-b');
    await click(byText('button', 'Annuler l’invitation'));
    await click(byText('button', 'Confirmer · Annuler l’invitation'));
    expect(cancel).toHaveBeenCalledTimes(1);
    await click(byText('button', 'Retirer l’accès'));
    expect(remove).not.toHaveBeenCalled();
    await click(byText('button', 'Confirmer · Retirer l’accès'));
    await act(async () => view.service.refresh());
    expect(view.service.snapshot().phase).toBe('offline');
    expect(view.host.textContent).toContain('Retrait en attente');
    expect(view.host.textContent).not.toContain('Accès retiré');
    expect(byText('button', 'Retirer l’accès')).toBeUndefined();
    state = 'removed';
    await click(byText('button', 'Accès invités · Actualiser'));
    expect(view.host.textContent).toContain('Accès retiré');
    expect(remove).toHaveBeenCalledTimes(1);
  } finally { view.unmount(); }
});

it('rechecks a confirmed guest binding and isolates its connections from administration and other spaces', async () => {
  const { scope, exchange } = setup(
    { ...rights, result: { ...rights.result, permissions: [...rights.result.permissions, 'invitations.manage'] } },
    invited,
  );
  const binding = { ...applied.result.receipt.result.binding, usage: 'invited' };
  const access = {
    scope: { ...scope, instance_id: binding.instance_id, space_id: binding.space_id, rights_generation: 1 },
    isCurrent: () => true,
    mcp: { list: async () => [connection], connect: async () => {}, revoke: async () => {} },
    invitations: { canManage: () => true, list: async () => [], invite: async () => {} },
  };
  const confirmed = { scope, exchange, contract: macroServerContract, access, binding, machine: offer.result.offer.machine };
  const service = new ServerAssociation(confirmed, () => Date.parse('2026-01-10T07:01:00Z'));
  expect(new ServerAssociation({ ...confirmed, binding: { ...binding, account_id: 'other' } }).snapshot().phase).toBe('invalid');
  await service.refresh();
  const state = service.snapshot();
  if (state.phase !== 'online') throw new Error(state.phase);
  expect(service.invitations()).toBeUndefined();
  expect(state.access.mcp?.current()).toBe(true);
  access.scope.space_id = 'space-other';
  expect(state.access.mcp?.current()).toBe(false);
  expect(exchange.mock.calls.map(([r]) => r.operation)).toEqual(['rights.read', 'capabilities.read']);
});

it('keeps existing grants manageable offline without allowing new invitations', async () => {
  const remove = mock(async () => {});
  const view = await accessView({ invitations: {
    canManage: () => true,
    list: async () => [{ account_id: 'account-c', state: 'active', remove },
      { account_id: 'account-d', state: 'cancelling' }],
  } }, true);
  try {
    await act(async () => view.service.refresh());
    expect(view.service.snapshot().phase).toBe('offline');
    await click(byText('button', 'Accès invités · Actualiser'));
    expect(view.host.textContent).toContain('Annulation en attente');
    expect(byText('button', 'Autoriser un compte')).toBeUndefined();
    await click(byText('button', 'Retirer l’accès'));
    await click(byText('button', 'Confirmer · Retirer l’accès'));
    expect(remove).toHaveBeenCalledTimes(1);
  } finally { view.unmount(); }
});

it('allows revocation while remote MCP is unavailable', async () => {
  const report = structuredClone(capabilities);
  Object.assign(report.result.agent_capabilities.find(c => c.capability === 'remote_mcp')!,
    { state: 'unavailable', reason: 'not_qualified' });
  const revoke = mock(async () => {});
  const view = await accessView({ mcp: { list: async () => [connection], connect: async () => {}, revoke } }, false, report);
  try {
    await click(byText('button', 'Connexions MCP HTTP · Actualiser'));
    expect(byText('button', 'Renouveler')).toBeUndefined();
    await click(byText('button', 'Révoquer'));
    await click(byText('button', 'Confirmer · Révoquer'));
    expect(revoke).toHaveBeenCalledWith(connection);
  } finally { view.unmount(); }
});

it('retains the account after an uncertain invitation without resending on refresh', async () => {
  const invite = mock(async () => { throw new Error('offline'); });
  const view = await accessView({ invitations: { canManage: () => true, list: async () => [], invite } }, true);
  try {
    const refresh = () => click(byText('button', 'Accès invités · Actualiser'));
    await refresh();
    await fillField(view.host.querySelector('input')!, 'account-b');
    await click(byText('button', 'Autoriser un compte'));
    await refresh();
    expect(view.host.querySelector('input')!.value).toBe('account-b');
    expect(invite).toHaveBeenCalledTimes(1);
  } finally { view.unmount(); }
});
