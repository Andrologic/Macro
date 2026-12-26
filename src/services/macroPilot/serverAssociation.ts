import { PilotClientError } from './clientError';
import { serverAccess, type ServerAccess, type ServerAccessPort } from './serverAccess';
import type { MacroServerContract, Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';

interface Scope {
  relayOrigin: string;
  account_id: string;
  session_id: string;
  device_id: string;
}

/** One opened link and authenticated session. The adapter owns the secret,
 * proof, authenticated exchanges and sealing for instance operations. */
export interface ServerAssociationPort {
  scope: Scope;
  access?: ServerAccessPort;
  link: { association_id: string; offer_sha256: string };
  contract: Pick<MacroServerContract, 'validateExchange' | 'validateAssociation' | 'validateMessage'>;
  prepareConfirmation(): Promise<Wire>;
  exchange(request: Wire): Promise<Wire>;
}

interface Server {
  machine: { machine_id: string; label: string; platform: string; architecture: string };
  space: { space_id: string; usage: 'personal' | 'invited' };
}

interface Offer extends Server {
  expires_at: string;
}

// I2 owns invitation acceptance and authentication of this persisted binding.
// Shape validation alone cannot establish trust in an arbitrary offer.
export interface ConfirmedServerPort extends Pick<ServerAssociationPort, 'scope' | 'access' | 'exchange'> {
  contract: Pick<MacroServerContract, 'validateExchange' | 'validateBindings'>;
  binding: Wire;
  machine: Server['machine'];
}

type State =
  | { phase: 'ready' | 'reading' | 'expired' | 'invalid' | 'unavailable' | 'cancelled' }
  | { phase: 'incompatible' }
  | { phase: 'review' | 'confirming' | 'recover'; offer: Offer }
  | { phase: 'refreshing' | 'offline' | 'denied' | 'restricted' | 'unsupported' | 'stale'; offer: Server; instance: string }
  | { phase: 'online'; access: ServerAccess; offer: Server; instance: string; expires: string; capabilities: string[] };

export class ServerAssociation {
  private state: State = { phase: 'ready' };
  private observedAt?: string;
  private missing?: string;
  get lastRead() { return this.observedAt; }
  get missingPermission() { return this.missing; }
  private listeners = new Set<() => void>();
  private confirmation?: Wire;
  private management?: { generation: number; allowed: boolean };

  invitations() {
    const { state, port } = this;
    const adapter = port.access;
    const invitations = adapter?.invitations;
    if (!adapter || !invitations || !('instance' in state) || state.offer.space.usage !== 'personal') return;
    const target = { ...port.scope, instance_id: state.instance, space_id: state.offer.space.space_id,
      rights_generation: adapter.scope.rights_generation };
    const current = () => {
      const grant = this.management;
      return this.state.phase !== 'denied' && this.state.phase !== 'restricted' && this.port.access === adapter && adapter.invitations === invitations
        && this.matches(target) && adapter.isCurrent() && invitations.canManage()
        && (!grant || (grant.allowed && grant.generation === target.rights_generation))
        && (Object.keys(target) as (keyof typeof target)[]).every(key => adapter.scope[key] === target[key]);
    };
    return current() ? { key: JSON.stringify(target), port: invitations, current } : undefined;
  }

  constructor(private port: ServerAssociationPort | ConfirmedServerPort, private now = Date.now) {
    if ('binding' in port) {
      const { binding, machine, contract, scope } = port;
      this.state = contract.validateBindings([binding]).valid && binding.account_id === scope.account_id
        && binding.machine_id === machine.machine_id
        ? { phase: 'stale', instance: binding.instance_id,
          offer: { machine, space: { space_id: binding.space_id, usage: binding.usage } } }
        : { phase: 'invalid' };
    }
  }

  remaining(deadline: string) { return Math.max(0, Date.parse(deadline) - this.now()); }

  get fingerprint() { return 'link' in this.port ? this.port.link.offer_sha256 : this.port.binding.offer_sha256; }

  matches(scope: Scope) {
    const current = this.port.scope;
    return current.relayOrigin === scope.relayOrigin && current.account_id === scope.account_id
      && current.session_id === scope.session_id && current.device_id === scope.device_id;
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(state: State) {
    this.state = state;
    this.listeners.forEach(listener => listener());
  }

  private async read(operation: 'association.read' | 'rights.read' | 'capabilities.read', fields: Wire) {
    const request = {
      contract: 'macro-server-1', type: 'request', operation, request_id: crypto.randomUUID(),
      account_id: this.port.scope.account_id, body: {}, ...fields,
    };
    const response = await this.port.exchange(request);
    if (!this.port.contract.validateExchange(request, response).valid) return null;
    return response;
  }

  open = async () => {
    if (!('link' in this.port) || !['ready', 'unavailable', 'incompatible'].includes(this.state.phase)) return;
    this.set({ phase: 'reading' });
    try {
      const { association_id, offer_sha256 } = this.port.link;
      const response = await this.read('association.read', { body: { association_id } });
      if (response?.type === 'error') return this.set({ phase: response.code === 'association_expired' ? 'expired' : response.retryable ? 'unavailable' : 'invalid' });
      if (!response || response.result.offer_sha256 !== offer_sha256) return this.set({ phase: 'invalid' });
      const offer = response.result.offer;
      if (this.now() < Date.parse(offer.issued_at)) return this.set({ phase: 'invalid' });
      this.set(this.now() >= Date.parse(offer.expires_at) ? { phase: 'expired' } : { phase: 'review', offer });
    } catch (error) {
      this.set({ phase: error instanceof PilotClientError && error.code === 'extension_unavailable' ? 'incompatible' : 'unavailable' });
    }
  };

  cancel = () => {
    if (this.state.phase === 'review') this.set({ phase: 'cancelled' });
  };

  expire = () => {
    const state = this.state;
    if (state.phase === 'review' && this.now() >= Date.parse(state.offer.expires_at)) this.set({ phase: 'expired' });
    if (state.phase === 'online' && this.now() >= Date.parse(state.expires)) {
      this.set({ phase: 'stale', offer: state.offer, instance: state.instance });
    }
  };

  confirm = async () => {
    this.expire();
    if (!('link' in this.port) || (this.state.phase !== 'review' && this.state.phase !== 'recover')) return;
    const { offer } = this.state;
    const { scope, contract, link } = this.port;
    this.set({ phase: 'confirming', offer });
    try {
      const request = this.confirmation ?? await this.port.prepareConfirmation();
      if (!contract.validateMessage(request).valid || request.type !== 'request' || request.operation !== 'association.confirm'
        || request.account_id !== scope.account_id || request.body.association_id !== link.association_id
        || request.body.offer_sha256 !== link.offer_sha256) return this.set({ phase: 'invalid' });
      // Only a previously sent request may be replayed after expiry.
      if (!this.confirmation && this.now() >= Date.parse(offer.expires_at)) return this.set({ phase: 'expired' });
      this.confirmation = request;
      const response = await this.port.exchange(request);
      if (!contract.validateExchange(request, response).valid) return this.set({ phase: 'recover', offer });
      if (response.type === 'error') {
        if (response.retryable) return this.set({ phase: 'recover', offer });
        this.confirmation = undefined;
        return this.set({ phase: response.code === 'association_expired' ? 'expired' : 'invalid' });
      }
      const receipt = response.result.receipt;
      if (receipt.actor.session_id !== scope.session_id || receipt.actor.device_id !== scope.device_id) return this.set({ phase: 'invalid' });
      if (receipt.state === 'pending' || receipt.state === 'unknown') return this.set({ phase: 'recover', offer });
      if (receipt.state === 'applied' && this.now() < Date.parse(receipt.recorded_at)) {
        return this.set({ phase: 'recover', offer });
      }
      this.confirmation = undefined;
      if (receipt.state !== 'applied' || !contract.validateAssociation({
        request, offer, binding: receipt.result.binding, now: this.now(), appliedResponse: response,
      }).valid) return this.set({ phase: 'invalid' });
      await this.loadServer(offer, receipt.instance_id);
    } catch {
      this.set(this.confirmation ? { phase: 'recover', offer } : { phase: 'unavailable' });
    }
  };

  refresh = async () => {
    if ('instance' in this.state && this.state.phase !== 'refreshing') await this.loadServer(this.state.offer, this.state.instance);
  };

  // A concurrent renewal cannot restore a grant after a verified withdrawal.
  report(phase: 'offline' | 'denied' | 'restricted' | 'online', permission?: string) {
    const state = this.state;
    if (!('instance' in state)) return;
    this.missing = permission;
    if (phase === 'online') {
      if (state.phase === 'online') this.set({ ...state });
      return;
    }
    if (phase !== 'offline') {
      this.observedAt = undefined;
      this.management = { generation: 0, allowed: false };
    }
    this.set({ phase, instance: state.instance, offer: state.offer });
  }

  private async loadServer(offer: Server, instance: string) {
    const server = { offer, instance };
    const checking = { ...server, phase: 'refreshing' as const };
    this.set(checking);
    try {
      const response = await this.read('rights.read', { instance_id: instance });
      if (this.state !== checking) return;
      const rights = response?.result;
      const { scope } = this.port;
      if (!response || response.retryable) return this.set({ ...server, phase: 'offline' });
      if (response.type === 'error') {
        if (response.code === 'not_found') return this.report('denied');
        if (response.code === 'forbidden') return this.report('restricted');
        return this.set({ ...server, phase: 'offline' });
      }
      if (rights.session_id !== scope.session_id || rights.device_id !== scope.device_id) return this.set({ ...server, phase: 'offline' });
      if (rights.state === 'revoked') return this.report('denied');
      if (!rights.permissions.includes('server.read')) return this.report('restricted', 'server.read');
      this.management = { generation: rights.generation, allowed: rights.permissions.includes('invitations.manage') };
      const result = (await this.read('capabilities.read', { instance_id: instance, rights_generation: rights.generation }))?.result;
      if (this.state !== checking) return;
      if (result?.usage !== offer.space.usage) return this.set({ ...server, phase: 'offline' });
      if (this.now() < Date.parse(result.observed_at) || this.now() >= Date.parse(result.expires_at)) {
        return this.set({ ...server, phase: 'stale' });
      }
      const online: Extract<State, { phase: 'online' }> = {
        ...server, phase: 'online', capabilities: result.capabilities, expires: result.expires_at, access: {},
      };
      online.access = serverAccess(this.port.access, {
        ...scope, instance_id: instance, space_id: offer.space.space_id, rights_generation: rights.generation,
      }, rights.permissions, () => result, () => this.state.phase === 'online' && this.state.access === online.access && this.remaining(online.expires) > 0);
      this.observedAt = result.observed_at;
      if (rights.permissions.includes(this.missingPermission)) this.missing = undefined;
      this.set(online);
    } catch (error) {
      if (this.state !== checking) return;
      this.set({ ...server, phase: error instanceof PilotClientError && error.code === 'extension_unavailable' ? 'unsupported' : 'offline' });
    }
  }
}
