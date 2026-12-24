import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import type { MacroServerContract, Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { PilotClientError } from './clientError';

export const PROVIDERS_CAPABILITY = 'macro-server-providers-1';
export const PROVIDERS_PERMISSION = 'providers.manage';
export const PROVIDER_PROTOCOLS = ['openai-responses', 'chat-completions', 'anthropic-messages'] as const;
export type ProviderProtocol = typeof PROVIDER_PROTOCOLS[number];
const MAX_PROVIDERS = 16;
const MAX_MODELS = 64;

/** Authenticated server of the current session. The `LiveServer` of the server
 * session satisfies it. There is no clear path: only `sealed` is ever called. */
export interface ServerProvidersPort {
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

interface Model { name: string; model_id: string; efforts: string[] }
export interface PersonalProvider {
  connection_id: string;
  provider_id: string;
  protocol: ProviderProtocol;
  destination: string;
  models: Model[];
}
export interface ProviderConnection { connection_id: string; generation: number; state: 'active' | 'reauth_required' | 'revoked' }
export interface ProviderSettings {
  generation: number;
  default_model: string | null;
  providers: PersonalProvider[];
  connections: ProviderConnection[];
}

export interface ProviderDraft {
  /** Prefix of the model names in the workflows, for instance `openai`. */
  alias: string;
  protocol: ProviderProtocol;
  destination: string;
  models: string[];
  makeDefault: boolean;
}
export type DraftField = 'alias' | 'destination' | 'models' | 'key';

/** `unconfirmed`: the change was sent, and nothing proves its outcome. */
export type ProviderNotice = 'saved' | 'unread' | 'unconfirmed' | 'changed' | 'rights' | 'refused' | 'default_required' | 'unavailable';
type Failure = Exclude<ProviderNotice, 'saved' | 'unread'>;
type Outcome = Failure | null;

export interface ServerProvidersState {
  settings: ProviderSettings | null;
  busy: boolean;
  notice: ProviderNotice | null;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KEY = /^[!-~]{1,8192}$/;

export const providerAlias = (provider: PersonalProvider) => provider.models[0].name.split('/')[0];
export const connectionOf = (settings: ProviderSettings, id: string) => settings.connections.find(item => item.connection_id === id);
const isActive = (settings: ProviderSettings, id: string) => connectionOf(settings, id)?.state === 'active';
const provides = (provider: PersonalProvider, name: string | null) => provider.models.some(model => model.name === name);

/** Models that can be the default one now: their provider holds a usable key. */
export const eligibleModels = (settings: ProviderSettings) =>
  settings.providers.filter(item => isActive(settings, item.connection_id)).flatMap(item => item.models.map(model => model.name));

export const validProviderKey = (key: string) => KEY.test(key);

function validDestination(value: string) {
  if (value.length > 2048 || !/^https?:\/\/[^\s/@?#\\]+(?:\/[^\s@?#\\]*)?$/.test(value)) return false;
  try {
    const { protocol, hostname } = new URL(value);
    if (protocol === 'https:') return Boolean(hostname);
    // Plain HTTP only reaches the server's own loopback. Reject shorthand
    // addresses that URL would silently rewrite to a different literal.
    const host = value.slice('http://'.length).split('/')[0].replace(/:\d+$/, '');
    return host === hostname && (host === '[::1]' || /^127(?:\.\d+){3}$/.test(host));
  } catch { return false; }
}

const normalized = (draft: ProviderDraft): ProviderDraft => ({ ...draft, alias: draft.alias.trim(),
  destination: draft.destination.trim().replace(/\/+$/, ''), models: draft.models.map(name => name.trim()).filter(Boolean) });

/** Fields to correct before anything is sent. The key is checked apart. */
export function invalidDraftFields(input: ProviderDraft, settings: ProviderSettings, connectionId?: string): DraftField[] {
  const { alias, destination, models } = normalized(input);
  const others = settings.providers.filter(item => item.connection_id !== connectionId);
  const taken = others.some(item => item.models.some(model => model.name.startsWith(`${alias}/`)));
  const fields: DraftField[] = [];
  if (!ALIAS.test(alias) || taken) fields.push('alias');
  if (!validDestination(destination)) fields.push('destination');
  if (!models.length || models.length > MAX_MODELS || new Set(models).size !== models.length
    || models.some(model => !NAME.test(model) || !NAME.test(`${alias}/${model}`))) fields.push('models');
  return fields;
}

/** The server ties a key to this provider and address. Deriving the connection
 * from both finds the same one again after an interrupted change. */
const connectionId = (providerId: string, destination: string) =>
  `conn_${bytesToHex(sha256(utf8ToBytes(JSON.stringify([providerId, destination])))).slice(0, 32)}`;

function refusal(code: string): Failure {
  switch (code) {
    case 'stale_revision': case 'operation_conflict': case 'not_found': case 'plan_changed': return 'changed';
    case 'stale_rights': case 'forbidden': case 'unauthorized': case 'session_revoked': return 'rights';
    case 'validation_failed': return 'refused';
    default: return 'unavailable';
  }
}

/** Personal providers of one associated server. A key only passes through the
 * arguments of a call into its sealed request: it is never part of the state, of
 * a notice or of an error. */
export class ServerProviders {
  private state: ServerProvidersState = { settings: null, busy: false, notice: null };
  private listeners = new Set<() => void>();

  constructor(private readonly port: ServerProvidersPort, private readonly now: () => number = Date.now) {}

  get instanceId(): string { return this.port.binding.instance_id; }

  /** Why this device cannot manage the providers, or null. */
  blocked(): 'unsupported' | 'forbidden' | null {
    const { usage, capabilities } = this.port.capabilities.result;
    if (usage !== 'personal' || !capabilities.includes(PROVIDERS_CAPABILITY)) return 'unsupported';
    return this.port.permissions.includes(PROVIDERS_PERMISSION) ? null : 'forbidden';
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(change: Partial<ServerProvidersState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(listener => listener());
  }

  private ready() {
    return this.port.isCurrent() && !this.blocked() && this.now() < Date.parse(this.port.capabilities.result.expires_at);
  }

  private async send(operation: string, body: Wire): Promise<{ result: Wire } | { failure: Failure }> {
    if (!this.ready()) return { failure: 'unavailable' };
    const request = { contract: 'macro-server-1', type: 'request', request_id: crypto.randomUUID(), operation,
      account_id: this.port.scope.account_id, instance_id: this.instanceId, rights_generation: this.port.generation, body };
    try {
      const response = await this.port.sealed(request);
      if (!this.port.isCurrent() || !this.port.contract.validateExchange(request, response).valid) return { failure: 'unconfirmed' };
      return response.type === 'response' ? { result: response.result } : { failure: refusal(response.code) };
    } catch (error) {
      // The channel uses this code for a request that it refused to send. The
      // error itself is dropped: nothing here may report what was sent.
      return { failure: error instanceof PilotClientError && error.code === 'invalid_configuration' ? 'refused' : 'unconfirmed' };
    }
  }

  private async change(operation: string, body: Wire): Promise<Outcome> {
    const answer = await this.send(operation, { operation_id: crypto.randomUUID(), ...body });
    return 'failure' in answer ? answer.failure : null;
  }

  private async read(): Promise<boolean> {
    const answer = await this.send('providers.read', {});
    if (!this.port.isCurrent()) {
      this.set({ settings: null });
      return false;
    }
    if ('failure' in answer) return false;
    this.set({ settings: answer.result as ProviderSettings });
    return true;
  }

  refresh = async (): Promise<void> => {
    if (this.state.busy) return;
    this.set({ busy: true, notice: null });
    const read = await this.read();
    this.set({ busy: false, notice: read ? null : 'unread' });
  };

  /** Never repeats a write. Whatever its outcome, the server is read again. */
  private async run(work: (settings: ProviderSettings) => Promise<Outcome>): Promise<boolean> {
    const { settings, busy } = this.state;
    if (busy || !settings) return false;
    this.set({ busy: true, notice: null });
    const failure = await work(settings);
    const read = await this.read();
    this.set({ busy: false, notice: failure ?? (read ? 'saved' : 'unread') });
    return !failure;
  }

  /** Replace the declarations. `keys` holds the new key of some connections. */
  private configure(settings: ProviderSettings, providers: PersonalProvider[], defaultModel: string | null,
    keys: Record<string, string> = {}): Promise<Outcome> {
    // The server never replaces a default model on its own, nor do we.
    const owner = providers.find(item => provides(item, defaultModel));
    if (providers.length && (!owner || !(owner.connection_id in keys || isActive(settings, owner.connection_id)))) {
      return Promise.resolve('default_required');
    }
    return this.change('providers.configure', {
      expected_generation: settings.generation,
      default_model: providers.length ? defaultModel : null,
      providers: providers.map(provider => ({ ...provider, key: provider.connection_id in keys
        ? { expected_generation: connectionOf(settings, provider.connection_id)?.generation ?? 0, value: keys[provider.connection_id] } : null })),
    });
  }

  /** Declare a provider with its first key. */
  add = (input: ProviderDraft, key: string) => this.run(async settings => {
    if (invalidDraftFields(input, settings).length || !validProviderKey(key) || settings.providers.length >= MAX_PROVIDERS) return 'refused';
    const { alias, protocol, destination, models, makeDefault } = normalized(input);
    const readable = `provider-${alias}`;
    const provider_id = settings.providers.some(item => item.provider_id === readable) ? `provider-${crypto.randomUUID()}` : readable;
    const added: PersonalProvider = { connection_id: connectionId(provider_id, destination), provider_id, protocol, destination,
      models: models.map(model_id => ({ name: `${alias}/${model_id}`, model_id, efforts: [] })) };
    const useDefault = makeDefault || !settings.providers.length;
    return this.configure(settings, [...settings.providers, added], useDefault ? added.models[0].name : settings.default_model,
      { [added.connection_id]: key });
  });

  /** Replace the protocol and the models. The key stays tied to the same address. */
  edit = (id: string, change: Pick<ProviderDraft, 'protocol' | 'models' | 'makeDefault'>) => this.run(async settings => {
    const current = settings.providers.find(item => item.connection_id === id);
    if (!current) return 'changed';
    const alias = providerAlias(current);
    const draft = normalized({ ...change, alias, destination: current.destination });
    if (invalidDraftFields(draft, settings, id).includes('models')) return 'refused';
    // Known models keep their names and reasoning efforts.
    const models = draft.models.flatMap(model_id => {
      const known = current.models.filter(model => model.model_id === model_id);
      return known.length ? known : [{ name: `${alias}/${model_id}`, model_id, efforts: [] }];
    });
    const providers = settings.providers.map(item => item === current ? { ...current, protocol: draft.protocol, models } : item);
    return this.configure(settings, providers, change.makeDefault ? models[0].name : settings.default_model);
  });

  setDefault = (name: string) => this.run(settings => this.configure(settings, settings.providers, name));

  /** Rotate the key of an active connection, or connect a disabled one again. */
  setKey = (id: string, key: string) => this.run(async settings => {
    const connection = connectionOf(settings, id);
    if (!validProviderKey(key)) return 'refused';
    return connection?.state === 'active'
      ? this.change('providers.renew', { connection_id: id, expected_generation: connection.generation, key })
      : this.configure(settings, settings.providers, settings.default_model, { [id]: key });
  });

  /** Make the key unusable. The declaration and the default model stay. */
  disable = (id: string) => this.run(() => this.change('providers.revoke', { connection_id: id }));

  /** Disable the key first: a declaration removed alone would leave it usable. */
  remove = (id: string) => this.run(async settings => {
    const providers = settings.providers.filter(item => item.connection_id !== id);
    const owner = providers.find(item => provides(item, settings.default_model));
    if (providers.length && (!owner || !isActive(settings, owner.connection_id))) return 'default_required';
    const connection = connectionOf(settings, id);
    if (connection && connection.state !== 'revoked') {
      const failure = await this.change('providers.revoke', { connection_id: id });
      if (failure) return failure;
    }
    return this.configure(settings, providers, settings.default_model);
  });
}
