import { openExternalUrl } from '../services/externalUrlOpener';
import { mcpAccountAnswer, mcpAccountListen } from '../services/ipc/mcpAccount';
import { ServerProviders } from '../services/macroPilot/serverProviders';
import { ServerMcp, type McpAccountBrowser } from '../services/macroPilot/serverMcp';
import { publicationConnections, type McpPublicationSource } from '../services/macroPilot/serverMcpDeclarations';
import { operationPolicy, type Wire } from '../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { PublicationPort } from '../services/architectPublicationTransfer';
import { localLibraryId, publicationTargets, type PublicationPreview } from '../services/architectPublicationTargets';
import type { VersionKey } from '../services/ipc/architectLibrary';
import type { LiveServer, ServerSurfaces } from '../services/macroPilot/serverSession';
import type { MandatePort } from '../services/operateMandates';
import type { RevocationStorage } from '../services/operateRevocationJournal';
import type { Binding } from '../services/operateServerInbox';
import type { OperateServerConnection } from '../stores/useMacroServerStore';
import { createOperateServerInboxStore } from '../stores/operateServerInboxStore';
import type { createArchitectLaunchStore } from '../stores/useArchitectLaunchStore';

const POLL_MS = 60_000;

/** The relay itself accepts these, with the instance offline: a mandate can be
 * revoked while the server cannot be reached. */
const RELAY_CAPABILITIES = [{ operation: 'mandate.revoke' }, { operation: 'operation.read', body: { operation: 'mandate.revoke' } }]
  .map(request => operationPolicy(request).capability);

interface Dependencies {
  storage: RevocationStorage;
  mcpSource(library: string): McpPublicationSource;
  settings(providers: ServerProviders | null, mcp: ServerMcp | null): void;
  architect: ReturnType<typeof createArchitectLaunchStore>;
  preview(version: VersionKey): Promise<PublicationPreview>;
  publish(operate: OperateServerConnection | null): void;
  /** A version could not be read, or the server's inventory is out of reach. */
  publicationFailed(): void;
  now?: () => number;
}

const accountBrowser: McpAccountBrowser = { listen: mcpAccountListen, answer: mcpAccountAnswer, open: openExternalUrl };

