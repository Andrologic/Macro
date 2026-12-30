import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { associationTranscript, sealedAssociatedData, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import offerFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-read.json';
import capabilitiesFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/inventory/valid/response-capabilities-inventory.json';
import rightsFixture from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-rights-read.json';
import confirmed from '../../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-association-confirm.json';
import { PilotClientError } from './clientError';
import { desktopServerContract as contract } from './macroServerContract';
import { createServerChannel } from './serverChannel';
import type { ServerDispatch, ServerIdentity, ServerTransport } from './serverTransport';

export const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const iso = (time: number) => new Date(time).toISOString();
const decode = (text: string) => JSON.parse(Buffer.from(text, 'base64').toString());

/** Relay, instance and system vault in memory. Sealing is a labelled envelope:
 * HPKE itself is tested in Rust. The labels still catch a wrong key or header. */
export function syntheticServer() {
  const secret = key(200);
  const device = { account_id: 'account-test', session_id: 'session-test', device_id: 'device-test' };
  const origin = 'https://relay.example';
  const test = {
    now: Date.parse('2026-09-06T10:00:00Z'),
    contracts: ['macro-server-1'],
    extensions: [] as string[],
    published: undefined as Wire | undefined,
    connected: true,
    current: true,
    epoch: 1,
    /** Mutates what the transport returns for one operation, or throws. */
    intercept: undefined as undefined | ((message: Wire, reply: Wire) => Wire),
    answer: undefined as undefined | ((request: Wire) => Wire | undefined),
    permissions: [...rightsFixture.result.permissions],
    generation: 1,
  };
  const sent: { route: string; message: Wire }[] = [];
  const opened: Wire[] = [];
  const vault = new Map<string, string>();
  const listeners = new Set<() => void>();

  const offer: Wire = structuredClone(offerFixture.result.offer);
  Object.assign(offer, { issued_at: iso(test.now - 60_000), expires_at: iso(test.now + 600_000) });
  offer.space.usage = 'personal';
  const offer_sha256 = contract.offerDigest(offer);
  const link = `${origin}/connect#association_id=${offer.association_id}&offer_sha256=${offer_sha256}&secret=${secret}`;
  let receipt: Wire | null = null;
  let deviceKey = '';

  function connect(request: Wire): Wire {
    const base = { contract: 'macro-server-1', request_id: request.request_id, account_id: request.account_id, operation: request.operation };
    const error = (code: string) => ({ ...base, type: 'error', code, retryable: false });
    if (request.operation === 'association.read') {
      return receipt ? error('association_used') : { ...base, type: 'response', result: { offer, offer_sha256 } };
    }
    if (request.operation !== 'association.confirm') throw new PilotClientError('not_found');
    if (receipt) {
      if (!contract.inspectRetry(receipt, request, device).valid) return error('association_used');
      return { ...base, type: 'response', result: { receipt, replayed: true } };
    }
    if (test.now >= Date.parse(offer.expires_at)) return error('association_expired');
    const proof = bytesToHex(hmac(sha256, utf8ToBytes(secret), associationTranscript(request)));
    if (proof !== request.body.confirmation_hmac) return error('integrity_failed');
    deviceKey = request.body.device_encryption_public_key;
    const binding = {
      association_id: offer.association_id, offer_sha256, account_id: device.account_id, machine_id: offer.machine.machine_id,
      space_id: offer.space.space_id, instance_id: 'instance-synthetic', usage: 'personal',
      machine_signing_public_key: offer.machine.signing_public_key, instance_signing_public_key: offer.space.signing_public_key,
      instance_encryption_public_key: offer.space.encryption_public_key,
    };
    receipt = {
      operation_id: request.body.operation_id, operation: request.operation, actor: device, instance_id: binding.instance_id,
      parameters_sha256: contract.parametersDigest(request), state: 'applied', recorded_at: iso(test.now), completed_at: iso(test.now),
      result: { binding, rights: rights() }, failure: null,
    };
    return { ...base, type: 'response', result: { receipt, replayed: false } };
  }

  const rights = () => ({ ...device, instance_id: 'instance-synthetic', generation: test.generation, state: 'granted', permissions: test.permissions });

  function instance(request: Wire): Wire {
    const base = { contract: 'macro-server-1', type: 'response', request_id: request.request_id, account_id: request.account_id,
      instance_id: request.instance_id, operation: request.operation };
    const special = test.answer?.(request);
    if (special) return { ...base, ...special };
    if (request.operation === 'rights.read') return { ...base, result: rights() };
    if (request.operation === 'capabilities.read') {
      return { ...base, result: { ...structuredClone(capabilitiesFixture.result), instance_id: request.instance_id, usage: 'personal',
        observed_at: iso(test.now), expires_at: iso(test.now + 300_000) } };
    }
    return { ...base, type: 'error', code: 'unavailable', retryable: true };
  }

  function deliver(envelope: Wire): Wire {
    const sealed = decode(envelope.ciphertext);
    if (sealed.from !== deviceKey || sealed.to !== offer.space.encryption_public_key
      || sealed.header !== new TextDecoder().decode(sealedAssociatedData(envelope))) return { contract: 'macro-server-1', outcome: 'refused', code: 'integrity_failed' };
    const request = JSON.parse(sealed.message);
    opened.push(request);
    const header: Wire = { ...envelope, direction: 'response', expires_at: iso(test.now + 60_000),
      sender_public_key: envelope.recipient_public_key, recipient_public_key: envelope.sender_public_key };
    delete header.encapsulated_key;
    delete header.ciphertext;
    return { contract: 'macro-server-1', outcome: 'answered', message: { ...header, encapsulated_key: key(9),
      ciphertext: label(header.sender_public_key, header.recipient_public_key, new TextDecoder().decode(sealedAssociatedData(header)), JSON.stringify(instance(request))) } };
  }
  const label = (from: string, to: string, header: string, message: string) =>
    Buffer.from(JSON.stringify({ from, to, header, message })).toString('base64');

  const identity = (): ServerIdentity => ({ key: `context-${test.epoch}`, configurationId: 'config-test', relayOrigin: origin,
    accountId: device.account_id, sessionId: device.session_id, epoch: test.epoch, credentialGeneration: test.epoch, deviceId: device.device_id });
  const isCurrent = (context: ServerIdentity) => test.current && context.epoch === test.epoch;
  const guard = (context: ServerIdentity) => { if (!isCurrent(context)) throw new PilotClientError('context_changed'); };

  const transport: ServerTransport = {
    context: () => test.current ? identity() : null,
    connected: () => test.connected,
    isCurrent,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async negotiate(context) { guard(context); return { contracts: test.contracts, extensions: test.extensions }; },
    async send(context, route, message) {
      guard(context);
      sent.push({ route, message: structuredClone(message) });
      if (!test.connected) throw new PilotClientError('offline');
      const reply = route === 'rights' ? { ...message, rights: { ...rights(), ...test.published } }
        : route === 'messages' ? connect(message) : deliver(message);
      const result = test.intercept ? test.intercept(message, structuredClone(reply)) : structuredClone(reply);
      guard(context);
      return result;
    },
    async deviceKey(context, create) {
      guard(context);
      if (create && !vault.has('key')) vault.set('key', key(7));
      return vault.get('key') ?? null;
    },
    async seal(context, input) {
      guard(context);
      return { encapsulatedKey: key(8), ciphertext: label(vault.get('key')!, input.recipientPublicKey, input.associatedData, input.message) };
    },
    async open(context, input) {
      guard(context);
      const sealed = decode(input.ciphertext);
      if (sealed.from !== input.senderPublicKey || sealed.to !== vault.get('key') || sealed.header !== input.associatedData) throw new PilotClientError('invalid_response');
      return sealed.message;
    },
    async readPin(context) { guard(context); return vault.get('pin') ?? null; },
    async writePin(context, digest) { guard(context); vault.set('pin', digest); },
  };
  return { test, transport, link, secret, offer, sent, opened, vault, notify: () => { for (const listener of [...listeners]) listener(); } };
}

export async function until(condition: () => unknown, what = 'condition') {
  for (let turn = 0; turn < 500; turn++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Interrupt the same real channel on either side of the dispatch boundary. */
export function interruptedDelivery(at: 'deviceKey' | 'send') {
  const { transport, test, vault } = syntheticServer();
  const { actor, result: { binding } } = confirmed.result.receipt;
  const context = { ...transport.context()!, accountId: actor.account_id, sessionId: actor.session_id, deviceId: actor.device_id };
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const sent: Wire[] = [];
  vault.set('key', key(7));
  const interrupt = async () => {
    paused.resolve();
    await resume.promise;
    throw new PilotClientError('context_changed');
  };
  if (at === 'deviceKey') transport.deviceKey = interrupt;
  transport.send = async (_, route, message) => {
    if (route === 'deliveries') sent.push(message);
    return interrupt();
  };
  const channel = createServerChannel(transport, context, contract, () => test.now);
  return { sent, paused: paused.promise, disconnect: resume.resolve,
    sealed: (request: Wire, dispatch?: ServerDispatch) => channel.sealed(request, binding, dispatch) };
}
