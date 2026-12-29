import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import type { MacroServerOpenInput, MacroServerSealInput } from '../ipc/pilot';
import type { ConsumerIdentity } from './consumerTransport';

/** Device side of the relay. F3 fixes the messages, not these routes: see
 * docs/macro-server/desktop-session.md. */
export const SERVER_PREFIX = '/pilot/v2/macro-server';
export const SERVER_PATHS = {
  /** Clear messages of the Connect plane. */
  rights: SERVER_PREFIX + '/device/rights',
  messages: SERVER_PREFIX + '/device/messages',
  /** Envelopes that only the instance can open. */
  deliveries: SERVER_PREFIX + '/device/deliveries',
} as const;
/** Same limit as the instance and the relay. */
export const SERVER_BODY_BYTES = 270_336;
/** The relay keeps a delivery, or waits for the space, up to 60 seconds. */
export const SERVER_EXCHANGE_MS = 75_000;

export interface ServerIdentity extends ConsumerIdentity { deviceId: string }

/** Local evidence for one attempt. A port must claim preparation synchronously
 * and signal dispatch before it can lose a reply. Treat an uninstrumented port
 * as dispatched as soon as it takes the request, even if it throws. */
export class ServerDispatch {
  private phase: 'preparing' | 'delegated' | 'dispatched' = 'preparing';

  constructor(private readonly finish: () => void, readonly eligible: () => boolean) {}

  get unsent() { return this.phase === 'preparing'; }

  preparing() {
    if (this.phase === 'delegated') this.phase = 'preparing';
  }

  dispatched = () => {
    if (this.phase === 'dispatched') return;
    this.phase = 'dispatched';
    this.finish();
  };

  delegate<T>(send: () => Promise<T>) {
    if (this.phase === 'dispatched') return send();
    this.phase = 'delegated';
    try {
      return send().then(reply => {
        // Even a malformed answer precludes a local withdrawal.
        this.dispatched();
        return reply;
      });
    } finally {
      if (this.phase === 'delegated') this.dispatched();
    }
  }
}

/** Owned by the Connect client, with its session, vault and lifecycle fence.
 * Each call rejects once `context` is no longer the current session. */
export interface ServerTransport {
  context(): ServerIdentity | null;
  connected(): boolean;
  isCurrent(context: ServerIdentity): boolean;
  subscribe(listener: () => void): () => void;
  negotiate(context: ServerIdentity): Promise<unknown>;
  send(context: ServerIdentity, route: keyof typeof SERVER_PATHS, message: Wire, dispatch?: ServerDispatch): Promise<unknown>;
  /** Public key of this device, or null if it was never created. */
  deviceKey(context: ServerIdentity, create: boolean): Promise<string | null>;
  seal(context: ServerIdentity, input: MacroServerSealInput): Promise<{ encapsulatedKey: string; ciphertext: string }>;
  open(context: ServerIdentity, input: MacroServerOpenInput): Promise<string>;
  /** Digest of the confirmed association, 32 bytes in base64url. */
  readPin(context: ServerIdentity): Promise<string | null>;
  writePin(context: ServerIdentity, digest: string): Promise<void>;
}
