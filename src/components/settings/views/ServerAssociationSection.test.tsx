import { describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import fr from '../../../i18n/locales/fr.json';
import { ServerAssociation } from '../../../services/macroPilot/serverAssociation';
import { ServerAssociationSection } from './ServerAssociationSection';
import { macroServerContract } from '../../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import type { Wire } from '../../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import offer from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-read.json';
import confirmation from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/request-association-confirm.json';
import applied from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json';
import expired from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/error-association-expired.json';
import rights from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-rights-read.json';
import capabilities from '../../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-capabilities-personal.json';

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
  const service = new ServerAssociation({ scope, link, contract: macroServerContract, prepareConfirmation, exchange }, () => now);
  return { service, scope, link, exchange, prepareConfirmation, expire: () => { now = Date.parse(offer.result.offer.expires_at); } };
}

describe('Macro Server association', () => {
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
      expect(node.textContent).toContain('instance-alice-01');
      expect(node.textContent).toContain('macro-server-publication-1');
      expect(node.textContent).not.toContain(confirmation.body.confirmation_hmac);
      expect(exchange.mock.calls.map(([r]) => r.operation)).toEqual(['association.read', 'association.confirm', 'rights.read', 'capabilities.read']);
      expire();
      await act(async () => service.expire());
      expect(node.textContent).not.toContain('macro-server-publication-1');
      await click('Actualiser');
      expect(node.textContent).toContain('Serveur injoignable');
    } finally {
      await act(async () => root.unmount());
    }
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
