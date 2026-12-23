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
  link: { association_id: string; offer_sha256: string };
  contract: Pick<MacroServerContract, 'validateExchange' | 'validateAssociation' | 'validateMessage'>;
  prepareConfirmation(): Promise<Wire>;
  exchange(request: Wire): Promise<Wire>;
}

interface Offer {
  machine: { machine_id: string; label: string; platform: string; architecture: string };
  space: { space_id: string };
  expires_at: string;
}

type State =
  | { phase: 'ready' | 'reading' | 'expired' | 'invalid' | 'unavailable' | 'cancelled' }
  | { phase: 'review' | 'confirming' | 'recover'; offer: Offer }
  | { phase: 'refreshing' | 'offline' | 'denied' | 'stale'; offer: Offer; instance: string }
  | { phase: 'online'; offer: Offer; instance: string; expires: string; capabilities: string[] };

export class ServerAssociation {
  private state: State = { phase: 'ready' };
  private listeners = new Set<() => void>();
  private confirmation?: Wire;

  constructor(private port: ServerAssociationPort, private now = Date.now) {}

  remaining(deadline: string) { return Math.max(0, Date.parse(deadline) - this.now()); }

  get fingerprint() { return this.port.link.offer_sha256; }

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
    if (!['ready', 'unavailable'].includes(this.state.phase)) return;
    this.set({ phase: 'reading' });
    try {
      const { association_id, offer_sha256 } = this.port.link;
      const response = await this.read('association.read', { body: { association_id } });
      if (response?.type === 'error') return this.set({ phase: response.code === 'association_expired' ? 'expired' : response.retryable ? 'unavailable' : 'invalid' });
      if (!response || response.result.offer_sha256 !== offer_sha256) return this.set({ phase: 'invalid' });
      const offer = response.result.offer;
      if (this.now() < Date.parse(offer.issued_at)) return this.set({ phase: 'invalid' });
      this.set(this.now() >= Date.parse(offer.expires_at) ? { phase: 'expired' } : { phase: 'review', offer });
    } catch {
      this.set({ phase: 'unavailable' });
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
    if (this.state.phase !== 'review' && this.state.phase !== 'recover') return;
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

  private async loadServer(offer: Offer, instance: string) {
    const server = { offer, instance };
    this.set({ ...server, phase: 'refreshing' });
    try {
      const response = await this.read('rights.read', { instance_id: instance });
      const rights = response?.result;
      const { scope } = this.port;
      if (!response || response.retryable) return this.set({ ...server, phase: 'offline' });
      if (rights?.state !== 'granted' || rights.session_id !== scope.session_id || rights.device_id !== scope.device_id
        || !rights.permissions.includes('server.read')) return this.set({ ...server, phase: 'denied' });
      const result = (await this.read('capabilities.read', { instance_id: instance, rights_generation: rights.generation }))?.result;
      if (result?.usage !== 'personal') return this.set({ ...server, phase: 'offline' });
      if (this.now() < Date.parse(result.observed_at) || this.now() >= Date.parse(result.expires_at)) {
        return this.set({ ...server, phase: 'stale' });
      }
      this.set({ ...server, phase: 'online', capabilities: result.capabilities, expires: result.expires_at });
    } catch {
      this.set({ ...server, phase: 'offline' });
    }
  }
}
