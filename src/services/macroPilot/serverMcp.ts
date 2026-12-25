import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { CONTRACT, canonicalJson, type MacroServerContract, type Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { PilotClientError } from './clientError';
import { servesMcp, validMcpDeclaration, type McpConnection, type McpDeclaration, type McpPublicationSource } from './serverMcpDeclarations';

export const CONNECTIONS_CAPABILITY = 'macro-server-connections-1';
export const CONNECTIONS_PERMISSION = 'connections.manage';
const MAX_SECRET = 8192;
/** Pauses before the same operation is sent again. */
const RETRY_MS = [1_000, 3_000];

/** Authenticated server of the current session. The `LiveServer` of the server
 * session satisfies it. There is no clear path: only `sealed` is ever called. */
export interface ServerMcpPort {
  readonly contract: Pick<MacroServerContract, 'validateExchange'>;
  readonly scope: { account_id: string };
  readonly binding: Wire;
  readonly generation: number;
  readonly permissions: readonly string[];
  /** `capabilities.read` answer. */
  readonly capabilities: Wire;
  isCurrent(): boolean;
  sealed(request: Wire): Promise<Wire>;
}

/** Browser of this computer, for the account of the person. The server prepares the
 * page and exchanges the answer: no token ever comes here. */
export interface McpAccountBrowser {
  listen(): Promise<string>;
  answer(redirectUri: string): Promise<string>;
  open(url: string): Promise<void>;
}

type Failure = 'unconfirmed' | 'changed' | 'rights' | 'refused' | 'unavailable';
/** `observed`: the change is visible, but its receipt was lost. */
export type McpNotice = Failure | 'saved' | 'observed' | 'unread' | 'accountUnsupported' | 'accountRefused' | 'accountExpired';

export interface ServerMcpState {
  connections: McpConnection[] | null;
  busy: boolean;
  /** A page of the browser waits for the person. */
  authorizing: boolean;
  notice: McpNotice | null;
}

type Change = { operation: 'connections.add' | 'connections.renew' | 'connections.revoke'; body: Wire };
type Sent = { result: Wire } | { failure: Failure; retry: boolean; answered: boolean };

/** A header value: visible ASCII, with spaces inside only. */
export const validMcpSecret = (secret: string) => secret.length <= MAX_SECRET && /^[!-~](?:[ -~]*[!-~])?$/.test(secret);

const sameJson = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const lowerDelivery = ({ delivery }: McpDeclaration) =>
  delivery.kind === 'header' ? ['header', delivery.name.toLowerCase()] : delivery.kind !== 'bearer' ? [delivery.kind] : ['bearer', 'authorization'];

/** The server ties a secret to these fields for good. Deriving the connection
 * from them finds the same one again after an interrupted addition. */
function connectionFor(declaration: McpDeclaration, connections: readonly McpConnection[]): string {
  const known = connections.find(item => servesMcp(item, declaration) && sameJson(lowerDelivery(item.declaration!), lowerDelivery(declaration)));
  if (known) return known.connection_id;
  const { origin, server, secret_name, destination } = declaration;
  const material = canonicalJson([origin, server, secret_name, destination, lowerDelivery(declaration)]);
  return `mcp_${bytesToHex(sha256(utf8ToBytes(material))).slice(0, 32)}`;
}

function refusal(code: string): Failure {
  switch (code) {
    case 'stale_revision': case 'operation_conflict': case 'not_found': case 'plan_changed': return 'changed';
    case 'stale_rights': case 'forbidden': case 'unauthorized': case 'session_revoked': return 'rights';
    case 'validation_failed': case 'insecure_destination': case 'resource_limit': return 'refused';
    default: return 'unavailable';
  }
}

/** MCP connections of one personal server. A secret only passes through the
 * arguments of a call into its sealed requests: it is never part of the state,
 * of a kept operation, of a notice or of an error. */
export class ServerMcp {
  private state: ServerMcpState = { connections: null, busy: false, authorizing: false, notice: null };
  private listeners = new Set<() => void>();
  /** Operations without an answer, by connection. `key` holds no secret. */
  private unanswered = new Map<string, { key: string; operation_id: string }>();

  constructor(private readonly port: ServerMcpPort, readonly publications?: McpPublicationSource, private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    private readonly browser?: McpAccountBrowser) {}

  get instanceId(): string { return this.port.binding.instance_id; }

  /** Why this device cannot manage the connections, or null. */
  blocked(): 'unsupported' | 'forbidden' | null {
    const { usage, capabilities } = this.port.capabilities.result;
    if (this.port.binding.usage !== 'personal' || usage !== 'personal' || !capabilities.includes(CONNECTIONS_CAPABILITY)) return 'unsupported';
    return this.port.permissions.includes(CONNECTIONS_PERMISSION) ? null : 'forbidden';
  }

  /** Whether the agents of this server may use a connection once it is stored. */
  usableByAgents(): boolean {
    return this.port.capabilities.result.agent_capabilities
      .some((item: Wire) => item.capability === 'remote_mcp' && item.state === 'available');
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(change: Partial<ServerMcpState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }

  private ready() {
    return this.port.isCurrent() && !this.blocked() && this.now() < Date.parse(this.port.capabilities.result.expires_at);
  }

  private async send(operation: string, body: Wire): Promise<Sent> {
    if (!this.ready()) return { failure: 'unavailable', retry: false, answered: false };
    const request = { contract: CONTRACT, type: 'request', request_id: crypto.randomUUID(), operation,
      account_id: this.port.scope.account_id, instance_id: this.instanceId, rights_generation: this.port.generation, body };
    try {
      const response = await this.port.sealed(request);
      if (!this.port.isCurrent() || !this.port.contract.validateExchange(request, response).valid) {
        return { failure: 'unconfirmed', retry: true, answered: false };
      }
      if (response.type === 'response') return { result: response.result };
      return { failure: refusal(response.code), retry: response.retryable === true, answered: true };
    } catch (error) {
      // The channel uses this code for a request that it refused to send. The
      // error itself is dropped: nothing here may report what was sent.
      const unsent = error instanceof PilotClientError && error.code === 'invalid_configuration';
      return { failure: unsent ? 'refused' : 'unconfirmed', retry: !unsent, answered: unsent };
    }
  }

  /** Send one change, then the same operation again while its answer is missing. */
  private async change({ operation, body }: Change, secret?: string | null): Promise<Failure | null> {
    const key = canonicalJson([operation, body]);
    const id: string = body.connection_id;
    const kept = this.unanswered.get(id);
    const operation_id = kept?.key === key ? kept.operation_id : crypto.randomUUID();
    const message = { operation_id, ...body, ...(secret === undefined ? {} : { secret }) };
    let sent = await this.send(operation, message);
    let lost = 'failure' in sent && sent.failure === 'unconfirmed';
    for (const pause of RETRY_MS) {
      if (!('failure' in sent) || !sent.retry) break;
      await this.wait(pause);
      if (!this.ready()) break;
      sent = await this.send(operation, message);
      lost ||= 'failure' in sent && sent.failure === 'unconfirmed';
    }
    if ('failure' in sent) {
      // An answer ends the operation, even a failure of the vault, which the
      // server would repeat for ever under the same identifier.
      if (sent.answered) this.unanswered.delete(id);
      else if (lost) this.unanswered.set(id, { key, operation_id });
      return sent.answered || !lost ? sent.failure : 'unconfirmed';
    }
    const { result } = sent;
    if (result.operation_id !== operation_id || result.connection_id !== id || !(result.generation > body.expected_generation)) {
      this.unanswered.set(id, { key, operation_id });
      return 'unconfirmed';
    }
    this.unanswered.delete(id);
    return null;
  }

  private async read(): Promise<boolean> {
    const answer = await this.send('connections.read', {});
    if (!this.port.isCurrent()) {
      this.unanswered.clear();
      this.set({ connections: null });
      return false;
    }
    if ('failure' in answer) return false;
    this.set({ connections: answer.result.connections as McpConnection[] });
    return true;
  }

  refresh = async (): Promise<void> => {
    if (this.state.busy) return;
    this.set({ busy: true, notice: null });
    const read = await this.read();
    this.set({ busy: false, notice: read ? null : 'unread' });
  };

  /** What a fresh reading proves about a change whose effect is unknown. */
  private reconcile({ operation, body }: Change): McpNotice | null {
    const found = this.state.connections?.find(item => item.connection_id === body.connection_id);
    if (!found) return null;
    const applied = operation === 'connections.revoke' ? found.state === 'revoked'
      : found.state === 'active' && found.generation === body.expected_generation + 1
        && (operation === 'connections.renew' || (found.declaration !== null && sameJson(found.declaration, body.declaration)));
    if (!applied) return null;
    this.unanswered.delete(body.connection_id);
    return operation === 'connections.revoke' ? 'saved' : 'observed';
  }

  /** Whatever the outcome, the server is read again. A refused generation is
   * never replaced here: the person decides from the new reading. */
  private async run(plan: (connections: McpConnection[]) => Change | null, secret?: string | null): Promise<boolean> {
    const { connections, busy } = this.state;
    if (busy || !connections) return false;
    const change = secret == null || validMcpSecret(secret) ? plan(connections) : null;
    if (!change) {
      this.set({ notice: 'refused' });
      return false;
    }
    this.set({ busy: true, notice: null });
    const failure = await this.change(change, secret);
    const read = await this.read();
    const unknown = failure === 'unconfirmed' || failure === 'unavailable';
    const notice = (unknown && read && this.reconcile(change)) || failure || (read ? 'saved' : 'unread');
    this.set({ busy: false, notice });
    return !failure || notice === 'saved' || notice === 'observed';
  }

  /** Connect a declared service, again if it is already known. Only a service
   * without a key has a null secret. */
  connect = (declaration: McpDeclaration, secret: string | null) => this.run(connections => {
    if (!validMcpDeclaration(declaration) || (secret === null) !== (declaration.delivery.kind === 'none')) return null;
    const connection_id = connectionFor(declaration, connections);
    const expected_generation = connections.find(item => item.connection_id === connection_id)?.generation ?? 0;
    return { operation: 'connections.add', body: { connection_id, expected_generation, declaration } };
  }, secret);

  /** Whether this computer can open the page of a service. */
  authorizesAccounts = () => Boolean(this.browser);
  private page: object | null = null;

  /** Stop waiting for the browser. The page then leads nowhere. */
  cancelAccount = () => {
    if (!this.page) return;
    this.page = null;
    this.set({ busy: false, authorizing: false, notice: null });
  };

  /** Let the person authorize their account on the page of the service, then give
   * the answer to the server, which alone obtains and renews the access. */
  connectAccount = async (declaration: McpDeclaration): Promise<boolean> => {
    const { connections, busy } = this.state;
    const { browser } = this;
    if (busy || !connections || !browser) return false;
    if (!validMcpDeclaration(declaration) || declaration.delivery.kind !== 'account') {
      this.set({ notice: 'refused' });
      return false;
    }
    const page = this.page = {};
    this.set({ busy: true, authorizing: true, notice: null });
    const stop = (notice: McpNotice) => {
      if (this.page !== page) return false;
      this.page = null;
      this.set({ busy: false, authorizing: false, notice });
      return false;
    };
    let answer: string;
    try {
      const redirect_uri = await browser.listen();
      const sent = await this.send('connections.authorize', { connection_id: connectionFor(declaration, connections), declaration, redirect_uri });
      if (this.page !== page) return false;
      if ('failure' in sent) return stop(sent.failure === 'refused' ? 'accountUnsupported' : sent.failure);
      await browser.open(sent.result.authorization_url);
      answer = await browser.answer(redirect_uri);
    } catch { return stop('accountExpired'); }
    if (this.page !== page) return false;
    this.page = null;
    this.set({ busy: false, authorizing: false });
    const connected = await this.connect(declaration, answer);
    // The rights of this device were just used: the page itself was refused.
    if (!connected && this.state.notice === 'rights') this.set({ notice: 'accountRefused' });
    return connected;
  };

  /** Replace the secret of an active connection, or connect it again as it was. */
  setSecret = (id: string, secret: string | null) => this.run(connections => {
    const found = connections.find(item => item.connection_id === id);
    if (!found?.declaration || (secret === null) !== (found.declaration.delivery.kind === 'none')) return null;
    if (found.declaration.delivery.kind === 'account' || (secret === null && found.state === 'active')) return null;
    const body = { connection_id: id, expected_generation: found.generation };
    return found.state === 'active' ? { operation: 'connections.renew', body }
      : { operation: 'connections.add', body: { ...body, declaration: found.declaration } };
  }, secret);

  /** Make the secret unusable. The declaration stays, to connect again. */
  revoke = (id: string) => this.run(connections => {
    const found = connections.find(item => item.connection_id === id);
    return found ? { operation: 'connections.revoke', body: { connection_id: id, expected_generation: found.generation } } : null;
  });
}
