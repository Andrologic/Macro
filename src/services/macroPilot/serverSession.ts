import { operationPolicy, type MacroServerContract, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { RevocationStorage } from '../operateRevocationJournal';
import { PilotClientError } from './clientError';
import { ServerAssociation } from './serverAssociation';
import { deviceLabel, keyCheck, readServerCode, writeDeviceCode } from './serverAccessCodes';
import { createServerChannel, type ServerChannel } from './serverChannel';
import {
  associationPin, associationRecord, confirmationRequest, parseAssociationLink,
  type ConfirmedAssociation, type PendingConfirmation,
} from './serverRecord';
import type { ServerDispatch, ServerIdentity, ServerTransport } from './serverTransport';

const RENEW_MS = 60_000;
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;

/** Authenticated instance as last read. Fields change in place on renewal, and
 * `isCurrent` closes everything built on a replaced session or association. */
export interface LiveServer {
  readonly contract: MacroServerContract;
  readonly scope: { relayOrigin: string; account_id: string; session_id: string; device_id: string };
  readonly binding: Wire;
  readonly label: string;
  generation: number;
  permissions: readonly string[];
  /** `capabilities.read` answer. Its expiry is up to the reader. */
  capabilities: Wire;
  isCurrent(): boolean;
  relay(request: Wire): Promise<Wire>;
  sealed(request: Wire, dispatch?: ServerDispatch): Promise<Wire>;
}

export interface ServerSurfaces {
  online(server: LiveServer): void;
  /** Unreachable, or its capabilities expired. What was read stays visible. */
  offline(): void;
  /** No server, or no right on it. Nothing previously read may stay. */
  closed(): void;
}

export type AcceptAccessResult = 'accepted' | 'invalid_code' | 'signed_out' | 'other_device' | 'already_associated' | 'unavailable';

export type OpenLinkResult = 'opened' | 'invalid_link' | 'signed_out' | 'relay_mismatch';

interface Dependencies {
  transport: ServerTransport;
  contract: MacroServerContract;
  storage: RevocationStorage;
  surfaces: ServerSurfaces;
  /** A delivery failure leaves the operation unresolved, even if access has changed. */
  uncertain?(): void;
  /** Association to display, null when there is none. */
  publish(association: ServerAssociation | null): void;
  now?: () => number;
}

type Track = {
  association: ServerAssociation;
  server?: LiveServer;
  retries: number;
  stop(): void;
};

/** One personal server per Connect session: association from a link, discovery
 * after a restart, renewal and loss of the session. */
export function createServerSession({ transport, contract, storage, surfaces, publish, uncertain, now = Date.now }: Dependencies) {
  let context: ServerIdentity | null = null;
  let scopeEpoch = 0;
  let channel: ServerChannel;
  let record: ReturnType<typeof associationRecord>;
  let restored: Promise<void> = Promise.resolve();
  let active: Track | null = null;
  let linking: Track | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connected = false;

  const show = () => publish((linking ?? active)?.association ?? null);
  const scopeFields = (identity: ServerIdentity) => ({ relayOrigin: identity.relayOrigin,
    account_id: identity.accountId, session_id: identity.sessionId, device_id: identity.deviceId });

  function schedule(delay: number, work: () => unknown) {
    clearTimeout(timer);
    timer = setTimeout(() => { void work(); }, delay);
  }

  /** Decide what a confirmation's answer proves, then keep it before anybody
   * can use the new instance. `false` leaves the outcome open. */
  async function settle(pending: PendingConfirmation, response: Wire, identity: ServerIdentity, kept: typeof record): Promise<ConfirmedAssociation | null | false> {
    const { request, offer } = pending;
    if (!contract.validateExchange(request, response).valid) return false;
    // A code or another link replaced this confirmation meanwhile.
    if (kept.state.pending?.request.body.operation_id !== request.body.operation_id) return null;
    let confirmed: ConfirmedAssociation | null = null;
    if (response.type === 'error') {
      if (response.retryable) return false;
    } else {
      const { receipt } = response.result;
      if (receipt.state === 'pending' || receipt.state === 'unknown' || now() < Date.parse(receipt.recorded_at)) return false;
      const { actor } = receipt;
      if (receipt.state === 'applied' && actor.session_id === identity.sessionId && actor.device_id === identity.deviceId
        && contract.validateAssociation({ request, offer, binding: receipt.result.binding, now: now(), appliedResponse: response }).valid) {
        const { machine_id, label, platform, architecture } = offer.machine;
        confirmed = { binding: receipt.result.binding, machine: { machine_id, label, platform, architecture } };
        // The pin comes first. After a crash in between, the confirmation is
        // still pending and the same receipt completes the record.
        await transport.writePin(identity, associationPin(identity, confirmed));
      }
    }
    kept.state.pending = undefined;
    if (confirmed) kept.state.confirmed = confirmed;
    await kept.save();
    return confirmed;
  }

  function track(identity: ServerIdentity, association: ServerAssociation, server: () => LiveServer | undefined): Track {
    const item: Track = { association, retries: 0, stop: () => {} };
    let phase = association.snapshot().phase;
    item.stop = association.subscribe(() => {
      const state = association.snapshot();
      if (state.phase === phase) return;
      phase = state.phase;
      if (!transport.isCurrent(identity)) return;
      if (item === linking) {
        if (state.phase === 'cancelled') return dismiss();
        if (!('instance' in state)) return;
        // The confirmed server replaces the previous one, which must not keep
        // acting under the same panels.
        active?.stop();
        if (active) surfaces.closed();
        active = item;
        linking = null;
      }
      if (item !== active) return;
      const retry = () => {
        const delay = Math.min(RETRY_MS * 2 ** item.retries++, MAX_RETRY_MS);
        schedule(delay, association.refresh);
      };
      if (state.phase === 'online') {
        item.retries = 0;
        item.server = server();
        if (item.server) surfaces.online(item.server);
        schedule(Math.max(RETRY_MS, association.remaining(state.expires) - RENEW_MS), association.refresh);
      } else if (state.phase === 'offline' || state.phase === 'unsupported' || state.phase === 'stale') {
        surfaces.offline();
        retry();
      } else if (state.phase === 'denied' || state.phase === 'restricted') {
        // Retire this grant even if another device restores the same rights later.
        item.server = undefined;
        surfaces.closed();
        schedule(MAX_RETRY_MS, association.refresh);
      }
    });
    return item;
  }

  /** Exchanges of one association. The binding is unknown until confirmation. */
  function exchanges(identity: ServerIdentity, known?: ConfirmedAssociation) {
    // Never reach a later session through these exchanges.
    const io = channel;
    const kept = record;
    let confirmed = known;
    let offer: Wire | undefined;
    let rights: Wire | undefined;
    let live: LiveServer | undefined;
    let owner: Track | undefined;
    let generation = 0;

    function retire() {
      if (owner && owner === active && owner.server) {
        owner.server = undefined;
        surfaces.closed();
      }
    }

    async function deliver(request: Wire, grant?: LiveServer, dispatch?: ServerDispatch): Promise<Wire> {
      dispatch?.preparing();
      if (!confirmed || !owner || owner !== active || (grant && !grant.isCurrent())) throw new PilotClientError('context_changed');
      const association = owner.association;
      if (grant && ['offline', 'stale', 'unsupported'].includes(association.snapshot().phase)) throw new PilotClientError('offline');
      const current = () => transport.isCurrent(identity) && owner === active && (!grant || grant.isCurrent());
      let response: Wire | undefined;
      let failure: PilotClientError | undefined;
      try {
        response = await io.sealed(request, confirmed.binding, dispatch);
        if (!current()) throw new PilotClientError('context_changed');
        if (response.type !== 'error' || !['forbidden', 'stale_rights'].includes(response.code)
          || !contract.validateExchange(request, response).valid) return response;
      } catch (error) {
        if (dispatch?.unsent || !current() || (error instanceof PilotClientError && ['invalid_configuration', 'extension_unavailable'].includes(error.code))) throw error;
        // The extra read only updates the UI. Keep the delivery's own status
        // and request ID, even if the rights endpoint returns another error.
        if (error instanceof PilotClientError) failure = error;
      }
      // The inventory reader retries this optional read without schedule details.
      // Keep the grant alive for that read, which still checks the full identity.
      if (grant && failure?.code === 'unavailable' && request.operation === 'inventory.read'
        && request.body?.include_schedule_details) throw failure;
      // Older instances can refuse the sealed envelope for an unknown option.
      // Verify availability independently. The ordinary read cannot answer the
      // original target lookup, so only its caller can decide to fall back.
      if (grant && failure?.code === 'unavailable' && request.operation === 'inventory.read'
        && request.body?.publication_source) {
        const probe = { ...request, request_id: crypto.randomUUID(), body: {} };
        const answer = await deliver(probe, grant);
        const rights = answer.result?.rights;
        if (!current() || !contract.validateExchange(probe, answer).valid || answer.type !== 'response'
          || answer.result.space_id !== grant.binding.space_id || rights?.session_id !== grant.scope.session_id
          || rights.device_id !== grant.scope.device_id || rights.generation !== grant.generation
          || !['server.read', 'deployments.read', 'deployments.publish', 'deployments.activate']
            .every(permission => rights.permissions.includes(permission))) throw new PilotClientError('invalid_response');
        throw failure;
      }
      if (!response && grant && request.operation !== 'operation.read' && request.body?.operation_id) uncertain?.();
      const published = await io.publishedRights(confirmed.binding.instance_id).catch(() => null);
      if (!current()) throw new PilotClientError('context_changed');
      const permission = operationPolicy(request).permission;
      if (published && published.generation >= generation) {
        generation = published.generation;
        if (published.state === 'revoked') association.report('denied');
        else if (!published.permissions.includes('server.read')) association.report('restricted', 'server.read');
        else {
          const missing = permission && !published.permissions.includes(permission) ? permission : undefined;
          if (owner?.server?.permissions.some(right => !published.permissions.includes(right))) {
            // Invalidate protected views before re-reading the remaining sections.
            retire();
            association.report('offline', missing);
            if (grant) void association.refresh();
          } else if (missing) association.report('online', missing);
          else if (grant && !response) association.report('offline');
        }
      } else if (grant && !response) association.report('offline');
      if (response) return response;
      throw failure ?? new PilotClientError('unavailable');
    }

    async function exchange(request: Wire): Promise<Wire> {
      if (request.operation === 'association.read') {
        const response = await io.relay(request);
        if (response.type === 'response') offer = response.result?.offer;
        return response;
      }
      if (request.operation === 'association.confirm') {
        if (!offer) throw new Error('unavailable');
        // Durable before sending: a lost answer must not strand the machine.
        const pending = { request, offer };
        kept.state.pending = pending;
        await kept.save();
        const response = await io.relay(request);
        const outcome = await settle(pending, response, identity, kept);
        if (outcome) confirmed = outcome;
        return response;
      }
      if (!confirmed) throw new Error('unavailable');
      const response = await deliver(request);
      if (contract.validateExchange(request, response).valid && response.type === 'response') {
        if (request.operation === 'rights.read') {
          const result = response.result;
          if (result.session_id !== identity.sessionId || result.device_id !== identity.deviceId || result.generation < generation) {
            throw new PilotClientError('invalid_response');
          }
          generation = result.generation;
          if (result.permissions.includes('server.read') && owner?.server?.permissions.some(right => !result.permissions.includes(right))) retire();
          rights = result;
        }
        if (request.operation === 'capabilities.read' && rights) {
          const next = { generation: rights.generation, permissions: [...rights.permissions], capabilities: response };
          if (live && owner?.server === live) Object.assign(live, next);
          else {
            const grant: LiveServer = {
              contract, scope: scopeFields(identity), binding: confirmed.binding, label: confirmed.machine.label, ...next,
              isCurrent: () => transport.isCurrent(identity) && !!owner && owner === active && owner.server === grant,
              relay: message => grant.isCurrent() ? io.relay(message) : Promise.reject(new PilotClientError('context_changed')),
              sealed: (message, dispatch) => deliver(message, grant, dispatch),
            };
            live = grant;
          }
        }
      }
      return response;
    }
    return { exchange, server: () => live, attach: (item: Track) => { owner = item; return item; } };
  }

  function resume(identity: ServerIdentity, confirmed: ConfirmedAssociation, trusted: boolean) {
    const io = exchanges(identity, confirmed);
    const association = new ServerAssociation({
      scope: scopeFields(identity), exchange: io.exchange, binding: confirmed.binding, machine: confirmed.machine,
      // An entry that the vault does not vouch for shows as invalid.
      contract: trusted ? contract : { ...contract, validateBindings: () => ({ valid: false, code: 'identity_mismatch' }) },
    }, now);
    active = io.attach(track(identity, association, io.server));
    show();
    if (trusted) void association.refresh();
  }

  async function discover(identity: ServerIdentity, epoch: number, retries = 0): Promise<void> {
    const live = () => epoch === scopeEpoch && transport.isCurrent(identity);
    try {
      await restored;
      if (!live()) return;
      const { pending } = record.state;
      if (pending && !linking) {
        // Same operation and body: the relay returns the original receipt.
        const request = { ...pending.request, request_id: crypto.randomUUID() };
        const outcome = await settle({ ...pending, request }, await channel.relay(request), identity, record);
        if (outcome === false) throw new Error('unavailable');
        if (!live()) return;
      }
      const { confirmed } = record.state;
      if (!confirmed || active) return;
      const trusted = await transport.readPin(identity) === associationPin(identity, confirmed);
      if (live() && !active) resume(identity, confirmed, trusted);
    } catch {
      if (!live() || active) return;
      schedule(Math.min(RETRY_MS * 2 ** retries, MAX_RETRY_MS), () => discover(identity, epoch, retries + 1));
    }
  }

  function end() {
    scopeEpoch++;
    clearTimeout(timer);
    active?.stop();
    linking?.stop();
    active = linking = null;
    context = null;
    surfaces.closed();
    publish(null);
  }

  function sync() {
    const reachable = transport.connected();
    const regained = reachable && !connected;
    connected = reachable;
    if (context && transport.isCurrent(context)) {
      if (regained && active) void active.association.refresh();
      // Nothing resumed yet: an interrupted confirmation still waits for its receipt.
      else if (regained && !linking) {
        clearTimeout(timer);
        void discover(context, scopeEpoch);
      }
      return;
    }
    const next = transport.context();
    if (context) end();
    if (!next) return;
    context = next;
    const epoch = ++scopeEpoch;
    channel = createServerChannel(transport, next, contract, now);
    const opened = associationRecord(storage, next, contract);
    record = opened;
    restored = opened.restore();
    void discover(next, epoch);
  }

  /** The text of the link must come straight from the person, and not be kept. */
  async function openLink(text: string): Promise<OpenLinkResult> {
    const identity = context;
    if (!identity || !transport.isCurrent(identity)) return 'signed_out';
    let link = parseAssociationLink(text);
    if (!link) return 'invalid_link';
    // The session, its token and the account belong to a single relay.
    if (link.origin !== identity.relayOrigin) return 'relay_mismatch';
    await restored;
    if (context !== identity) return 'signed_out';
    const { association_id, offer_sha256 } = link;
    const io = exchanges(identity);
    const association = new ServerAssociation({
      scope: scopeFields(identity), link: { association_id, offer_sha256 }, contract, exchange: io.exchange,
      prepareConfirmation: async () => {
        const deviceKey = await transport.deviceKey(identity, true);
        if (!link || !deviceKey) throw new Error('unavailable');
        const request = confirmationRequest(link, identity.accountId, deviceKey);
        // The proof is enough from here on, including for a repeated request.
        link = null;
        return request;
      },
    }, now);
    linking?.stop();
    linking = io.attach(track(identity, association, io.server));
    show();
    void association.open();
    return 'opened';
  }

  /** Leave a link that expired or was refused, and show the known server again. */
  function dismiss() {
    if (!linking) return;
    linking.stop();
    linking = null;
    show();
    // An interrupted confirmation waits while a link is open.
    if (context && !active) void discover(context, scopeEpoch);
  }

  /** Forget the server on this device. Its rights end on the server. */
  async function forget() {
    const identity = context;
    if (!identity) return;
    await restored;
    if (context !== identity) return;
    record.state.confirmed = record.state.pending = undefined;
    clearTimeout(timer);
    active?.stop();
    active = null;
    surfaces.closed();
    show();
    await record.save();
  }

  /** What another authorized device needs to let this one in. */
  async function accessCode(name: string): Promise<{ code: string; check: string } | null> {
    const identity = context;
    if (!identity) return null;
    const public_key = await transport.deviceKey(identity, true);
    if (!public_key) return null;
    const { relayOrigin: relay_origin, ...scope } = scopeFields(identity);
    return { code: writeDeviceCode({ relay_origin, ...scope, label: deviceLabel(name), public_key }), check: keyCheck(public_key) };
  }

  /** Reach a server that another device of this account already uses. The person
   * who carried the code vouches for it, and its keys then authenticate every answer. */
  async function acceptAccess(text: string): Promise<AcceptAccessResult> {
    const identity = context;
    if (!identity || !transport.isCurrent(identity)) return 'signed_out';
    const code = readServerCode(text);
    if (!code || !contract.validateBindings([code.binding]).valid) return 'invalid_code';
    if (code.relay_origin !== identity.relayOrigin || code.account_id !== identity.accountId
      || code.session_id !== identity.sessionId || code.device_id !== identity.deviceId) return 'other_device';
    try {
      const kept = record;
      await restored;
      // The grant names the key of this session. A new one would never match.
      if (!await transport.deviceKey(identity, false)) return 'other_device';
      if (active || kept.state.confirmed) return 'already_associated';
      const confirmed = { binding: code.binding, machine: code.machine };
      await transport.writePin(identity, associationPin(identity, confirmed));
      kept.state.pending = undefined;
      kept.state.confirmed = confirmed;
      await kept.save();
      if (context !== identity) return 'signed_out';
      linking?.stop();
      linking = null;
      clearTimeout(timer);
      if (!active) resume(identity, confirmed, true);
      return 'accepted';
    } catch {
      return 'unavailable';
    }
  }

  /** The server in use, with the public identity that another device needs. */
  function current() {
    const live = active?.server;
    const association = context && record.state.confirmed;
    return live?.isCurrent() && association && association.binding.instance_id === live.binding.instance_id ? { live, association } : null;
  }

  return {
    accessCode, acceptAccess, current,
    start() {
      const unsubscribe = transport.subscribe(sync);
      sync();
      return () => { unsubscribe(); if (context) end(); };
    },
    openLink, dismiss, forget,
  };
}