export function createServerSurfaces({ storage, architect, preview, mcpSource, settings, publish, publicationFailed, now = Date.now }: Dependencies): ServerSurfaces {
  const operate = createOperateServerInboxStore(now, storage);
  let server: LiveServer | null = null;
  let connection: { server: LiveServer; generation: number; stream: ReturnType<typeof operate.connect>; refresh(): Promise<boolean>; stop(): void } | null = null;
  let publication: { server: LiveServer; expires: number } | null = null;
  let reachable = false;
  let mcp: ServerMcp | null = null;
  let providers: ServerProviders | null = null;

  const fresh = (live: LiveServer) => now() < Date.parse(live.capabilities.result.expires_at);

  function connect(live: LiveServer) {
    const { scope, generation } = live;
    const binding: Binding = { origin: scope.relayOrigin, account_id: scope.account_id, session_id: scope.session_id,
      device_id: scope.device_id, instance_id: live.binding.instance_id, space_id: live.binding.space_id, generation };
    const isCurrent = () => live.isCurrent() && live === server && live.generation === generation;
    const mandates: MandatePort = {
      contract: live.contract,
      get usage() { return live.capabilities.result.usage; },
      get permissions() { return live.permissions; },
      get capabilities() {
        const { capabilities } = live.capabilities.result;
        return fresh(live) ? capabilities : capabilities.filter((name: string) => RELAY_CAPABILITIES.includes(name));
      },
      isCurrent,
      sealed: (request, dispatch) => live.sealed(request, dispatch),
      relay: request => live.relay(request),
    };
    // The instance applies revocations itself, before each renewal.
    const stream = operate.connect({ binding, mandates, syncRevocations: async () => {} });

    let acting = 0;
    let reading: Promise<boolean> | null = null;
    let watchers = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    // A read retires the commands in flight, whose outcome would then have to
    // be looked up. Let them finish first.
    const refresh = (): Promise<boolean> => {
      if (reading) return reading;
      if (acting || !reachable || !isCurrent()) return Promise.resolve(false);
      const work = stream.refresh().finally(() => { if (reading === work) reading = null; });
      return reading = work;
    };
    const acts = <A extends unknown[], R>(action: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      acting++;
      try { return await action(...args); }
      finally { if (--acting === 0) void refresh(); }
    };
    const stop = () => { clearInterval(timer); stream.close(); };
    connection = { server: live, generation, stream, refresh, stop };
    publish({
      inbox: operate.inbox,
      stream: { ...stream, refresh, stop: acts(stream.stop), answer: acts(stream.answer), controlReceipt: acts(stream.controlReceipt),
        changeDeployment: acts(stream.changeDeployment), launch: acts(stream.launch), launchReceipt: acts(stream.launchReceipt), createDaily: acts(stream.createDaily),
        scheduleReceipt: acts(stream.scheduleReceipt), resendSchedule: acts(stream.resendSchedule),
        revoke: acts(stream.revoke), receipt: acts(stream.receipt), resend: acts(stream.resend) },
      watch() {
        if (watchers++ === 0) {
          timer = setInterval(() => void refresh(), POLL_MS);
          const read = operate.inbox.getState().reads[0];
          if (!read?.online || now() - read.snapshot.observedAtMs > POLL_MS) void refresh();
        }
        let watching = true;
        return () => {
          if (!watching) return;
          watching = false;
          if (--watchers === 0) clearInterval(timer);
        };
      },
    });
  }

  async function bind(live: LiveServer) {
    const { scope, binding } = live;
    const current = { server: live, expires: 0 };
    publication = current;
    const active = () => publication === current && live === server && live.isCurrent();
    try {
      const library = await localLibraryId(storage);
      if (!active()) return;
      if (!mcp && providers) {
        mcp = new ServerMcp(live, mcpSource(library), now, undefined, accountBrowser);
        settings(providers, mcp);
      }
      const service = mcp;
      const selections = new Map<string, ReturnType<typeof publicationConnections>>();
      const key = (version: VersionKey) => JSON.stringify([version.blueprintId, version.number]);
      const targets = publicationTargets(storage, [scope.relayOrigin, scope.account_id, binding.instance_id, binding.space_id], library,
        preview, () => {
          if (!active()) return null;
          const read = operate.inbox.getState().reads[0];
          return read?.snapshot.rights.permissions.includes('deployments.read') ? { online: read.online, deployments: read.snapshot.deployments } : null;
        });
      await targets.restore();
      if (!active()) return;
      const port: PublicationPort = {
        blueprintId: targets.blueprintId,
        contract: live.contract, ...scope, server: live.label, instance_id: binding.instance_id, space_id: binding.space_id, library_id: library,
        get permissions() { return active() ? live.permissions : []; },
        get rights_generation() { return live.generation; },
        get capabilities() { return live.capabilities; },
        now, id: () => crypto.randomUUID(),
        describe(version) {
          const description = targets.describe(version);
          const connections = selections.get(key(version)) ?? [];
          return { ...description, configuration: { ...description.configuration, connections } };
        },
        async load(version) {
          try {
            selections.delete(key(version));
            await targets.load(version, async () => connection?.refresh(), port);
            if (!active() || !service || service.blocked() || !service.publications) return;
            const services = await service.publications.services(version);
            if (!active() || !services.length) return;
            await service.refresh();
            const { busy, notice, connections } = service.snapshot();
            if (!active() || busy || notice === 'unread' || !connections) throw new Error('connections_unavailable');
            selections.set(key(version), publicationConnections(services, connections));
          } catch (error) {
            if (active()) publicationFailed();
            throw error;
          }
        },
        async exchange(request: Wire, dispatch) {
          const response = await live.sealed(request, dispatch);
          if (!live.contract.validateExchange(request, response).valid || response.type !== 'response') return response;
          if (request.operation === 'publication.prepare') await targets.planned(response.result);
          // Show the new revision, which is also the target of the next update.
          const { receipt } = response.result;
          if (receipt?.operation === 'publication.confirm' && receipt.state === 'applied') void connection?.refresh();
          return response;
        },
      };
      current.expires = Date.parse(live.capabilities.result.expires_at);
      await architect.getState().bindPublication(port);
    } catch {
      // Local settings are unreadable. Try again at the next renewal.
      if (publication === current) publication = null;
    }
  }

  function closed() {
    if (server) settings(null, null);
    providers = null;
    mcp = null;
    server = null;
    reachable = false;
    connection?.stop();
    if (connection) publish(null);
    connection = null;
    if (publication) void architect.getState().bindPublication(null);
    publication = null;
  }

  return {
    online(live) {
      if (server && server !== live) closed();
      if (!server && live.binding.usage === 'personal') {
        providers = new ServerProviders(live, now);
        settings(providers, null);
      }
      server = live;
      reachable = true;
      // The store closes a stream whose grant changed. Open another one.
      if (connection?.server !== live || connection.generation !== live.generation || !operate.inbox.getState().current.length) {
        connection?.stop();
        connect(live);
      }
      void connection?.refresh();
      const { window, publication: service } = architect.getState();
      const lapsed = publication && (publication.expires <= now() || !service);
      // A new port closes an open publication, so only replace it when idle.
      if (!publication || (lapsed && !window?.deployment)) void bind(live);
      else publication.expires = Date.parse(live.capabilities.result.expires_at);
    },
    offline() {
      reachable = false;
      connection?.stream.lost();
    },
    closed,
  };
}
